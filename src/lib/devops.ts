// Azure DevOps API Service Layer

/** Escape single quotes in WIQL string literals to prevent injection */
function escapeWiql(value: string): string {
  return value.replace(/'/g, "''");
}
import { closedWindowEndDay, closedWindowStartDay, type ClosedWindow } from './closed-window';
import { missingFieldsFromRuleError } from './rule-validation';
import type {
  DevOpsWorkItem,
  DevOpsWorkItemRelation,
  DevOpsProject,
  Ticket,
  TicketStatus,
  TicketPriority,
  Customer,
  User,
  Organization,
  TicketComment,
  SLALevel,
  Attachment,
  Epic,
  Feature,
  WorkItem,
  WorkItemUpdate,
  EpicType,
  TreemapNode,
  ClassificationNode,
  PullRequestActivity,
  PullRequestActivityKind,
  OpenPullRequest,
  PullRequestReviewer,
} from '@/types';
import { parseSLAFromDescription, calculateTicketSLA, DEFAULT_SLA_LEVEL } from './sla';
import { debugLog } from './debug';
import { describeUpdateFailure, devOpsErrorDetail } from './devops-error';
import { historyFieldValue } from './history-values';
// Server-only module, and devops.ts is too -- no client component imports it,
// so pulling in the Graph helpers alongside the parser costs nothing here.
import { extractRequesterEmail } from './email';
import { fetchAllProjectPages } from './project-paging';
import { ZENDESK_FILE_COMMENT, zendeskFileKey, zendeskFileTimes } from './zendesk-file-dates';
import { isZendeskImport, zendeskCommentOrigin, zendeskRequester } from './zendesk-origin';
import {
  getMitigationFieldRef,
  getResolutionFieldRef,
  getTemplateConfig,
} from '@/config/process-templates';

import { configuredDevOpsOrg, devOpsOrgOrDefault } from './devops-org';
import { boardFieldsToRequest, ticketFieldsToRequest } from './work-item-fields';
import { BOARD_WORK_ITEM_TYPES } from './board-work-item-types';
import { builtInPriorityForLabel } from './priority-level';
import { isPendingStateName, statusNamedByState } from './state-categories';
import {
  recordedAuthorFor,
  recordedAuthors,
  type RawRevision,
  type RecordedAuthor,
} from './comment-revisions';

/**
 * Read the resolution value from a work item, checking all possible field names
 * (e.g., Microsoft.VSTS.Common.Resolution for Bug, Custom.TaskResolution for Task)
 */
function readResolutionField(fields: Record<string, unknown>): string | undefined {
  // Check standard field first, then known custom fields
  const candidates = ['Microsoft.VSTS.Common.Resolution', 'Custom.TaskResolution'];
  for (const ref of candidates) {
    const value = fields[ref] as string;
    if (value) return value;
  }
  return undefined;
}

/**
 * Read the mitigation value from a work item (used by Issue/Risk types)
 * Checks the standard CMMI field, any template overrides, and known custom fields.
 */
function readMitigationField(fields: Record<string, unknown>): string | undefined {
  const templateConfig = getTemplateConfig();
  const overrides = Object.values(templateConfig.fields.mitigationFieldOverrides || {});
  const candidates = ['Microsoft.VSTS.CMMI.Mitigation', ...overrides, 'Custom.Mitigation'];
  // Deduplicate
  const unique = [...new Set(candidates)];
  for (const ref of unique) {
    const value = fields[ref] as string;
    if (value) return value;
  }
  return undefined;
}

// Map Azure DevOps state category to Zendesk-like status
// Categories are consistent across all process templates (Basic, Agile, Scrum, CMMI)
function mapCategoryToStatus(category: string): TicketStatus {
  const categoryMap: Record<string, TicketStatus> = {
    Proposed: 'New',
    InProgress: 'In Progress',
    Resolved: 'Resolved',
    Completed: 'Closed',
    Removed: 'Closed',
  };
  return categoryMap[category] || 'Open';
}

// Cache for state-to-category mapping (populated by fetchStateCategories)
let stateCategoryCache: Record<string, string> = {};

// Cache for project list per organization (avoids redundant fetches)
const projectListCache: Map<string, { data: DevOpsProject[]; timestamp: number }> = new Map();

/**
 * A short, stable name for whoever holds a token, so per-user caches never
 * hand one person's results to another. Web Crypto, as this module also
 * reaches the browser.
 */
async function tokenIdentity(accessToken: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessToken));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}
const PROJECT_CACHE_TTL_MS = 30 * 1000; // 30 seconds

// Cache for current iterations per organization
const currentIterationsCache: Map<string, { data: Map<string, string>; timestamp: number }> =
  new Map();
const currentIterationsInFlight: Map<string, Promise<Map<string, string>>> = new Map();
/** Projects whose current iteration is looked up at once (two requests each). */
export const CURRENT_ITERATIONS_CONCURRENCY = 10;
const CURRENT_ITERATIONS_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Field names each organization defines, so no request names one it does not
 * have. Keyed by organization rather than by token: a field definition belongs
 * to the organization and is the same for everyone who can read it. Only
 * successful lookups are cached, so one user's permission failure cannot leave
 * everybody else on the reduced field list.
 */
const fieldNameCache: Map<string, { data: Set<string>; timestamp: number }> = new Map();
const fieldNameInFlight: Map<string, Promise<Set<string> | null>> = new Map();
const FIELD_NAME_TTL_MS = 60 * 60 * 1000; // 1 hour; process customisation is rare

// Set the state category cache (called from API routes after fetching states)
export function setStateCategoryCache(stateCategories: Record<string, string>) {
  stateCategoryCache = stateCategories;
}

// Map Azure DevOps state to Zendesk-like status using cached categories
function mapStateToStatus(state: string): TicketStatus {
  // Checked before the category, because Blocked and Active share the
  // InProgress category and the category alone cannot tell them apart. Going
  // by category made every blocked ticket read as In Progress -- including the
  // ones ZapDesk itself had set to Pending, since writing Pending writes the
  // Blocked state (the mapping from #297, in state-categories.ts).
  if (isPendingStateName(state)) return 'Pending';

  // A state that is itself one of ZapDesk's statuses is read as that status,
  // whatever category DevOps files it under. On the Support Ticket template
  // (#569) that is every state -- and Open and In Progress are both
  // InProgress, so by category alone one of them always became the other.
  const named = statusNamedByState(state);
  if (named) return named;

  const category = stateCategoryCache[state];
  if (category) {
    return mapCategoryToStatus(category);
  }
  // Fallback for common states if cache not populated
  if (state === 'New') return 'New';
  if (state === 'Closed' || state === 'Done' || state === 'Removed') return 'Closed';
  if (state === 'Resolved') return 'Resolved';
  return 'Open';
}

// All effort estimate fields on Features (all stored in days in Azure DevOps)
const FEATURE_EFFORT_FIELDS = [
  'Microsoft.VSTS.Scheduling.Effort',
  'Custom.StrategicEffortDays',
  'Custom.PrepEffortDays',
  'Custom.DesignEffortDays',
  'Custom.Engineereffort',
  'Custom.TestEffortDays',
  'Custom.PlanningEffortDays',
  'Custom.OperateEffortDays',
  'Custom.Architecteffort',
  'Custom.Managereffort',
];

// Sum all effort fields and convert from days to hours (8h/day)
function sumEffortFields(fields: Record<string, unknown>): number | undefined {
  let total = 0;
  let hasValue = false;
  for (const field of FEATURE_EFFORT_FIELDS) {
    const raw = fields[field];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      total += raw;
      hasValue = true;
    }
  }
  return hasValue ? total * 8 : undefined;
}

// Map priority numbers to Zendesk-like priorities
function mapPriority(priority?: number): TicketPriority | undefined {
  if (!priority) return undefined;
  if (priority === 1) return 'Urgent';
  if (priority === 2) return 'High';
  if (priority === 3) return 'Normal';
  return 'Low';
}

// Convert DevOps identity to User
// Uses avatar API as fallback when imageUrl is not provided
function identityToUser(identity?: {
  displayName: string;
  uniqueName: string;
  id: string;
  imageUrl?: string;
}): User | undefined {
  if (!identity) return undefined;
  return {
    id: identity.id,
    displayName: identity.displayName,
    email: identity.uniqueName,
    // Use imageUrl if available, otherwise fall back to avatar API. With no
    // id there is nothing to fetch: leave it unset so the initials show at once.
    avatarUrl: identity.imageUrl || (identity.id ? `/api/devops/avatar/${identity.id}` : undefined),
  };
}

/**
 * Who raised this ticket.
 *
 * `System.CreatedBy` is the account that made the API call, which for an email
 * ticket is whoever owns the PAT -- accurate from DevOps' point of view and
 * useless as a requester, since every ticket the mailbox produces would name
 * the same person.
 *
 * Ingest records the real sender on the work item as an `email-from:` tag, so
 * that is preferred where it exists. A ticket raised in the UI has no such tag
 * and falls back, where the creator genuinely is the requester.
 *
 * There is no DevOps identity behind a bare address, so there is no id and no
 * avatar to fetch: the id is the address itself, which at least stays stable
 * per person.
 *
 * A ticket the Zendesk import wrote names its original requester in the
 * opening line of its description; that is shown in place of the importing
 * account (#712). Display only: mail still goes by the `email-from:` tag.
 */
function resolveRequester(
  tags: string | undefined,
  createdBy: { displayName: string; uniqueName: string; id: string; imageUrl?: string },
  description?: string
): Customer {
  const email = extractRequesterEmail(tags ?? '');
  const imported = !email && isZendeskImport(tags) ? zendeskRequester(description) : null;
  if (imported) {
    return {
      id: imported.email ?? `zendesk:${imported.name}`,
      displayName: imported.name,
      email: imported.email ?? '',
      timezone: 'Europe/Dublin',
      tags: [],
      lastUpdated: new Date(),
    };
  }
  // Tags are editable by anyone with work item access, so the value after
  // `email-from:` is not trustworthy. Anything that is not an address is
  // treated as absent rather than displayed as one -- it would otherwise
  // become the display name and the Customer id too.
  if (!email || !looksLikeEmail(email)) return identityToCustomer(createdBy);

  return {
    id: email,
    displayName: displayNameFromEmail(email),
    email,
    timezone: 'Europe/Dublin',
    tags: [],
    lastUpdated: new Date(),
  };
}

/**
 * Deliberately permissive: exactly one `@`, something either side, no spaces.
 *
 * The job is rejecting a tag that plainly is not an address, not adjudicating
 * RFC 5322. A stricter pattern would discard real addresses and send the
 * requester back to being the PAT owner, which is the bug this exists to fix.
 */
function looksLikeEmail(value: string): boolean {
  const parts = value.split('@');
  return parts.length === 2 && parts.every((part) => part.length > 0 && !/\s/.test(part));
}

/**
 * Who wrote a comment.
 *
 * A comment that arrived by email is added through the service PAT, so DevOps
 * records the token owner. A customer's own reply therefore appeared under an
 * engineer's name and face, directly above a line reading "Email reply from:"
 * somebody else (#7396). The sender is named in that line, so it is used.
 *
 * No DevOps identity exists behind a bare address, so there is no avatar to
 * look up -- which is the point. Showing none beats showing the wrong face.
 */
// Anchored at the start of the comment, where ingest writes the header. An
// unanchored match would take the marker out of a quoted reply further down
// the body and attribute the whole comment to whoever was quoted.
const EMAIL_COMMENT_SENDER =
  /^\s*(?:<[^>]+>\s*)*(?:Email reply from:|Ticket created from email by)\s*(?:<\/strong>)?\s*([^\s<]+@[^\s<]+)/i;

/**
 * Does this text claim, in the form `commentAuthor` trusts, to have arrived by
 * email?
 *
 * Exported so the comment endpoint can refuse a caller who writes it. The
 * marker decides the displayed author, so anything able to forge it can put
 * another person's address and name on a comment. Email ingest writes it
 * through its own path and never through that endpoint.
 */
export function claimsEmailOrigin(text: string): boolean {
  return EMAIL_COMMENT_SENDER.test(text ?? '');
}

export function commentAuthor(
  text: string,
  createdBy: { displayName: string; uniqueName: string; id: string; imageUrl?: string }
): { id: string; displayName: string; email: string; avatarUrl?: string } {
  const match = EMAIL_COMMENT_SENDER.exec(text ?? '');
  if (!match) {
    return {
      id: createdBy.id,
      displayName: createdBy.displayName,
      email: createdBy.uniqueName,
      avatarUrl: createdBy.imageUrl,
    };
  }
  const email = match[1].trim();
  return { id: email, displayName: displayNameFromEmail(email), email };
}

/** `first.last@example` -> `First Last`, for a sender we know only by address. */
function displayNameFromEmail(email: string): string {
  const local = email.split('@')[0];
  return local
    .replace(/[._-]+/g, ' ')
    .replace(/(^|\s)\w/g, (c) => c.toUpperCase())
    .trim();
}

// Convert DevOps identity to Customer
// Uses avatar API as fallback when imageUrl is not provided
function identityToCustomer(identity: {
  displayName: string;
  uniqueName: string;
  id: string;
  imageUrl?: string;
}): Customer {
  return {
    id: identity.id,
    displayName: identity.displayName,
    email: identity.uniqueName,
    timezone: 'Europe/Dublin',
    tags: [],
    // Use imageUrl if available, otherwise fall back to avatar API
    avatarUrl: identity.imageUrl || `/api/devops/avatar/${identity.id}`,
    lastUpdated: new Date(),
  };
}

// Convert Ticket to WorkItem (for WorkItemBoard compatibility)
export function ticketToWorkItem(ticket: Ticket): WorkItem {
  return {
    id: ticket.id,
    title: ticket.title,
    description: ticket.description,
    state: ticket.devOpsState,
    workItemType: ticket.workItemType,
    areaPath: '',
    project: ticket.project,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    // Carry the real hours through. These used to be hardcoded to 0, which
    // meant the dialog on /kanban and /tickets could never show effort at all
    // — the fields were fetched, mapped away, and then reinvented as zeros.
    completedWork: ticket.completedWork ?? 0,
    remainingWork: ticket.remainingWork ?? 0,
    originalEstimate: ticket.originalEstimate ?? 0,
    assignee: ticket.assignee,
    devOpsUrl: ticket.devOpsUrl,
    tags: ticket.tags,
    priority: ticket.priority,
    resolution: ticket.resolution,
    mitigation: ticket.mitigation,
    resolvedReason: ticket.resolvedReason,
    customerResponse: ticket.customerResponse,
    reproSteps: ticket.reproSteps,
    systemInfo: ticket.systemInfo,
    approvedBy: ticket.approvedBy,
    approvedDate: ticket.approvedDate,
    requester: ticket.requester,
    organization: ticket.organization,
    // Where the item came from, so the dialog knows to talk to GitHub rather
    // than to DevOps about it (#566).
    source: ticket.source,
    sourceUrl: ticket.sourceUrl,
    sourceRef: ticket.sourceRef,
  };
}

// Convert DevOps work item to Ticket
/** The web page of a work item, or '' when the organization is not known. */
function workItemWebUrl(org: string | null | undefined, project: string, id: number): string {
  if (!org) return '';
  return `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
}

export function workItemToTicket(workItem: DevOpsWorkItem, organization?: Organization): Ticket {
  const fields = workItem.fields;
  return {
    id: workItem.id,
    workItemId: workItem.id,
    title: fields['System.Title'],
    description: fields['System.Description'] || '',
    reproSteps: (fields['Microsoft.VSTS.TCM.ReproSteps'] as string) || undefined,
    systemInfo: (fields['Microsoft.VSTS.TCM.SystemInfo'] as string) || undefined,
    resolution: readResolutionField(fields),
    mitigation: readMitigationField(fields),
    resolvedReason: (fields['Microsoft.VSTS.Common.ResolvedReason'] as string) || undefined,
    customerResponse: (fields['Custom.CustomerResponse'] as string) || undefined,
    status: mapStateToStatus(fields['System.State']),
    devOpsState: fields['System.State'], // Preserve original DevOps state
    workItemType: fields['System.WorkItemType'], // Azure DevOps work item type
    priority: mapPriority(fields['Microsoft.VSTS.Common.Priority']),
    requester: resolveRequester(
      fields['System.Tags'],
      fields['System.CreatedBy'],
      fields['System.Description']
    ),
    assignee: identityToUser(fields['System.AssignedTo']),
    organization,
    tags:
      fields['System.Tags']
        ?.split(';')
        .map((t: string) => t.trim())
        .filter(Boolean) || [],
    createdAt: new Date(fields['System.CreatedDate']),
    updatedAt: new Date(fields['System.ChangedDate']),
    devOpsUrl:
      workItem._links?.html?.href ||
      workItemWebUrl(
        organization?.devOpsOrg || configuredDevOpsOrg(),
        fields['System.TeamProject'],
        workItem.id
      ),
    project: fields['System.TeamProject'],
    // Effort hours. Left undefined when the field isn't set on the work item so
    // callers can tell "not tracked" from "tracked as zero"; the UI renders
    // either as 0h.
    completedWork: readEffortField(fields, 'Microsoft.VSTS.Scheduling.CompletedWork'),
    remainingWork: readEffortField(fields, 'Microsoft.VSTS.Scheduling.RemainingWork'),
    originalEstimate: readEffortField(fields, 'Microsoft.VSTS.Scheduling.OriginalEstimate'),
    approvedBy: readIdentityField(
      fields['Custom.ApprovedBy'],
      organization?.devOpsOrg || undefined
    ),
    approvedDate: readDateField(fields['Custom.ApprovedDate']),
    comments: [],
  };
}

/**
 * A person held in an identity field, as a User, or undefined when unset.
 *
 * The batch read returns an identity object; older responses and some
 * customised fields hold the "Name <email>" string instead. Both are
 * accepted, and anything else is treated as unset rather than shown wrongly.
 *
 * `organization` is the one the work item came from. When DevOps gives no
 * image, the avatar route has to be told which organisation to ask: a plain
 * `<img>` request carries no `x-devops-org` header, so without it the route
 * fell back to the server default -- or answered 400 with none set (#674
 * review).
 */
export function readIdentityField(raw: unknown, organization?: string): User | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object') {
    const identity = raw as { displayName?: unknown; uniqueName?: unknown; id?: unknown };
    const name = typeof identity.displayName === 'string' ? identity.displayName.trim() : '';
    if (!name) return undefined;
    const imageUrl =
      typeof (raw as { imageUrl?: unknown }).imageUrl === 'string'
        ? (raw as { imageUrl: string }).imageUrl
        : undefined;
    const user = identityToUser({
      displayName: name,
      uniqueName: typeof identity.uniqueName === 'string' ? identity.uniqueName : '',
      id: typeof identity.id === 'string' ? identity.id : '',
      // Only a string: anything else would reach the client as avatarUrl.
      imageUrl,
    });
    if (user && !imageUrl && user.id && organization) {
      user.avatarUrl = `/api/devops/avatar/${encodeURIComponent(user.id)}?org=${encodeURIComponent(organization)}`;
    }
    return user;
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const match = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw.trim());
  const displayName = (match ? match[1] : raw).trim();
  return { id: '', displayName: displayName || raw.trim(), email: match ? match[2] : '' };
}

/** A date field as a Date, or undefined when unset or not a date. */
export function readDateField(raw: unknown): Date | undefined {
  if (typeof raw !== 'string' && !(raw instanceof Date)) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Read a scheduling/effort field as a number.
 *
 * DevOps omits these fields entirely when they've never been set, and can
 * return them as strings on some templates, so coerce and reject anything
 * non-finite rather than letting NaN reach the UI.
 */
function readEffortField(fields: Record<string, unknown>, fieldRef: string): number | undefined {
  const raw = fields[fieldRef];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

// Thrown by AzureDevOpsService methods when the upstream DevOps API returns
// a non-OK response. Callers can check `.status` to map to user-facing errors
// (401/403 → permissions, 404 → not found, etc.) without parsing the message.
export class DevOpsApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * Reference names of the fields a refused update left empty, when DevOps
     * said so (see `rule-validation.ts`). Empty for every other failure.
     */
    public readonly missingFields: string[] = []
  ) {
    super(message);
    this.name = 'DevOpsApiError';
  }
}

/** Ceiling on the org-level work item lookup, which callers await inline. */
const ORG_LOOKUP_TIMEOUT_MS = 15_000;

/**
 * Most work items one WIQL query may return.
 *
 * Azure DevOps refuses a query matching more than this with VS402337 rather
 * than truncating it, so the ceiling has to be asked for rather than
 * discovered. 20,000 is the service's own limit.
 */
const WIQL_MAX_RESULTS = 20_000;

/**
 * State names that every work item type defining them treats as Removed.
 *
 * Only these are safe to exclude from the WIQL query, which can filter on the
 * state name but knows nothing about types. A name that is Removed for one
 * type and something else for another is left in, and sorted out per item by
 * `isRemovedItem` (#277).
 */
export function isRemovedForEveryType(
  stateCategories: Record<string, string>,
  categoriesByProjectType?: Record<string, Record<string, Record<string, string>>>,
  discoveryComplete = true
): Set<string> {
  const hasPerType = Object.keys(categoriesByProjectType ?? {}).length > 0;

  // Excluding a name from the query is unrecoverable — items never fetched
  // can't be filtered back in. A partial picture is not agreement, so nothing
  // is excluded and every candidate goes to the per-item check instead.
  if (hasPerType && !discoveryComplete) return new Set<string>();

  const categoriesSeen = new Map<string, Set<string>>();

  for (const byType of Object.values(categoriesByProjectType ?? {})) {
    for (const byState of Object.values(byType)) {
      for (const [state, category] of Object.entries(byState)) {
        (categoriesSeen.get(state) ?? categoriesSeen.set(state, new Set()).get(state)!).add(
          category
        );
      }
    }
  }

  const removedOnly = new Set<string>();
  for (const [state, category] of Object.entries(stateCategories)) {
    const seen = categoriesSeen.get(state);
    // No per-type data for this state (discovery failed, or it came only from
    // the flat map): fall back to the flat category, as before #277.
    if (!seen || seen.size === 0) {
      if (category === 'Removed') removedOnly.add(state);
      continue;
    }
    if (seen.size === 1 && seen.has('Removed')) removedOnly.add(state);
  }
  return removedOnly;
}

/**
 * When a work item revision was made.
 *
 * Not the update's `revisedDate`: in the updates API that is when the revision
 * was *superseded*, so it is the time of the next change, and for the latest
 * revision it is the 9999-01-01 sentinel. History showed every entry one
 * change late and the newest as "01 Jan 9999" (#233). The revision's own
 * `System.ChangedDate` is the time it was made. `revisedDate` is only a
 * fallback, and never the sentinel; an empty string means "unknown".
 */
export function revisionTimestamp(update: {
  revisedDate?: string;
  fields?: Record<string, { oldValue?: unknown; newValue?: unknown }>;
}): string {
  const changedDate = update.fields?.['System.ChangedDate']?.newValue;
  if (typeof changedDate === 'string' && changedDate) return changedDate;
  const revised = update.revisedDate;
  if (revised && !revised.startsWith('9999-')) return revised;
  return '';
}

/**
 * Split the board's state names between its three WIQL queries.
 *
 * `closedStates` go to the query limited to the closed window, `openStates` to
 * the 90-day query, and `resolvedStates` to a query with no date floor at all.
 *
 * Only Completed states belong in the short window. Resolved means the work is
 * done but not yet verified, so the item still needs attention and must stay on
 * the board however long it sits there. It used to share the closed window with
 * Closed, which made resolved items disappear the moment they were resolved
 * (#436); moving it to the 90-day window only postponed that, and 84 items
 * resolved as far back as February had already fallen out of it (#518). A state
 * whose purpose is to hold work pending somebody's decision cannot be trimmed
 * by age — the oldest item in it is the one most in need of being seen. The
 * 90-day floor stays for the genuinely open states, where an untouched item
 * really is stale and the board really is a daily stand-up tool.
 *
 * As with the Removed filter, the flat map is lossy when two types use one
 * state name in different categories. Putting a name in the closed window hides
 * older items of every type that uses it, so a name goes there only when every
 * type that defines it agrees it is Completed. When discovery was partial, an
 * undiscovered type may use the name differently, so nothing is known to be
 * agreed and every name goes to the 90-day query -- which means that while
 * discovery is partial, Resolved items older than 90 days are hidden again.
 * That is the #518 symptom returning, and it is accepted deliberately: the
 * alternative is to trust a name is Resolved on the word of the types that did
 * load, and a name wrongly left unwindowed would drag an entire project's
 * closed history onto the board. Hiding the old resolved items is recoverable
 * once discovery succeeds; the other way round is not.
 * The closed items that query brings in are trimmed per item by
 * `isOutsideClosedWindow`.
 */
export function partitionStandupStates(
  stateCategories: Record<string, string>,
  removedOnly: Set<string>,
  categoriesByProjectType?: Record<string, Record<string, Record<string, string>>>,
  discoveryComplete = true
): { closedStates: string[]; openStates: string[]; resolvedStates: string[] } {
  const categoriesSeen = new Map<string, Set<string>>();
  for (const byType of Object.values(categoriesByProjectType ?? {})) {
    for (const byState of Object.values(byType)) {
      for (const [state, category] of Object.entries(byState)) {
        (categoriesSeen.get(state) ?? categoriesSeen.set(state, new Set()).get(state)!).add(
          category
        );
      }
    }
  }

  // Agreement among the types that define a name. Partial discovery means an
  // undiscovered type may use the name differently, so nothing counts as
  // agreed and every name falls through to the branch that fetches most.
  const hasPerType = Object.keys(categoriesByProjectType ?? {}).length > 0;
  const agreedOn = (state: string, category: string, want: string): boolean => {
    if (hasPerType && !discoveryComplete) return false;
    const seen = categoriesSeen.get(state);
    if (!seen || seen.size === 0) return category === want;
    // A Removed category alongside the one we want doesn't disqualify the name:
    // the Removed items are filtered out per item anyway.
    return [...seen].every((c) => c === want || c === 'Removed') && seen.has(want);
  };

  const closedStates: string[] = [];
  const openStates: string[] = [];
  const resolvedStates: string[] = [];
  for (const [state, category] of Object.entries(stateCategories)) {
    if (removedOnly.has(state)) continue;
    // Resolved is tested first: a name every type calls Resolved must not be
    // windowed, and it can never also be agreed Completed.
    if (agreedOn(state, category, 'Resolved')) resolvedStates.push(state);
    else if (agreedOn(state, category, 'Completed')) closedStates.push(state);
    else openStates.push(state);
  }
  return { closedStates, openStates, resolvedStates };
}

/** Whether this item's state is Removed *for this item's own project and type*. */
export function isRemovedItem(
  item: DevOpsWorkItem,
  stateCategories: Record<string, string>,
  categoriesByProjectType?: Record<string, Record<string, Record<string, string>>>
): boolean {
  const fields = item.fields || {};
  const state = fields['System.State'] as string | undefined;
  if (!state) return false;

  // With no per-type data at all, the flat map is all there is — the
  // pre-#277 behaviour.
  if (Object.keys(categoriesByProjectType ?? {}).length === 0) {
    return stateCategories[state] === 'Removed';
  }

  const project = fields['System.TeamProject'] as string | undefined;
  const type = fields['System.WorkItemType'] as string | undefined;
  const perType = project && type ? categoriesByProjectType?.[project]?.[type]?.[state] : undefined;

  // Detailed data exists but says nothing about this item — its project or
  // type is missing, or discovery never reached them. Keep it: the flat map is
  // exactly the lossy answer this filter exists to avoid, and showing one
  // stale item beats hiding a live one.
  if (perType === undefined) return false;

  return perType === 'Removed';
}

/**
 * When a work item was closed.
 *
 * `ClosedDate` is set by the process on the transition into a Completed state,
 * so it is the date the board's closed columns are actually about. ChangedDate
 * is not: editing a long-closed item changes it, which is how a task closed in
 * May came to sit in a column labelled as the last seven days (#6713).
 *
 * ChangedDate is the fallback, for a process that leaves ClosedDate unset. It
 * restores exactly the behaviour this function used to have, so an
 * organisation whose items carry no ClosedDate sees no change rather than an
 * empty column -- the same way the Removed filter keeps an item it cannot
 * judge instead of hiding it.
 */
export function closedDateOf(item: DevOpsWorkItem): string | undefined {
  const fields = item.fields || {};
  const closed = fields['Microsoft.VSTS.Common.ClosedDate'] as string | undefined;
  return closed || (fields['System.ChangedDate'] as string | undefined);
}

/**
 * Whether an item is closed for its own type and was closed outside the
 * window `[windowStart, windowEnd)`. A null `windowStart` is the "All"
 * choice: no floor, so only the upper bound applies (#6713).
 *
 * Two kinds of item reach this. A state name that is Completed for one type
 * and open for another, or whose types were not all discovered, is queried
 * over 90 days so open items keep showing (#436); this trims the closed ones
 * back to the window. The closed query's own items are trimmed here too,
 * because that query can only bound ChangedDate -- a date-only WIQL bound on
 * the coarse field -- while the window is about the closed date, and
 * ChangedDate is never earlier than it. An item whose type has no per-type
 * data is kept, as `isRemovedItem` keeps one.
 */
export function isOutsideClosedWindow(
  item: DevOpsWorkItem,
  windowStart: string | null,
  windowEnd: string,
  categoriesByProjectType?: Record<string, Record<string, Record<string, string>>>
): boolean {
  const fields = item.fields || {};
  const state = fields['System.State'] as string | undefined;
  const project = fields['System.TeamProject'] as string | undefined;
  const type = fields['System.WorkItemType'] as string | undefined;
  const closed = closedDateOf(item);
  if (!state || !project || !type || !closed) return false;

  if (categoriesByProjectType?.[project]?.[type]?.[state] !== 'Completed') return false;

  const closedAt = new Date(closed).getTime();
  if (windowStart !== null && closedAt < new Date(windowStart).getTime()) return true;
  return closedAt >= new Date(windowEnd).getTime();
}

/**
 * DevOps has no notion of a private comment, so an internal note is marked in
 * the text itself. The prefix is the only record that a note was meant to stay
 * off the customer's email -- the comments endpoint filters on it when building
 * reply history, and reading it back is how the badge appears in the timeline.
 *
 * Matched at the start only, and tolerant of the leading markup DevOps wraps
 * text in. A note quoting the phrase mid-body is not a note.
 */
const INTERNAL_NOTE_MARKER = /^(\s*(?:<[^>]+>\s*)*)\[Internal Note\]\s*/i;

export function isInternalNote(text: string): boolean {
  return INTERNAL_NOTE_MARKER.test(text ?? '');
}

/** Drop the marker for display; the badge says it better than the text does. */
export function stripInternalNoteMarker(text: string): string {
  return (text ?? '').replace(INTERNAL_NOTE_MARKER, '$1');
}

export class AzureDevOpsService {
  private accessToken: string;
  private organization: string;

  /**
   * `organization` is the one the user selected (`x-devops-org`). Without it
   * the server default `AZURE_DEVOPS_ORG` is used; with neither this throws
   * `MissingDevOpsOrgError` rather than guessing.
   */
  constructor(accessToken: string, organization?: string | null) {
    this.accessToken = accessToken;
    this.organization = devOpsOrgOrDefault(organization);
  }

  /**
   * SLA level per project, from the descriptions of this organization's
   * projects ("SLA: Gold"), so any organization's settings apply, not only
   * the server default's.
   */
  private async projectSLAMap(projects: DevOpsProject[]): Promise<Record<string, SLALevel>> {
    const map: Record<string, SLALevel> =
      this.organization.toLowerCase() === (configuredDevOpsOrg() || '').toLowerCase()
        ? { ...(await getProjectSLAMap()) }
        : {};
    for (const project of projects) {
      const level = parseSLAFromDescription(project.description || '');
      if (level) map[project.name] = level;
    }
    return map;
  }

  /** The Azure DevOps organization this service talks to. */
  get organizationName(): string {
    return this.organization;
  }

  private get baseUrl(): string {
    return `https://dev.azure.com/${this.organization}`;
  }

  private get headers(): HeadersInit {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
    };
  }

  // Get all projects the user has access to (cached for 30s per org and user).
  // `signal` lets a caller that can do without the list give up sooner than
  // the per-page deadline (#873).
  async getProjects(options: { signal?: AbortSignal } = {}): Promise<DevOpsProject[]> {
    const key = `${this.organization.toLowerCase()}/${await tokenIdentity(this.accessToken)}`;
    const now = Date.now();
    const cached = projectListCache.get(key);
    if (cached && now - cached.timestamp < PROJECT_CACHE_TTL_MS) {
      return cached.data;
    }

    // Every page, not just DevOps's default first 100 (#845)
    const projects = await fetchAllProjectPages<DevOpsProject>(
      `${this.baseUrl}/_apis/projects?api-version=7.0`,
      async (pageUrl, pageSignal) => {
        const signal = options.signal ? AbortSignal.any([options.signal, pageSignal]) : pageSignal;
        const response = await fetch(pageUrl, { headers: this.headers, signal });
        if (!response.ok) {
          throw new Error(`Failed to fetch projects: ${response.statusText}`);
        }
        return response;
      }
    );
    // Tokens are refreshed hourly, so drop entries nobody can hit again
    for (const [entry, value] of projectListCache) {
      if (now - value.timestamp >= PROJECT_CACHE_TTL_MS) projectListCache.delete(entry);
    }
    projectListCache.set(key, { data: projects, timestamp: now });
    return projects;
  }

  /**
   * The field names this organization defines, or `null` when they could not be
   * read.
   *
   * One organization-level call covers every project. `null` is deliberately
   * distinct from an empty set: it means "unknown", and the caller then asks
   * only for the fields every process is guaranteed to have, rather than
   * assuming nothing exists.
   */
  private async availableFieldNames(): Promise<Set<string> | null> {
    const key = this.organization.toLowerCase();
    const now = Date.now();
    const cached = fieldNameCache.get(key);
    if (cached && now - cached.timestamp < FIELD_NAME_TTL_MS) return cached.data;

    const inFlight = fieldNameInFlight.get(key);
    if (inFlight) return inFlight;

    const request = (async (): Promise<Set<string> | null> => {
      try {
        // Bounded like the other organisation-level lookups: this sits on the
        // critical path of every ticket read, so a request that never settles
        // would hang the list. A timeout lands in the catch below and falls
        // back to the core fields, which is the point of the fallback.
        const response = await fetch(`${this.baseUrl}/_apis/wit/fields?api-version=7.0`, {
          headers: this.headers,
          signal: AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS),
        });
        if (!response.ok) {
          console.error(
            `Failed to read field names for ${this.organization}: ${response.statusText}`
          );
          return null;
        }
        const data = await response.json();
        const names = new Set<string>(
          ((data.value ?? []) as { referenceName?: string }[])
            .map((field) => field.referenceName)
            .filter((name): name is string => Boolean(name))
        );
        fieldNameCache.set(key, { data: names, timestamp: Date.now() });
        return names;
      } catch (error) {
        console.error(`Failed to read field names for ${this.organization}:`, error);
        return null;
      } finally {
        fieldNameInFlight.delete(key);
      }
    })();

    fieldNameInFlight.set(key, request);
    return request;
  }

  // Get the process template name for a project
  async getProjectProcessTemplate(projectName: string): Promise<string | null> {
    try {
      // First get available processes to build a map of process IDs to names
      // Bounded, like the other organisation-level lookups. Ticket creation
      // waits on this when the caller named no work item type, so a stalled
      // response would hold the create rather than just this read. An abort
      // lands in the catch below and answers null, which is the fallback.
      const processesResponse = await fetch(
        `${this.baseUrl}/_apis/work/processes?api-version=7.1-preview.2`,
        { headers: this.headers, signal: AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS) }
      );

      const processMap = new Map<string, string>();
      if (processesResponse.ok) {
        const processesData = await processesResponse.json();
        for (const process of processesData.value || []) {
          if (process.typeId && process.name) {
            processMap.set(process.typeId, process.name);
          }
        }
      }

      // Get project properties which includes process template info
      const propsResponse = await fetch(
        `${this.baseUrl}/_apis/projects/${encodeURIComponent(projectName)}/properties?api-version=7.1-preview.1`,
        { headers: this.headers, signal: AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS) }
      );

      if (!propsResponse.ok) {
        return null;
      }

      const propsData = await propsResponse.json();
      const properties = propsData.value || [];

      // Get the ProcessTemplateType
      const processTemplateTypeProp = properties.find(
        (p: { name: string; value: string }) => p.name === 'System.ProcessTemplateType'
      );

      if (processTemplateTypeProp?.value) {
        const templateName = processMap.get(processTemplateTypeProp.value);
        if (templateName) return templateName;
      }

      // Fallback to CurrentProcessTemplateId
      const currentProcessIdProp = properties.find(
        (p: { name: string; value: string }) => p.name === 'System.CurrentProcessTemplateId'
      );
      if (currentProcessIdProp?.value) {
        const templateName = processMap.get(currentProcessIdProp.value);
        if (templateName) return templateName;
      }

      // Final fallback to System.Process Template name
      const templateNameProp = properties.find(
        (p: { name: string; value: string }) => p.name === 'System.Process Template'
      );
      return templateNameProp?.value || null;
    } catch (error) {
      console.error(`Failed to get process template for project ${projectName}:`, error);
      return null;
    }
  }

  // Get state definitions for a work item type (name, color, category from DevOps)
  async getWorkItemTypeStates(
    projectName: string,
    typeName: string
  ): Promise<{ name: string; color: string; category: string }[]> {
    try {
      const response = await fetch(
        `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(typeName)}/states?api-version=7.0`,
        { headers: this.headers }
      );
      if (!response.ok) return [];
      const data = await response.json();
      return (data.value || []).map((s: { name: string; color: string; category: string }) => ({
        name: s.name,
        color: s.color,
        category: s.category,
      }));
    } catch {
      return [];
    }
  }

  // Get work items from a specific project
  // By default, filters to work items with "ticket" tag
  // Set ticketsOnly=false to get all work items regardless of tags
  async getTickets(
    projectName: string,
    options?: {
      additionalFilters?: string;
      ticketsOnly?: boolean;
      allowedTypes?: string[];
    }
  ): Promise<DevOpsWorkItem[]> {
    const { additionalFilters, ticketsOnly = true, allowedTypes } = options || {};

    // WIQL query - optionally filter to tickets.
    //
    // A ticket is either tagged `ticket` or *is* a `Ticket` work item type
    // (#7774). The tag alone was the whole definition, and a tag is editable
    // by anyone with the work item open: remove it by accident and the ticket
    // vanishes from ZapDesk while still sitting in DevOps -- the risk raised
    // on the board as AB#7774. A work item type cannot be edited away in the
    // same breath, so on the Support Ticket process (#569) the type carries
    // the meaning and the tag becomes belt-and-braces, not the only thread.
    //
    // Both halves are kept, not swapped: every project on a development
    // process still identifies its tickets by tag, and must keep working.
    const ticketTagClause = ticketsOnly
      ? "AND ([System.Tags] CONTAINS 'ticket' OR [System.WorkItemType] = 'Ticket')"
      : '';
    // Optionally restrict to specific work item types (e.g., exclude Epic, Feature, User Story)
    const typeClause = allowedTypes?.length
      ? `AND [System.WorkItemType] IN (${allowedTypes.map((t) => `'${escapeWiql(t)}'`).join(', ')})`
      : '';
    const wiql = {
      query: `
        SELECT [System.Id], [System.Title], [System.State], [System.CreatedDate],
               [System.ChangedDate], [System.CreatedBy], [System.AssignedTo],
               [System.Tags], [Microsoft.VSTS.Common.Priority], [System.Description],
               [System.WorkItemType], [System.AreaPath], [System.TeamProject]
        FROM WorkItems
        WHERE [System.TeamProject] = '${escapeWiql(projectName)}'
          ${ticketTagClause}
          ${typeClause}
          ${additionalFilters || ''}
        ORDER BY [System.ChangedDate] DESC
      `,
    };

    const queryResponse = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/wiql?api-version=7.0`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(wiql),
      }
    );

    if (!queryResponse.ok) {
      throw new Error(`Failed to query work items: ${queryResponse.statusText}`);
    }

    const queryData = await queryResponse.json();
    const workItemIds = queryData.workItems?.map((wi: { id: number }) => wi.id) || [];

    if (workItemIds.length === 0) {
      return [];
    }

    // Fetch work item details in batches
    const batchSize = 200;
    const allWorkItems: DevOpsWorkItem[] = [];

    // Only fields this organization defines: naming an absent one fails the
    // whole batch with 400 TF51535, losing every ticket in it (see
    // work-item-fields.ts).
    const fields = ticketFieldsToRequest(await this.availableFieldNames()).join(',');

    for (let i = 0; i < workItemIds.length; i += batchSize) {
      const batch = workItemIds.slice(i, i + batchSize);
      const workItemsResponse = await fetch(
        `${this.baseUrl}/_apis/wit/workitems?ids=${batch.join(',')}&fields=${fields}&api-version=7.0`,
        { headers: this.headers }
      );

      if (!workItemsResponse.ok) {
        throw new Error(`Failed to fetch work items: ${workItemsResponse.statusText}`);
      }

      const workItemsData = await workItemsResponse.json();
      allWorkItems.push(...workItemsData.value);
    }

    return allWorkItems;
  }

  /**
   * The title a work item was created with, from its first revision, or null
   * when it cannot be read.
   *
   * Customer emails thread by subject, so the update notification keeps using
   * the title the conversation started under however often it changes (#7724).
   */
  async getOriginalTitle(projectName: string, workItemId: number): Promise<string | null> {
    try {
      const response = await fetch(
        `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}/revisions?$top=1&api-version=7.0`,
        // A stalled lookup times out and falls back like any other failure.
        { headers: this.headers, signal: AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS) }
      );
      if (!response.ok) return null;
      const data = (await response.json()) as {
        value?: Array<{ fields?: { 'System.Title'?: unknown } }>;
      };
      const title = data.value?.[0]?.fields?.['System.Title'];
      return typeof title === 'string' && title.trim() ? title : null;
    } catch {
      return null;
    }
  }

  // Get a single work item by ID
  async getWorkItem(projectName: string, workItemId: number): Promise<DevOpsWorkItem> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}?$expand=all&api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      // Carry the status: callers that search every project need to tell
      // "not in this project" apart from auth, throttling and outages.
      throw new DevOpsApiError(
        response.status,
        `Failed to fetch work item: ${response.statusText}`
      );
    }

    return response.json();
  }

  // Org-level work item fetch — works without knowing the project up front.
  // Used by routes that mutate a single work item: cheaper and more reliable
  // than iterating every accessible project to find which one owns it.
  // Pass `fields` to request a minimal payload (e.g. ['System.TeamProject'])
  // when the caller only needs a specific field; omit it for the full expansion.
  async getWorkItemByIdOrgLevel(
    workItemId: number,
    fields?: string[]
  ): Promise<DevOpsWorkItem | null> {
    const selector =
      fields && fields.length > 0
        ? `fields=${fields.map(encodeURIComponent).join(',')}`
        : `$expand=all`;
    // The PATCH handler awaits this before it can do anything, so a request
    // that never settles leaves the whole type change hanging. AbortSignal
    // .timeout needs no manual clear-up, unlike a setTimeout'd controller.
    const response = await fetch(
      `${this.baseUrl}/_apis/wit/workitems/${workItemId}?${selector}&api-version=7.1`,
      { headers: this.headers, signal: AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS) }
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      // Azure DevOps usually puts the actionable reason (permission scope,
      // invalid request, etc.) in the response body — include it so the 500s
      // surfaced by callers aren't just bare status codes.
      let detail = '';
      try {
        const body = await response.text();
        // DevOps can answer with an HTML error page, and this message is
        // returned to the client by the type route — take the body only when
        // it reads like a plain message, and keep it short.
        const text = body.replace(/\s+/g, ' ').trim();
        if (text && !/[<>]/.test(text)) detail = `: ${text.slice(0, 200)}`;
      } catch {
        // ignore — body read shouldn't mask the underlying HTTP failure
      }
      throw new Error(
        `Failed to fetch work item ${workItemId}: ${response.status} ${response.statusText}${detail}`
      );
    }
    return response.json();
  }

  // Lightweight check if a work item exists (org-level, no project needed, minimal fields)
  // Returns: 'exists' | 'not_found' | 'error'
  async workItemExists(workItemId: number): Promise<'exists' | 'not_found' | 'error'> {
    const response = await fetch(
      `${this.baseUrl}/_apis/wit/workitems/${workItemId}?fields=System.Id&api-version=7.0`,
      { headers: this.headers }
    );
    if (response.ok) return 'exists';
    if (response.status === 404) return 'not_found';
    return 'error';
  }

  // Org-level fetch of a work item with the minimal fields needed for search/preview.
  // Unlike getWorkItem, no project name is required and tag filters do not apply,
  // so this finds any work item the user can access (Bug, Checkpoint, Feature, etc.).
  async findWorkItemById(workItemId: number): Promise<DevOpsWorkItem | null> {
    // Same org-level lookup as getWorkItemByIdOrgLevel, so it delegates rather
    // than keeping a second copy that drifts — this one used to throw with
    // only statusText, losing the reason DevOps gave.
    return this.getWorkItemByIdOrgLevel(workItemId, [
      'System.Id',
      'System.Title',
      'System.State',
      'System.WorkItemType',
      'System.TeamProject',
    ]);
  }

  // Get comments for a work item
  async getWorkItemComments(
    projectName: string,
    workItemId: number,
    options: { zendeskImport?: boolean } = {}
  ): Promise<TicketComment[]> {
    return (await this.readWorkItemComments(projectName, workItemId, undefined, options)).comments;
  }

  /**
   * A work item's comments, and whether they are all of them: DevOps returns
   * one page and a continuation token when more remain. `signal` bounds the
   * comments request, body read included. `zendeskImport`, for a ticket tagged
   * `zendesk-import`, credits each comment to the author and time its import
   * header names, as the import's single account wrote them all (#712).
   */
  async readWorkItemComments(
    projectName: string,
    workItemId: number,
    signal?: AbortSignal,
    { zendeskImport = false }: { zendeskImport?: boolean } = {}
  ): Promise<{ comments: TicketComment[]; complete: boolean }> {
    const [response, recorded] = await Promise.all([
      fetch(
        `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}/comments?api-version=7.0-preview`,
        { headers: this.headers, signal }
      ),
      this.getRecordedCommentAuthors(projectName, workItemId),
    ]);

    if (!response.ok) {
      throw new Error(`Failed to fetch comments: ${response.statusText}`);
    }

    const data = await response.json();
    const complete = !data.continuationToken && !data.nextPage;
    const comments: TicketComment[] =
      data.comments?.map(
        (c: {
          id: number;
          text: string;
          createdDate: string;
          createdBy: { displayName: string; uniqueName: string; id: string; imageUrl?: string };
        }) => {
          // An imported comment: the history names its real author and time.
          const original = recordedAuthorFor(c, recorded);
          // A Zendesk import names the author, time and kind in the text (#712).
          const zendesk = !original && zendeskImport ? zendeskCommentOrigin(c.text) : null;
          return {
            id: c.id,
            content: stripInternalNoteMarker(c.text),
            createdAt: new Date(original?.at ?? zendesk?.at ?? c.createdDate),
            author: original
              ? {
                  id: original.by.id ?? original.by.displayName ?? '',
                  displayName: original.by.displayName ?? '',
                  email: original.by.uniqueName?.includes('@') ? original.by.uniqueName : '',
                  avatarUrl: original.by.imageUrl,
                }
              : zendesk?.author
                ? { id: `zendesk:${zendesk.author}`, displayName: zendesk.author, email: '' }
                : commentAuthor(c.text, c.createdBy),
            isInternal: isInternalNote(c.text) || zendesk?.internal === true,
          };
        }
      ) || [];
    return { comments, complete };
  }

  /**
   * The author and time each comment-adding revision records (see
   * comment-revisions.ts). Comments still load if this read fails; they
   * then show as the Comments list has them.
   */
  private async getRecordedCommentAuthors(
    projectName: string,
    workItemId: number
  ): Promise<Map<number, RecordedAuthor>> {
    const PAGE = 200;
    const revisions: RawRevision[] = [];
    try {
      // One deadline for every page, body reads included: it, not a page
      // count, bounds the read, so a long history is read to its end.
      const signal = AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS);
      for (let page = 0; ; page++) {
        const response = await fetch(
          `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}/updates?$top=${PAGE}&$skip=${page * PAGE}&api-version=7.0`,
          { headers: this.headers, signal }
        );
        if (!response.ok) return new Map();
        const data = await response.json();
        const batch: RawRevision[] = Array.isArray(data.value) ? data.value : [];
        revisions.push(...batch);
        if (batch.length < PAGE) break;
      }
      return recordedAuthors(revisions);
    } catch {
      return new Map();
    }
  }

  // Get work item update history (revisions with field changes)
  async getWorkItemUpdates(projectName: string, workItemId: number): Promise<WorkItemUpdate[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}/updates?api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch work item updates: ${response.statusText}`);
    }

    const data = await response.json();

    // Fields we care about for the history view
    const trackedFields = new Set([
      'System.State',
      'System.AssignedTo',
      'System.Title',
      'Microsoft.VSTS.Common.Priority',
      'System.Tags',
      'System.AreaPath',
    ]);

    return (data.value || [])
      .filter(
        (update: {
          id: number;
          fields?: Record<string, { oldValue?: unknown; newValue?: unknown }>;
        }) => {
          // Skip revision 1 (creation) unless it has meaningful tracked fields
          if (update.id === 1) return true;
          if (!update.fields) return false;
          // Only include updates that changed tracked fields
          return Object.keys(update.fields).some((key) => trackedFields.has(key));
        }
      )
      .map(
        (update: {
          id: number;
          rev: number;
          revisedBy: {
            displayName: string;
            uniqueName: string;
            id: string;
            imageUrl?: string;
          };
          revisedDate: string;
          fields?: Record<string, { oldValue?: unknown; newValue?: unknown }>;
        }) => {
          // Filter fields to only tracked ones and normalize identity values
          const fields: Record<string, { oldValue?: string; newValue?: string }> = {};
          if (update.fields) {
            for (const [key, value] of Object.entries(update.fields)) {
              if (trackedFields.has(key)) {
                fields[key] = {
                  oldValue: historyFieldValue(key, value.oldValue),
                  newValue: historyFieldValue(key, value.newValue),
                };
              }
            }
          }

          return {
            id: update.id,
            rev: update.rev,
            revisedBy: {
              id: update.revisedBy.id,
              displayName: update.revisedBy.displayName,
              email: update.revisedBy.uniqueName,
              avatarUrl: update.revisedBy.imageUrl,
            },
            revisedDate: revisionTimestamp(update),
            fields,
          };
        }
      );
  }

  // Create a new work item (ticket)
  // workItemType: the type to create (e.g., "Task", "Issue") - depends on process template
  // hasPriority: whether the process template supports Priority field
  async createTicket(
    projectName: string,
    title: string,
    description: string,
    _requesterEmail: string,
    priority: number = 3,
    workItemType: string = 'Task',
    hasPriority: boolean = true
  ): Promise<DevOpsWorkItem> {
    const patchDocument: Array<{ op: string; path: string; value: string | number }> = [
      { op: 'add', path: '/fields/System.Title', value: title },
      { op: 'add', path: '/fields/System.Description', value: description },
      { op: 'add', path: '/fields/System.Tags', value: 'ticket' },
    ];

    // Only add Priority if the template supports it
    if (hasPriority) {
      patchDocument.push({
        op: 'add',
        path: '/fields/Microsoft.VSTS.Common.Priority',
        value: priority,
      });
    }

    const createUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/$${workItemType}?api-version=7.0`;
    const createHeaders = {
      ...this.headers,
      'Content-Type': 'application/json-patch+json',
    };

    const response = await fetch(createUrl, {
      method: 'POST',
      headers: createHeaders,
      body: JSON.stringify(patchDocument),
    });

    if (!response.ok) {
      const errorText = await response.text();

      // Handle required field validation errors by fetching defaults and retrying
      const retryDoc = await this.resolveRequiredFieldErrors(
        errorText,
        patchDocument,
        projectName,
        workItemType
      );
      if (retryDoc) {
        const retryResponse = await fetch(createUrl, {
          method: 'POST',
          headers: createHeaders,
          body: JSON.stringify(retryDoc),
        });
        if (retryResponse.ok) {
          return retryResponse.json();
        }
        const retryError = await retryResponse.text();
        throw new Error(`Failed to create work item: ${retryResponse.statusText} - ${retryError}`);
      }

      throw new Error(`Failed to create work item: ${response.statusText} - ${errorText}`);
    }

    return response.json();
  }

  // Get classification nodes (iterations or areas) for a project
  private async getClassificationNodes(
    projectName: string,
    structureType: 'iterations' | 'areas',
    depth: number = 10
  ): Promise<ClassificationNode[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/classificationnodes/${structureType}?$depth=${depth}&api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch ${structureType}: ${response.statusText}`);
    }

    const data = await response.json();
    return this.flattenClassificationNodes(
      data,
      structureType === 'iterations' ? 'iteration' : 'area'
    );
  }

  // Flatten nested classification nodes into a flat list with full paths
  private flattenClassificationNodes(
    node: {
      id: number;
      name: string;
      hasChildren: boolean;
      children?: Array<{
        id: number;
        name: string;
        hasChildren: boolean;
        children?: unknown[];
        path?: string;
      }>;
      path?: string;
    },
    structureType: 'area' | 'iteration',
    parentPath: string = ''
  ): ClassificationNode[] {
    const currentPath = parentPath ? `${parentPath}\\${node.name}` : node.name;
    const result: ClassificationNode[] = [
      {
        id: node.id,
        name: node.name,
        structureType,
        hasChildren: node.hasChildren,
        path: currentPath,
      },
    ];

    if (node.children) {
      for (const child of node.children) {
        result.push(
          ...this.flattenClassificationNodes(
            child as {
              id: number;
              name: string;
              hasChildren: boolean;
              children?: Array<{
                id: number;
                name: string;
                hasChildren: boolean;
                children?: unknown[];
                path?: string;
              }>;
              path?: string;
            },
            structureType,
            currentPath
          )
        );
      }
    }

    return result;
  }

  // Get all iterations for a project (flat list with paths)
  async getIterations(projectName: string): Promise<ClassificationNode[]> {
    return this.getClassificationNodes(projectName, 'iterations');
  }

  // Get all areas for a project (flat list with paths)
  async getAreas(projectName: string): Promise<ClassificationNode[]> {
    return this.getClassificationNodes(projectName, 'areas');
  }

  // Create a new work item (ticket) with assignee and custom tags
  async createTicketWithAssignee(
    projectName: string,
    title: string,
    description: string,
    options: {
      priority?: number | string;
      tags?: string[];
      assigneeId?: string;
      workItemType?: string;
      hasPriority?: boolean;
      priorityFieldRef?: string;
      /** The type also has Microsoft.VSTS.Common.Priority, to keep in step (#242). */
      mirrorBuiltInPriority?: boolean;
      additionalFields?: Record<string, string | number>;
      iterationPath?: string;
      areaPath?: string;
      parentId?: number;
    } = {}
  ): Promise<DevOpsWorkItem> {
    const {
      priority,
      tags = ['ticket'],
      assigneeId,
      workItemType = 'Task',
      hasPriority = true,
      priorityFieldRef,
      mirrorBuiltInPriority = false,
      additionalFields,
      iterationPath,
      areaPath,
      parentId,
    } = options;
    const patchDocument: Array<{ op: string; path: string; value: string | number }> = [
      { op: 'add', path: '/fields/System.Title', value: title },
      { op: 'add', path: '/fields/System.Description', value: description },
      { op: 'add', path: '/fields/System.Tags', value: tags.join('; ') },
    ];

    // Only add Priority if the template supports it and a value was provided
    if (hasPriority && priority != null && priority !== '') {
      const fieldPath = priorityFieldRef || 'Microsoft.VSTS.Common.Priority';
      patchDocument.push({
        op: 'add',
        path: `/fields/${fieldPath}`,
        value: priority,
      });

      // A label field such as Custom.PriorityLevel leaves the built-in
      // Priority at DevOps' default of 2, which is what ZapDesk reads -- so
      // Medium was shown as High (#242). Write the matching number too, when
      // the type has the built-in field and the label maps to one.
      const builtIn = 'Microsoft.VSTS.Common.Priority';
      const mirrored = builtInPriorityForLabel(priority);
      if (mirrorBuiltInPriority && fieldPath !== builtIn && mirrored !== undefined) {
        patchDocument.push({ op: 'add', path: `/fields/${builtIn}`, value: mirrored });
      }
    }

    if (assigneeId) {
      patchDocument.push({ op: 'add', path: '/fields/System.AssignedTo', value: assigneeId });
    }

    if (iterationPath) {
      patchDocument.push({ op: 'add', path: '/fields/System.IterationPath', value: iterationPath });
    }

    if (areaPath) {
      patchDocument.push({ op: 'add', path: '/fields/System.AreaPath', value: areaPath });
    }

    // Append any additional required fields, excluding fields already set above
    const reservedFields = new Set([
      'System.Title',
      'System.Description',
      'System.Tags',
      'System.AssignedTo',
    ]);
    if (additionalFields) {
      for (const [key, value] of Object.entries(additionalFields)) {
        if (value != null && value !== '' && !reservedFields.has(key)) {
          patchDocument.push({ op: 'add', path: `/fields/${key}`, value });
        }
      }
    }

    // Optional parent link. Relations use a different value shape than fields,
    // so they're appended outside patchDocument (which is reused on retry).
    const parentRelation =
      typeof parentId === 'number' && Number.isInteger(parentId) && parentId > 0
        ? {
            op: 'add',
            path: '/relations/-',
            value: {
              rel: 'System.LinkTypes.Hierarchy-Reverse',
              url: `${this.baseUrl}/_apis/wit/workItems/${parentId}`,
            },
          }
        : null;
    const buildBody = (
      doc: Array<{ op: string; path: string; value: string | number }>
    ): unknown[] => (parentRelation ? [...doc, parentRelation] : doc);

    const createUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/$${workItemType}?api-version=7.0`;
    const createHeaders = {
      ...this.headers,
      'Content-Type': 'application/json-patch+json',
    };

    const response = await fetch(createUrl, {
      method: 'POST',
      headers: createHeaders,
      body: JSON.stringify(buildBody(patchDocument)),
    });

    if (!response.ok) {
      const errorText = await response.text();

      // Handle required field validation errors by fetching defaults and retrying
      const retryDoc = await this.resolveRequiredFieldErrors(
        errorText,
        patchDocument,
        projectName,
        workItemType
      );
      if (retryDoc) {
        const retryResponse = await fetch(createUrl, {
          method: 'POST',
          headers: createHeaders,
          body: JSON.stringify(buildBody(retryDoc)),
        });
        if (retryResponse.ok) {
          return retryResponse.json();
        }
        const retryError = await retryResponse.text();
        throw new Error(`Failed to create work item: ${retryResponse.statusText} - ${retryError}`);
      }

      throw new Error(`Failed to create work item: ${response.statusText} - ${errorText}`);
    }

    return response.json();
  }

  /**
   * Parse RuleValidationException errors, fetch allowed values for required fields,
   * and return an updated patch document with defaults. Returns null if not applicable.
   */
  private async resolveRequiredFieldErrors(
    errorText: string,
    patchDocument: Array<{ op: string; path: string; value: string | number }>,
    projectName: string,
    workItemType: string
  ): Promise<Array<{ op: string; path: string; value: string | number }> | null> {
    try {
      const errorData = JSON.parse(errorText);
      const ruleErrors = errorData?.customProperties?.RuleValidationErrors;
      if (!ruleErrors || !Array.isArray(ruleErrors) || ruleErrors.length === 0) {
        return null;
      }

      const existingFields = new Set(patchDocument.map((d) => d.path));
      const retryDoc = [...patchDocument];
      let addedFields = 0;

      // Only auto-fill fields with constrained value lists (e.g., Severity, Priority).
      // Skip identity/people fields — those require user input via the UI.
      const IDENTITY_FIELD_PREFIXES = ['Custom.FoundBy', 'System.AssignedTo', 'System.CreatedBy'];

      for (const ruleError of ruleErrors) {
        const fieldRef: string = ruleError.fieldReferenceName;
        if (!fieldRef || existingFields.has(`/fields/${fieldRef}`)) continue;

        // Never auto-fill identity fields — they need explicit user selection
        if (IDENTITY_FIELD_PREFIXES.some((p) => fieldRef.startsWith(p))) {
          console.warn(`Skipping auto-fill for identity field ${fieldRef} — requires user input`);
          continue;
        }

        try {
          const fieldUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(workItemType)}/fields/${encodeURIComponent(fieldRef)}?$expand=allowedValues&api-version=7.1`;
          const fieldResponse = await fetch(fieldUrl, { headers: this.headers });
          if (fieldResponse.ok) {
            const fieldData = await fieldResponse.json();
            const allowedValues: string[] = fieldData.allowedValues || [];
            // Only auto-fill if the field has a small, constrained set of values
            if (allowedValues.length > 0 && allowedValues.length <= 20) {
              retryDoc.push({
                op: 'add',
                path: `/fields/${fieldRef}`,
                value: allowedValues[0],
              });
              addedFields++;
              console.log(
                `Auto-filling required field ${fieldRef}: "${allowedValues[0]}" (${allowedValues.length} options)`
              );
            } else if (allowedValues.length > 20) {
              console.warn(
                `Skipping auto-fill for ${fieldRef} — too many options (${allowedValues.length}), requires user input`
              );
            }
          }
        } catch (fieldErr) {
          console.warn(`Could not fetch allowed values for ${fieldRef}:`, fieldErr);
        }
      }

      return addedFields > 0 ? retryDoc : null;
    } catch {
      return null;
    }
  }

  // Get field info for a work item type (including allowed values and whether it's required)
  async getWorkItemTypeField(
    projectName: string,
    workItemType: string,
    fieldRef: string
  ): Promise<{ required: boolean; allowedValues: string[]; name: string }> {
    const url = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(workItemType)}/fields/${encodeURIComponent(fieldRef)}?$expand=allowedValues&api-version=7.1`;
    const response = await fetch(url, { headers: this.headers });

    if (!response.ok) {
      // The status travels with the error: a type without the field is a
      // 404, and callers tell that apart from a failure by the number, not
      // by a status text that can be empty.
      throw new DevOpsApiError(
        response.status,
        `Failed to fetch field info: ${response.statusText || response.status}`
      );
    }

    const data = await response.json();
    return {
      required: data.alwaysRequired || false,
      allowedValues: data.allowedValues || [],
      name: data.name || fieldRef,
    };
  }

  // Add a comment to a work item
  async addComment(projectName: string, workItemId: number, comment: string): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}/comments?api-version=7.0-preview`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ text: comment }),
      }
    );

    if (!response.ok) {
      throw new Error(`Failed to add comment: ${response.statusText}`);
    }
  }

  // Delete a work item — moves it to the DevOps Recycle Bin (reversible).
  // Pass destroy=true for a permanent, unrecoverable delete; whether the
  // caller is allowed to do that is enforced by DevOps based on the user's
  // role/PAT scope (no ZapDesk-side admin gate). Throws DevOpsApiError on
  // failure so callers can branch on `.status` cleanly.
  async deleteWorkItem(workItemId: number, destroy: boolean = false): Promise<void> {
    const url = `${this.baseUrl}/_apis/wit/workitems/${workItemId}?destroy=${destroy ? 'true' : 'false'}&api-version=7.0`;
    const response = await fetch(url, {
      method: 'DELETE',
      headers: this.headers,
    });

    if (!response.ok) {
      // Truncate upstream body so a verbose HTML/JSON error page can't blow up
      // logs or echo internal details back to the client via the thrown message.
      const rawBody = await response.text().catch(() => '');
      const snippet = rawBody.slice(0, 200).trim();
      const tail = rawBody.length > snippet.length ? '…' : '';
      throw new DevOpsApiError(
        response.status,
        `Failed to delete work item: ${response.status} ${response.statusText}${snippet ? ` - ${snippet}${tail}` : ''}`
      );
    }
  }

  // Change work item type (e.g., Task → Bug)
  // Azure DevOps supports this via PATCH with System.WorkItemType in the JSON patch body
  async changeWorkItemType(
    projectName: string,
    workItemId: number,
    newType: string,
    additionalFields?: Record<string, string | number>
  ): Promise<DevOpsWorkItem> {
    // First, get the current work item to read its current state
    const currentItem = await this.getWorkItem(projectName, workItemId);
    const currentState = currentItem.fields['System.State'];

    // Get valid states for the target work item type
    let targetState = currentState;
    try {
      const statesUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(newType)}/states?api-version=7.1`;
      const statesResponse = await fetch(statesUrl, { headers: this.headers });
      if (statesResponse.ok) {
        const statesData = await statesResponse.json();
        const validStates: { name: string; category: string }[] = statesData.value;
        const validStateNames = validStates.map((s) => s.name);

        if (!validStateNames.includes(currentState)) {
          // Try to find a state in the same category as the current state
          const currentTypeStatesUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(currentItem.fields['System.WorkItemType'])}/states?api-version=7.1`;
          const currentStatesResponse = await fetch(currentTypeStatesUrl, {
            headers: this.headers,
          });
          let currentCategory = 'Proposed';
          if (currentStatesResponse.ok) {
            const currentStatesData = await currentStatesResponse.json();
            const currentStateInfo = currentStatesData.value.find(
              (s: { name: string }) => s.name === currentState
            );
            if (currentStateInfo) {
              currentCategory = currentStateInfo.category;
            }
          }

          // Find a matching state by category, or fall back to first state
          const matchByCategory = validStates.find((s) => s.category === currentCategory);
          targetState = matchByCategory ? matchByCategory.name : validStates[0]?.name || 'New';
        }

        console.log(
          `Type change: ${currentItem.fields['System.WorkItemType']} → ${newType}, state: ${currentState} → ${targetState}, valid states: [${validStateNames.join(', ')}]`
        );
      } else {
        console.warn('Failed to fetch states for target type:', statesResponse.status);
      }
    } catch (err) {
      console.warn('Could not fetch valid states for target type, keeping current state:', err);
    }

    // Per Microsoft docs: use org-level URL (no project), set both WorkItemType and State
    // See: https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update
    const patchDoc: Array<{ op: string; path: string; value: string | number }> = [
      {
        op: 'add',
        path: '/fields/System.WorkItemType',
        value: newType,
      },
      {
        op: 'add',
        path: '/fields/System.State',
        value: targetState,
      },
    ];

    // Add any additional fields (e.g. Severity, Found By for Enhancement type)
    if (additionalFields) {
      for (const [fieldRef, value] of Object.entries(additionalFields)) {
        patchDoc.push({
          op: 'add',
          path: `/fields/${fieldRef}`,
          value,
        });
      }
    }

    console.log(`Changing work item ${workItemId} type to ${newType} with state ${targetState}`);

    const url = `${this.baseUrl}/_apis/wit/workitems/${workItemId}?api-version=7.1`;
    const patchHeaders = {
      ...this.headers,
      'Content-Type': 'application/json-patch+json',
    };

    const response = await fetch(url, {
      method: 'PATCH',
      headers: patchHeaders,
      body: JSON.stringify(patchDoc),
    });

    if (!response.ok) {
      const errorText = await response.text();

      // Check for required field validation errors and retry with defaults
      try {
        const errorData = JSON.parse(errorText);
        const ruleErrors = errorData?.customProperties?.RuleValidationErrors;
        if (ruleErrors && Array.isArray(ruleErrors) && ruleErrors.length > 0) {
          console.log('Type change has required field errors, fetching defaults...');
          const retryPatchDoc = [...patchDoc];

          for (const ruleError of ruleErrors) {
            const fieldRef: string = ruleError.fieldReferenceName;
            if (!fieldRef) continue;

            // Skip fields we already set
            if (fieldRef === 'System.WorkItemType' || fieldRef === 'System.State') continue;

            // Fetch allowed values for this field
            try {
              const fieldUrl = `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(newType)}/fields/${encodeURIComponent(fieldRef)}?$expand=allowedValues&api-version=7.1`;
              const fieldResponse = await fetch(fieldUrl, {
                headers: this.headers,
              });
              if (fieldResponse.ok) {
                const fieldData = await fieldResponse.json();
                const allowedValues: string[] = fieldData.allowedValues || [];
                if (allowedValues.length > 0) {
                  // Use the first allowed value as default
                  retryPatchDoc.push({
                    op: 'add',
                    path: `/fields/${fieldRef}`,
                    value: allowedValues[0],
                  });
                  console.log(
                    `Setting default for ${fieldRef}: "${allowedValues[0]}" (from ${allowedValues.length} options)`
                  );
                }
              }
            } catch (fieldErr) {
              console.warn(`Could not fetch allowed values for ${fieldRef}:`, fieldErr);
            }
          }

          // Retry with defaults for required fields
          if (retryPatchDoc.length > patchDoc.length) {
            console.log('Retrying type change with required field defaults...');
            const retryResponse = await fetch(url, {
              method: 'PATCH',
              headers: patchHeaders,
              body: JSON.stringify(retryPatchDoc),
            });

            if (retryResponse.ok) {
              return retryResponse.json();
            }

            const retryError = await retryResponse.text();
            console.error('Retry also failed:', retryResponse.status, retryError);
            throw new Error(
              `Failed to change work item type: ${retryResponse.statusText} - ${retryError}`
            );
          }
        }
      } catch (parseErr) {
        // If error isn't JSON or retry logic fails, fall through to original error
        if (parseErr instanceof Error && parseErr.message.startsWith('Failed to change')) {
          throw parseErr;
        }
      }

      console.error('Change type API response:', response.status, errorText);
      throw new Error(`Failed to change work item type: ${response.statusText} - ${errorText}`);
    }

    return response.json();
  }

  // Update work item state
  /**
   * @param additionalFields Fields the process requires for this transition,
   *   sent in the same revision as the state. A rule like "any state other
   *   than New requires Approved By and Approved Date" is evaluated per
   *   revision, so setting them in a second update would be rejected the same
   *   way as not setting them at all (#651).
   */
  async updateTicketState(
    projectName: string,
    workItemId: number,
    state: string,
    additionalFields?: Record<string, string>
  ): Promise<DevOpsWorkItem> {
    const patchDocument = [
      { op: 'add', path: '/fields/System.State', value: state },
      ...Object.entries(additionalFields ?? {}).map(([field, value]) => ({
        op: 'add',
        path: `/fields/${field}`,
        value,
      })),
    ];

    debugLog('[devops.updateTicketState] PATCH', {
      projectName,
      workItemId,
      state,
      additionalFields: Object.keys(additionalFields ?? {}),
    });

    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}?api-version=7.0`,
      {
        method: 'PATCH',
        headers: {
          ...this.headers,
          'Content-Type': 'application/json-patch+json',
        },
        body: JSON.stringify(patchDocument),
      }
    );

    if (!response.ok) {
      // DevOps returns a structured error body for blocked transitions
      // ("TF401320: Rule Error… transition not allowed"). Surface that so
      // the route can pass through a clear, user-facing reason instead of
      // collapsing it to a bare status code (issue #391).
      let detail = response.statusText;
      let missingFields: string[] = [];
      try {
        const body = await response.text();
        if (body) {
          try {
            const parsed = JSON.parse(body) as { message?: string };
            if (parsed.message) detail = parsed.message;
            // Which fields the rule wanted, so the board can ask for them
            // rather than show this message (#663).
            missingFields = missingFieldsFromRuleError(parsed);
          } catch {
            // Not JSON — most likely an HTML error page from a proxy in
            // front of DevOps. Keep the whole thing in the server log, but
            // only hand the client a short plain-text snippet: markup
            // carries no usable reason and can echo infrastructure detail
            // back to every authenticated caller.
            const excerpt = body.slice(0, 2000);
            console.error('[devops.updateTicketState] non-JSON error body', {
              projectName,
              workItemId,
              state,
              status: response.status,
              bodyLength: body.length,
              body: excerpt + (body.length > excerpt.length ? '… [truncated]' : ''),
            });
            const text = body.replace(/\s+/g, ' ').trim();
            if (text && !/[<>]/.test(text)) detail = text.slice(0, 200);
          }
        }
      } catch {
        // Body read failure — keep the status-text fallback above.
      }
      throw new DevOpsApiError(
        response.status,
        `Failed to update work item state: ${detail}`,
        missingFields
      );
    }

    return response.json();
  }

  // Update work item fields (assignee, priority, title, description)
  async updateTicketFields(
    projectName: string,
    workItemId: number,
    updates: {
      assignee?: string | null;
      priority?: number;
      title?: string;
      description?: string;
      tags?: string[];
      resolution?: string;
      mitigation?: string;
      workItemType?: string;
      completedWork?: number;
      remainingWork?: number;
      /** "Name <email>" to set, null to clear. */
      approvedBy?: string | null;
      /** A day, YYYY-MM-DD, to set; null to clear. */
      approvedDate?: string | null;
      /**
       * Fields the item's type requires, filled in from the edit form (#781).
       * Already validated by the route: reference names, non-blank strings.
       */
      additionalFields?: Record<string, string>;
    }
  ): Promise<DevOpsWorkItem> {
    const patchDocument: Array<{ op: string; path: string; value: string | number | null }> = [];

    for (const [field, value] of Object.entries(updates.additionalFields ?? {})) {
      patchDocument.push({ op: 'add', path: `/fields/${field}`, value });
    }

    // Approval, from the details panel. The day is stored as midnight UTC,
    // which is how the state-change dialog's date input has always saved it,
    // and how the panel reads it back.
    if (updates.approvedBy !== undefined) {
      patchDocument.push(
        updates.approvedBy === null
          ? { op: 'remove', path: '/fields/Custom.ApprovedBy', value: null }
          : { op: 'add', path: '/fields/Custom.ApprovedBy', value: updates.approvedBy }
      );
    }
    if (updates.approvedDate !== undefined) {
      patchDocument.push(
        updates.approvedDate === null
          ? { op: 'remove', path: '/fields/Custom.ApprovedDate', value: null }
          : {
              op: 'add',
              path: '/fields/Custom.ApprovedDate',
              value: `${updates.approvedDate}T00:00:00Z`,
            }
      );
    }

    // Time spent and remaining (#7728). 'add' sets the field whether or not it
    // already has a value.
    if (updates.completedWork !== undefined) {
      patchDocument.push({
        op: 'add',
        path: '/fields/Microsoft.VSTS.Scheduling.CompletedWork',
        value: updates.completedWork,
      });
    }
    if (updates.remainingWork !== undefined) {
      patchDocument.push({
        op: 'add',
        path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork',
        value: updates.remainingWork,
      });
    }

    if (updates.tags !== undefined) {
      patchDocument.push({
        op: 'replace',
        path: '/fields/System.Tags',
        value: updates.tags.join('; '),
      });
    }

    if (updates.title !== undefined) {
      patchDocument.push({
        op: 'add',
        path: '/fields/System.Title',
        value: updates.title,
      });
    }

    if (updates.description !== undefined) {
      patchDocument.push({
        op: 'add',
        path: '/fields/System.Description',
        value: updates.description,
      });
    }

    if (updates.assignee !== undefined) {
      if (updates.assignee === null) {
        // Remove assignee
        patchDocument.push({ op: 'remove', path: '/fields/System.AssignedTo', value: null });
      } else {
        patchDocument.push({
          op: 'add',
          path: '/fields/System.AssignedTo',
          value: updates.assignee,
        });
      }
    }

    if (updates.priority !== undefined) {
      patchDocument.push({
        op: 'add',
        path: '/fields/Microsoft.VSTS.Common.Priority',
        value: updates.priority,
      });
    }

    if (updates.resolution !== undefined) {
      const templateConfig = getTemplateConfig();
      let resFieldRef = getResolutionFieldRef(updates.workItemType || '', templateConfig);

      // If using a custom field ref, verify it exists on this work item type
      // Falls back to standard Resolution field if the custom field isn't set up
      const standardField = 'Microsoft.VSTS.Common.Resolution';
      if (resFieldRef !== standardField && updates.workItemType) {
        try {
          await this.getWorkItemTypeField(projectName, updates.workItemType, resFieldRef);
        } catch {
          console.warn(
            `Resolution field ${resFieldRef} not found on ${updates.workItemType}, falling back to ${standardField}`
          );
          resFieldRef = standardField;
        }
      }

      patchDocument.push({
        op: 'add',
        path: `/fields/${resFieldRef}`,
        value: updates.resolution,
      });
    }

    if (updates.mitigation !== undefined && updates.workItemType) {
      const templateConfig = getTemplateConfig();
      let mitFieldRef = getMitigationFieldRef(updates.workItemType, templateConfig);

      // Always probe the field to ensure it exists on this work item type
      try {
        await this.getWorkItemTypeField(projectName, updates.workItemType, mitFieldRef);
      } catch {
        // Try the standard CMMI field as fallback
        const standardMitField = 'Microsoft.VSTS.CMMI.Mitigation';
        if (mitFieldRef !== standardMitField) {
          console.warn(
            `Mitigation field ${mitFieldRef} not found on ${updates.workItemType}, trying ${standardMitField}`
          );
          try {
            await this.getWorkItemTypeField(projectName, updates.workItemType, standardMitField);
            mitFieldRef = standardMitField;
          } catch {
            console.warn(`Mitigation field not available on ${updates.workItemType}`);
            mitFieldRef = '';
          }
        } else {
          console.warn(`Mitigation field not available on ${updates.workItemType}`);
          mitFieldRef = '';
        }
      }

      if (mitFieldRef) {
        patchDocument.push({
          op: 'add',
          path: `/fields/${mitFieldRef}`,
          value: updates.mitigation,
        });
      }
    }

    if (patchDocument.length === 0) {
      // A 400 the user can read, not a bare Error the route turned into a 500
      // "Failed to update" (#531). The likeliest way here is a mitigation for
      // a type with no Mitigation field: the probe above dropped it, leaving
      // nothing to send.
      throw new DevOpsApiError(
        400,
        updates.mitigation !== undefined
          ? `${updates.workItemType || 'This work item type'} has no Mitigation field, so the mitigation could not be saved.`
          : 'There was nothing to update.'
      );
    }

    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}?api-version=7.0`,
      {
        method: 'PATCH',
        headers: {
          ...this.headers,
          'Content-Type': 'application/json-patch+json',
        },
        body: JSON.stringify(patchDocument),
      }
    );

    if (!response.ok) {
      // Keep the raw body in the server log only, and give the route a status
      // and a sentence (#531). This used to throw the whole DevOps JSON body
      // inside the message, and the route answered 500 whatever the cause, so
      // a rule violation and an expired token looked the same to the user.
      const errorText = await response.text().catch(() => '');
      const excerpt = errorText.slice(0, 2000);
      console.error('[devops.updateTicketFields] update refused', {
        projectName,
        workItemId,
        fields: patchDocument.map((op) => op.path),
        status: response.status,
        body: excerpt + (errorText.length > excerpt.length ? '… [truncated]' : ''),
      });
      // Which fields a rule refused as empty, so the edit form can ask for
      // them: a Bug with no Severity refuses every save, whatever it is (#781).
      let missingFields: string[] = [];
      try {
        missingFields = missingFieldsFromRuleError(JSON.parse(errorText));
      } catch {
        // Not JSON; there is nothing to ask for.
      }
      throw new DevOpsApiError(
        response.status,
        describeUpdateFailure(response.status, devOpsErrorDetail(errorText)),
        missingFields
      );
    }

    return response.json();
  }

  // Upload an attachment to Azure DevOps
  async uploadAttachment(
    projectName: string,
    fileName: string,
    fileContent: ArrayBuffer,
    contentType: string
  ): Promise<{ id: string; url: string }> {
    const encodedFileName = encodeURIComponent(fileName);
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/attachments?fileName=${encodedFileName}&api-version=7.0`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': 'application/octet-stream',
        },
        body: fileContent,
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to upload attachment: ${response.statusText} - ${errorText}`);
    }

    const data = await response.json();
    return { id: data.id, url: data.url };
  }

  // Link an uploaded attachment to a work item
  async linkAttachmentToWorkItem(
    projectName: string,
    workItemId: number,
    attachmentUrl: string,
    fileName: string,
    comment?: string
  ): Promise<void> {
    const patchDocument = [
      {
        op: 'add',
        path: '/relations/-',
        value: {
          rel: 'AttachedFile',
          url: attachmentUrl,
          attributes: {
            comment: comment || fileName,
          },
        },
      },
    ];

    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}?api-version=7.0`,
      {
        method: 'PATCH',
        headers: {
          ...this.headers,
          'Content-Type': 'application/json-patch+json',
        },
        body: JSON.stringify(patchDocument),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to link attachment: ${response.statusText} - ${errorText}`);
    }
  }

  // Upload and link an attachment to a work item in one operation
  async addAttachmentToWorkItem(
    projectName: string,
    workItemId: number,
    fileName: string,
    fileContent: ArrayBuffer,
    contentType: string,
    comment?: string
  ): Promise<{ id: string; url: string }> {
    // Step 1: Upload the attachment
    const uploadResult = await this.uploadAttachment(
      projectName,
      fileName,
      fileContent,
      contentType
    );

    // Step 2: Link it to the work item
    await this.linkAttachmentToWorkItem(
      projectName,
      workItemId,
      uploadResult.url,
      fileName,
      comment
    );

    return uploadResult;
  }

  // Get attachments for a work item
  async getWorkItemAttachments(projectName: string, workItemId: number): Promise<Attachment[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${workItemId}?$expand=relations&api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch work item relations: ${response.statusText}`);
    }

    const workItem = await response.json();
    // Only a Zendesk-imported item needs its comments to date its files. A
    // read that fails, times out or stops at a page could miss a second time
    // a file was linked, so then (null) the files keep their DevOps dates.
    const commentHtmls = hasZendeskFiles(workItem)
      ? await this.readWorkItemComments(
          projectName,
          workItemId,
          AbortSignal.timeout(ORG_LOOKUP_TIMEOUT_MS)
        ).then(
          ({ comments, complete }) => (complete ? comments.map((c) => c.content) : null),
          () => null
        )
      : [];
    return attachmentsFromRelations(workItem, commentHtmls);
  }

  /**
   * Find which project a work item belongs to.
   *
   * One organisation-level request answers this. Trying each project in turn
   * cost a round trip per project, and the ticket page did it on every load,
   * which is most of why tickets took so long to open (#7387). The per-project
   * search remains as a fallback, run in parallel, for when the organisation
   * endpoint itself fails.
   */
  async findProjectForWorkItem(
    workItemId: number
  ): Promise<{ project: DevOpsProject; workItem: DevOpsWorkItem } | null> {
    const projects = await this.getProjects();

    try {
      const workItem = await this.getWorkItemByIdOrgLevel(workItemId);
      if (!workItem) return null;
      const projectName = String(workItem.fields?.['System.TeamProject'] ?? '');
      const project =
        projects.find((p) => p.name.toLowerCase() === projectName.toLowerCase()) ??
        ({ id: projectName, name: projectName } as DevOpsProject);
      return { project, workItem };
    } catch (error) {
      console.warn(`Org-level lookup of #${workItemId} failed, searching projects:`, error);
    }

    const found = await Promise.all(
      projects.map(async (project) => {
        try {
          const workItem = await this.getWorkItem(project.name, workItemId);
          return workItem ? { project, workItem } : null;
        } catch {
          return null;
        }
      })
    );
    return found.find((entry) => entry !== null) ?? null;
  }

  /**
   * Tickets from every accessible project, fetched in parallel, with the names
   * of any projects whose fetch failed.
   *
   * The failures are returned rather than only logged. A project that rejects
   * contributes no tickets, so without this the list is quietly short and reads
   * as "nothing open" instead of "some could not be loaded" (#509).
   *
   * Set `ticketsOnly` false for all work items, not only those tagged "ticket".
   */
  async getAllTickets(
    ticketsOnly: boolean = true,
    allowedTypes?: string[]
  ): Promise<{ tickets: Ticket[]; failedProjects: string[] }> {
    const projects = await this.getProjects();
    const slaMap = await this.projectSLAMap(projects);

    const results = await Promise.allSettled(
      projects.map(async (project) => {
        const workItems = await this.getTickets(project.name, {
          ticketsOnly,
          allowedTypes,
        });
        const slaLevel = slaMap[project.name] || DEFAULT_SLA_LEVEL;
        const organization: Organization = {
          id: project.id,
          name: project.name,
          devOpsProject: project.name,
          devOpsOrg: this.organization,
          tags: [slaLevel.toLowerCase()],
          slaLevel,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        return workItems.map((wi) => {
          const ticket = workItemToTicket(wi, organization);

          // Populate SLA-relevant timestamps from work item fields
          const fields = wi.fields || {};

          // Populate resolvedAt from known resolved date fields
          if (!ticket.resolvedAt) {
            const resolvedFieldNames = [
              'Microsoft.VSTS.Common.ResolvedDate',
              'Custom.ResolvedDate',
              'System.ResolvedDate',
            ];
            for (const fieldName of resolvedFieldNames) {
              const value = fields[fieldName as keyof typeof fields];
              if (value) {
                const resolvedDate = new Date(value as string);
                if (!isNaN(resolvedDate.getTime())) {
                  ticket.resolvedAt = resolvedDate;
                  break;
                }
              }
            }
          }

          // Populate firstResponseAt from known first-response date fields
          if (!ticket.firstResponseAt) {
            const firstResponseFieldNames = [
              'Custom.FirstResponseDate',
              'Microsoft.VSTS.Common.FirstResponseDate',
            ];
            for (const fieldName of firstResponseFieldNames) {
              const value = fields[fieldName as keyof typeof fields];
              if (value) {
                const firstResponseDate = new Date(value as string);
                if (!isNaN(firstResponseDate.getTime())) {
                  ticket.firstResponseAt = firstResponseDate;
                  break;
                }
              }
            }
          }

          // Calculate SLA info for the ticket using the populated timestamps
          ticket.slaInfo = calculateTicketSLA(ticket, slaLevel);
          return ticket;
        });
      })
    );

    const allTickets: Ticket[] = [];
    const failedProjects: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'fulfilled') {
        allTickets.push(...result.value);
      } else {
        // Named rather than only logged: a project that fails contributes no
        // tickets, and a shorter list reads as "nothing open" rather than
        // "some could not be loaded" (#509). That silence hid #501.
        failedProjects.push(projects[i].name);
        console.error(`Failed to fetch tickets from ${projects[i].name}:`, result.reason);
      }
    }

    return {
      tickets: allTickets.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
      failedProjects,
    };
  }

  // Get all users from the organization (from User Entitlements API)
  async getOrganizationUsers(): Promise<User[]> {
    const users: User[] = [];
    let continuationToken: string | null = null;

    do {
      const url = new URL(
        `https://vsaex.dev.azure.com/${this.organization}/_apis/userentitlements`
      );
      url.searchParams.set('api-version', '7.0');
      if (continuationToken) {
        url.searchParams.set('continuationToken', continuationToken);
      }

      const response = await fetch(url.toString(), { headers: this.headers });

      if (!response.ok) {
        console.error('Failed to fetch organization users:', response.status, response.statusText);
        break;
      }

      const data = await response.json();

      for (const item of data.members || []) {
        const user = item.user;
        if (user) {
          users.push({
            id: user.originId || user.descriptor,
            displayName: user.displayName,
            email: user.mailAddress || user.principalName,
            avatarUrl: user.imageUrl,
            accessLevel: item.accessLevel?.accountLicenseType,
            licenseType: item.accessLevel?.licensingSource,
          });
        }
      }

      // Check for continuation token in response headers
      continuationToken = response.headers.get('x-ms-continuationtoken');
    } while (continuationToken);

    return users;
  }

  /**
   * Get team members from a project. By default a failed request leaves its
   * teams out, which suits callers merging people from many projects. With
   * `strict`, any failed request throws, so a page showing one project's team
   * reports an error instead of an empty or partial list (#282).
   */
  async getTeamMembers(
    projectName: string,
    { strict = false }: { strict?: boolean } = {}
  ): Promise<User[]> {
    const response = await fetch(
      `${this.baseUrl}/_apis/projects/${encodeURIComponent(projectName)}/teams?api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      if (strict) throw new Error(`Failed to fetch teams: ${response.status}`);
      return [];
    }

    const teamsData = await response.json();
    const allMembers: User[] = [];

    for (const team of teamsData.value || []) {
      const membersResponse = await fetch(
        `${this.baseUrl}/_apis/projects/${encodeURIComponent(projectName)}/teams/${team.id}/members?api-version=7.0`,
        { headers: this.headers }
      );

      if (!membersResponse.ok && strict) {
        throw new Error(`Failed to fetch members of team ${team.id}: ${membersResponse.status}`);
      }
      if (membersResponse.ok) {
        const membersData = await membersResponse.json();
        for (const member of membersData.value || []) {
          if (member.identity && !allMembers.find((m) => m.id === member.identity.id)) {
            allMembers.push({
              id: member.identity.id,
              displayName: member.identity.displayName,
              email: member.identity.uniqueName,
              avatarUrl: member.identity.imageUrl,
            });
          }
        }
      }
    }

    return allMembers;
  }

  // Get current user's profile from Azure DevOps
  async getUserProfile(): Promise<{
    id: string;
    displayName: string;
    emailAddress: string;
    coreAttributes?: {
      TimeZone?: { value: string };
      Language?: { value: string };
      Country?: { value: string };
      DatePattern?: { value: string };
      TimePattern?: { value: string };
    };
  }> {
    // Use VSSPS API for profile data with core attributes
    const response = await fetch(
      'https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.0&details=true&coreAttributes=Country,TimeZone,Language,DatePattern,TimePattern',
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch user profile: ${response.statusText}`);
    }

    return response.json();
  }

  // Get user's full settings including locale preferences
  async getUserSettings(): Promise<{
    timezone: string;
    locale: string;
    country: string;
    datePattern: string;
    timePattern: string;
  }> {
    try {
      // Try to get user preferences from organization settings API
      const prefsResponse = await fetch(
        `${this.baseUrl}/_apis/settings/entries/me/UserPreferences?api-version=7.0`,
        { headers: this.headers }
      );

      if (prefsResponse.ok) {
        const prefs = await prefsResponse.json();
        // Parse the settings from the response
        const getValue = (key: string) => prefs.value?.[key]?.value || prefs[key] || '';

        return {
          timezone: getValue('TimeZone') || getValue('timezone') || '',
          locale: getValue('Language') || getValue('locale') || '',
          country: getValue('Country') || getValue('country') || '',
          datePattern: getValue('DatePattern') || getValue('datePattern') || '',
          timePattern: getValue('TimePattern') || getValue('timePattern') || '',
        };
      }

      // Fallback to profile coreAttributes
      const profile = await this.getUserProfile();
      return {
        timezone: profile.coreAttributes?.TimeZone?.value || '',
        locale: profile.coreAttributes?.Language?.value || '',
        country: profile.coreAttributes?.Country?.value || '',
        datePattern: profile.coreAttributes?.DatePattern?.value || '',
        timePattern: profile.coreAttributes?.TimePattern?.value || '',
      };
    } catch {
      return {
        timezone: '',
        locale: '',
        country: '',
        datePattern: '',
        timePattern: '',
      };
    }
  }

  // Get user entitlements (license info) from Azure DevOps
  async getUserEntitlements(): Promise<Map<string, string>> {
    const licenseMap = new Map<string, string>();

    try {
      // Use VSAEX API for user entitlements
      const response = await fetch(
        `https://vsaex.dev.azure.com/${this.organization}/_apis/userentitlements?api-version=7.0&top=500`,
        { headers: this.headers }
      );

      if (!response.ok) {
        console.error('Failed to fetch user entitlements:', response.statusText);
        return licenseMap;
      }

      const data = await response.json();
      for (const member of data.members || []) {
        const email = member.user?.principalName?.toLowerCase();
        const license =
          member.accessLevel?.licenseDisplayName || member.accessLevel?.accountLicenseType;
        if (email && license) {
          licenseMap.set(email, license);
        }
      }
    } catch (error) {
      console.error('Error fetching user entitlements:', error);
    }

    return licenseMap;
  }

  // Get all users with their entitlement/license info
  async getAllUsersWithEntitlements(): Promise<
    Array<{
      id: string;
      displayName: string;
      email: string;
      license: string;
      avatarUrl?: string;
    }>
  > {
    const users: Array<{
      id: string;
      displayName: string;
      email: string;
      license: string;
      avatarUrl?: string;
    }> = [];

    try {
      const response = await fetch(
        `https://vsaex.dev.azure.com/${this.organization}/_apis/userentitlements?api-version=7.0&top=500`,
        { headers: this.headers }
      );

      if (!response.ok) {
        console.error('Failed to fetch user entitlements:', response.statusText);
        return users;
      }

      const data = await response.json();
      for (const member of data.members || []) {
        const email = member.user?.principalName;
        const rawDisplayName = member.user?.displayName || email;
        // If displayName is a full email address, derive a readable name from it
        const displayName =
          rawDisplayName && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawDisplayName)
            ? rawDisplayName
                .split('@')[0]
                .replace(/[._-]/g, ' ')
                .toLowerCase()
                .replace(/\b\w/g, (c: string) => c.toUpperCase())
            : rawDisplayName;
        const id = member.id || member.user?.id || email;
        const license =
          member.accessLevel?.licenseDisplayName || member.accessLevel?.accountLicenseType;
        const avatarUrl = member.user?.imageUrl;

        if (email && license) {
          users.push({
            id,
            displayName,
            email,
            license,
            avatarUrl,
          });
        }
      }
    } catch (error) {
      console.error('Error fetching user entitlements:', error);
    }

    return users;
  }

  // Get work items in a project that can be selected as a parent
  // (Epic, Feature, User Story / Product Backlog Item / Requirement).
  // Includes each item's parent ID so the UI can cascade-filter.
  async getPotentialParents(projectName: string): Promise<
    Array<{
      id: number;
      title: string;
      workItemType: string;
      state: string;
      areaPath: string;
      parentId?: number;
    }>
  > {
    // Include backlog parent types from all common process templates:
    // Agile (User Story), Scrum (Product Backlog Item), CMMI (Requirement),
    // plus Epic and Feature which exist in all.
    const wiql = {
      query: `
        SELECT [System.Id], [System.Title], [System.WorkItemType],
               [System.State], [System.AreaPath]
        FROM WorkItems
        WHERE [System.TeamProject] = '${escapeWiql(projectName)}'
          AND [System.WorkItemType] IN ('Epic', 'Feature', 'User Story', 'Product Backlog Item', 'Requirement')
          AND [System.State] NOT IN ('Closed', 'Removed', 'Done', 'Completed', 'Cut')
        ORDER BY [System.WorkItemType], [System.ChangedDate] DESC
      `,
    };

    const queryResponse = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/wiql?api-version=7.0`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(wiql),
      }
    );

    if (!queryResponse.ok) {
      throw new Error(`Failed to query parent candidates: ${queryResponse.statusText}`);
    }

    const queryData = await queryResponse.json();
    const workItemIds: number[] = (queryData.workItems || []).map((wi: { id: number }) => wi.id);
    if (workItemIds.length === 0) return [];

    // Batch in chunks of 200 to stay under the DevOps URL/ID limit
    const chunks: number[][] = [];
    for (let i = 0; i < workItemIds.length; i += 200) {
      chunks.push(workItemIds.slice(i, i + 200));
    }

    // Need relations to derive each item's parent for cascade filtering;
    // $expand=relations is incompatible with the fields parameter, so we expand all.
    // Fail loudly if any chunk request fails — a partial list would let users
    // pick the wrong parent (or hide a valid one) without realising it.
    const all: Array<DevOpsWorkItem & { relations?: Array<{ rel: string; url: string }> }> = [];
    for (const chunk of chunks) {
      const detailsResponse = await fetch(
        `${this.baseUrl}/_apis/wit/workitems?ids=${chunk.join(',')}&$expand=relations&api-version=7.0`,
        { headers: this.headers }
      );
      if (!detailsResponse.ok) {
        throw new Error(`Failed to fetch parent candidate details: ${detailsResponse.statusText}`);
      }
      const detailsData = await detailsResponse.json();
      all.push(...(detailsData.value || []));
    }

    return all.map((wi) => {
      let parentId: number | undefined;
      for (const relation of wi.relations || []) {
        if (relation.rel === 'System.LinkTypes.Hierarchy-Reverse' && relation.url) {
          const idMatch = relation.url.match(/workItems\/(\d+)/);
          if (idMatch) {
            parentId = parseInt(idMatch[1], 10);
            break;
          }
        }
      }
      return {
        id: wi.id,
        title: wi.fields['System.Title'],
        workItemType: wi.fields['System.WorkItemType'],
        state: wi.fields['System.State'],
        areaPath: wi.fields['System.AreaPath'],
        parentId,
      };
    });
  }

  // Get all Epics from a project
  async getEpics(projectName: string): Promise<Epic[]> {
    const wiql = {
      query: `
        SELECT [System.Id], [System.Title], [System.State], [System.CreatedDate],
               [System.ChangedDate], [System.Description], [System.Tags],
               [System.AreaPath], [System.TeamProject],
               [Microsoft.VSTS.Scheduling.CompletedWork],
               [Microsoft.VSTS.Scheduling.RemainingWork],
               [Microsoft.VSTS.Scheduling.OriginalEstimate]
        FROM WorkItems
        WHERE [System.TeamProject] = '${escapeWiql(projectName)}'
          AND [System.WorkItemType] = 'Epic'
        ORDER BY [System.ChangedDate] DESC
      `,
    };

    const queryResponse = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/wiql?api-version=7.0`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(wiql),
      }
    );

    if (!queryResponse.ok) {
      throw new Error(`Failed to query epics: ${queryResponse.statusText}`);
    }

    const queryData = await queryResponse.json();
    const workItemIds = queryData.workItems?.map((wi: { id: number }) => wi.id) || [];

    if (workItemIds.length === 0) {
      return [];
    }

    // Fetch work item details
    const workItemsResponse = await fetch(
      `${this.baseUrl}/_apis/wit/workitems?ids=${workItemIds.join(',')}&$expand=all&api-version=7.0`,
      { headers: this.headers }
    );

    if (!workItemsResponse.ok) {
      throw new Error(`Failed to fetch epics: ${workItemsResponse.statusText}`);
    }

    const workItemsData = await workItemsResponse.json();
    return workItemsData.value.map((wi: DevOpsWorkItem) => this.mapToEpic(wi));
  }

  /**
   * The work items one person is assigned in one project, most recently
   * changed first, with the hours they logged (Completed Work). Shown when a
   * team member is clicked on the project page (#282). Epics and Features are
   * left out: they are containers, not tasks anyone logs time against.
   *
   * The card sums hours over these, so all matching items are read (details
   * in batches of 200, the batch endpoint's limit), up to `limit`. Past that
   * only the most recent `limit` come back and `truncated` is set, so the card
   * can say its total is partial.
   */
  async getProjectWorkItemsAssignedTo(
    projectName: string,
    assignee: string,
    limit = 2000
  ): Promise<{ workItems: WorkItem[]; truncated: boolean }> {
    const wiql = {
      query: `
        SELECT [System.Id]
        FROM WorkItems
        WHERE [System.TeamProject] = '${escapeWiql(projectName)}'
          AND [System.AssignedTo] = '${escapeWiql(assignee)}'
          AND [System.WorkItemType] NOT IN ('Epic', 'Feature')
        ORDER BY [System.ChangedDate] DESC
      `,
    };

    const queryResponse = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/wiql?$top=${limit + 1}&api-version=7.0`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(wiql),
      }
    );

    if (!queryResponse.ok) {
      throw new Error(`Failed to query work items: ${queryResponse.statusText}`);
    }

    const queryData = await queryResponse.json();
    // One id past the limit tells us there are more than we read.
    const allIds: number[] = queryData.workItems?.map((wi: { id: number }) => wi.id) || [];
    const truncated = allIds.length > limit;
    const workItemIds = allIds.slice(0, limit);

    if (workItemIds.length === 0) {
      return { workItems: [], truncated: false };
    }

    const batches: number[][] = [];
    for (let i = 0; i < workItemIds.length; i += 200) {
      batches.push(workItemIds.slice(i, i + 200));
    }
    const batchResults = await Promise.all(
      batches.map(async (ids) => {
        const workItemsResponse = await fetch(
          `${this.baseUrl}/_apis/wit/workitems?ids=${ids.join(',')}&errorPolicy=omit&api-version=7.0`,
          { headers: this.headers }
        );
        if (!workItemsResponse.ok) {
          throw new Error(`Failed to fetch work items: ${workItemsResponse.statusText}`);
        }
        const workItemsData = await workItemsResponse.json();
        return (workItemsData.value || []) as (DevOpsWorkItem | null)[];
      })
    );

    // The batch endpoint does not keep the query's order; restore it.
    const byId = new Map<number, DevOpsWorkItem>(
      // errorPolicy=omit returns null for an item deleted or unreadable since the query
      batchResults
        .flat()
        .filter((wi): wi is DevOpsWorkItem => wi !== null)
        .map((wi) => [wi.id, wi])
    );
    const workItems = workItemIds
      .map((id) => byId.get(id))
      .filter((wi): wi is DevOpsWorkItem => Boolean(wi))
      .map((wi) => this.mapToWorkItem(wi));
    return { workItems, truncated };
  }

  // Get Features under an Epic
  async getFeaturesByEpic(projectName: string, epicId: number): Promise<Feature[]> {
    // Use work item links to get children
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${epicId}?$expand=relations&api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch epic relations: ${response.statusText}`);
    }

    const epicData = await response.json();
    const childIds: number[] = [];

    // Find child links (Features)
    for (const relation of epicData.relations || []) {
      if (relation.rel === 'System.LinkTypes.Hierarchy-Forward' && relation.url) {
        const idMatch = relation.url.match(/workItems\/(\d+)/);
        if (idMatch) {
          childIds.push(parseInt(idMatch[1], 10));
        }
      }
    }

    if (childIds.length === 0) {
      return [];
    }

    // Fetch Feature details
    const featuresResponse = await fetch(
      `${this.baseUrl}/_apis/wit/workitems?ids=${childIds.join(',')}&$expand=all&api-version=7.0`,
      { headers: this.headers }
    );

    if (!featuresResponse.ok) {
      throw new Error(`Failed to fetch features: ${featuresResponse.statusText}`);
    }

    const featuresData = await featuresResponse.json();
    return featuresData.value
      .filter((wi: DevOpsWorkItem) => wi.fields['System.WorkItemType'] === 'Feature')
      .map((wi: DevOpsWorkItem) => this.mapToFeature(wi, epicId))
      .sort((a: Feature, b: Feature) => a.id - b.id);
  }

  // Get Tasks under a Feature (handles both direct Tasks and Tasks under User Stories)
  async getWorkItemsByFeature(projectName: string, featureId: number): Promise<WorkItem[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${featureId}?$expand=relations&api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch feature relations: ${response.statusText}`);
    }

    const featureData = await response.json();
    const childIds: number[] = [];

    // Find child links (Work Items: User Story, Task, Bug, etc.)
    for (const relation of featureData.relations || []) {
      if (relation.rel === 'System.LinkTypes.Hierarchy-Forward' && relation.url) {
        const idMatch = relation.url.match(/workItems\/(\d+)/);
        if (idMatch) {
          childIds.push(parseInt(idMatch[1], 10));
        }
      }
    }

    if (childIds.length === 0) {
      return [];
    }

    // Fetch direct children with relations (could be User Stories or Tasks)
    const workItemsResponse = await fetch(
      `${this.baseUrl}/_apis/wit/workitems?ids=${childIds.join(',')}&$expand=relations&api-version=7.0`,
      { headers: this.headers }
    );

    if (!workItemsResponse.ok) {
      throw new Error(`Failed to fetch work items: ${workItemsResponse.statusText}`);
    }

    const workItemsData = await workItemsResponse.json();
    const allWorkItems: WorkItem[] = [];
    const grandchildIds: number[] = [];
    const grandchildParentMap = new Map<number, number>(); // grandchild ID → parent (User Story) ID

    // Process direct children - collect all work items and find grandchildren
    for (const wi of workItemsData.value as DevOpsWorkItem[]) {
      // Add all work items (Task, Bug, Issue, User Story, etc.)
      allWorkItems.push(this.mapToWorkItem(wi, featureId));

      // Also check for children (e.g., Tasks under User Stories)
      const wiWithRelations = wi as DevOpsWorkItem & {
        relations?: Array<{ rel: string; url: string }>;
      };
      for (const relation of wiWithRelations.relations || []) {
        if (relation.rel === 'System.LinkTypes.Hierarchy-Forward' && relation.url) {
          const idMatch = relation.url.match(/workItems\/(\d+)/);
          if (idMatch) {
            const grandchildId = parseInt(idMatch[1], 10);
            grandchildIds.push(grandchildId);
            grandchildParentMap.set(grandchildId, wi.id);
          }
        }
      }
    }

    // Fetch grandchildren (all work items under User Stories, etc.)
    if (grandchildIds.length > 0) {
      const grandchildResponse = await fetch(
        `${this.baseUrl}/_apis/wit/workitems?ids=${grandchildIds.join(',')}&$expand=all&api-version=7.0`,
        { headers: this.headers }
      );

      if (grandchildResponse.ok) {
        const grandchildData = await grandchildResponse.json();
        for (const wi of grandchildData.value as DevOpsWorkItem[]) {
          // Set parentId to the User Story (or other intermediate parent), not the feature
          const parentId = grandchildParentMap.get(wi.id) ?? featureId;
          allWorkItems.push(this.mapToWorkItem(wi, parentId));
        }
      }
    }

    // Sort by ID for consistent ordering
    return allWorkItems.sort((a, b) => a.id - b.id);
  }

  // Get full Epic hierarchy with Features and Work Items for treemap
  async getEpicHierarchy(projectName: string, epicId: number): Promise<Epic> {
    // Get epic details
    const epicResponse = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/wit/workitems/${epicId}?$expand=all&api-version=7.0`,
      { headers: this.headers }
    );

    if (!epicResponse.ok) {
      throw new Error(`Failed to fetch epic: ${epicResponse.statusText}`);
    }

    const epicData = await epicResponse.json();
    const epic = this.mapToEpic(epicData);

    // Get features
    const features = await this.getFeaturesByEpic(projectName, epicId);

    // Get work items for each feature
    for (const feature of features) {
      feature.workItems = await this.getWorkItemsByFeature(projectName, feature.id);
      // Calculate totals
      feature.completedWork = feature.workItems.reduce((sum, wi) => sum + wi.completedWork, 0);
      feature.remainingWork = feature.workItems.reduce((sum, wi) => sum + wi.remainingWork, 0);
      feature.totalWork = feature.completedWork + feature.remainingWork;
    }

    // Sort features by backlog order (lower = higher priority / earlier in chain)
    // Agile/CMMI use StackRank, Scrum uses BacklogPriority
    features.sort((a, b) => {
      const aOrder = a.backlogPriority ?? a.stackRank ?? Number.MAX_SAFE_INTEGER;
      const bOrder = b.backlogPriority ?? b.stackRank ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
      // Fall back to ID for stable sorting if order values are equal
      return a.id - b.id;
    });

    epic.features = features;
    // Calculate totals for epic
    epic.completedWork = features.reduce((sum, f) => sum + f.completedWork, 0);
    epic.remainingWork = features.reduce((sum, f) => sum + f.remainingWork, 0);
    epic.totalWork = epic.completedWork + epic.remainingWork;

    return epic;
  }

  // Convert Epic hierarchy to Treemap data structure
  epicToTreemap(epic: Epic): TreemapNode {
    return {
      name: epic.title,
      id: epic.id,
      value: epic.totalWork || 1, // Use 1 as minimum to ensure visibility
      state: epic.state,
      type: 'epic',
      devOpsUrl: epic.devOpsUrl,
      children: epic.features.map((feature) => ({
        name: feature.title,
        id: feature.id,
        value: feature.totalWork || 1,
        state: feature.state,
        type: 'feature' as const,
        priority: feature.priority,
        devOpsUrl: feature.devOpsUrl,
        children: feature.workItems.map((wi) => ({
          name: wi.title,
          id: wi.id,
          value: wi.completedWork || wi.originalEstimate || 1,
          state: wi.state,
          type: 'workitem' as const,
          priority: wi.priority,
          workItemType: wi.workItemType,
          devOpsUrl: wi.devOpsUrl,
        })),
      })),
    };
  }

  // Helper: Map DevOps work item to Epic
  private mapToEpic(wi: DevOpsWorkItem): Epic {
    const fields = wi.fields;
    const tags =
      fields['System.Tags']
        ?.split(';')
        .map((t: string) => t.trim())
        .filter(Boolean) || [];

    // Determine Epic type from tags or area path
    let epicType: EpicType = 'Agile';
    if (
      tags.includes('CISP') ||
      tags.includes('cisp') ||
      fields['System.AreaPath']?.toLowerCase().includes('cisp')
    ) {
      epicType = 'CISP';
    }

    return {
      id: wi.id,
      title: fields['System.Title'],
      description: fields['System.Description'] || '',
      state: fields['System.State'],
      epicType,
      areaPath: fields['System.AreaPath'],
      project: fields['System.TeamProject'],
      createdAt: new Date(fields['System.CreatedDate']),
      updatedAt: new Date(fields['System.ChangedDate']),
      completedWork: (fields['Microsoft.VSTS.Scheduling.CompletedWork'] as number) || 0,
      remainingWork: (fields['Microsoft.VSTS.Scheduling.RemainingWork'] as number) || 0,
      totalWork: 0, // Will be calculated from features
      features: [],
      devOpsUrl:
        wi._links?.html?.href ||
        workItemWebUrl(this.organization, fields['System.TeamProject'], wi.id),
      tags,
    };
  }

  // Helper: Map DevOps work item to Feature
  private mapToFeature(wi: DevOpsWorkItem, parentId?: number): Feature {
    const fields = wi.fields;
    return {
      id: wi.id,
      title: fields['System.Title'],
      description: fields['System.Description'] || '',
      state: fields['System.State'],
      parentId,
      areaPath: fields['System.AreaPath'],
      project: fields['System.TeamProject'],
      createdAt: new Date(fields['System.CreatedDate']),
      updatedAt: new Date(fields['System.ChangedDate']),
      completedWork: (fields['Microsoft.VSTS.Scheduling.CompletedWork'] as number) || 0,
      remainingWork: (fields['Microsoft.VSTS.Scheduling.RemainingWork'] as number) || 0,
      originalEstimate: (fields['Microsoft.VSTS.Scheduling.OriginalEstimate'] as number) || 0,
      // Sum all effort fields (stored in days in Azure DevOps) and convert to hours (8h/day)
      effort: sumEffortFields(fields),
      totalWork: 0,
      workItems: [],
      devOpsUrl:
        wi._links?.html?.href ||
        workItemWebUrl(this.organization, fields['System.TeamProject'], wi.id),
      tags:
        fields['System.Tags']
          ?.split(';')
          .map((t: string) => t.trim())
          .filter(Boolean) || [],
      priority: mapPriority(fields['Microsoft.VSTS.Common.Priority']),
      stackRank: fields['Microsoft.VSTS.Common.StackRank'] as number | undefined,
      backlogPriority: fields['Microsoft.VSTS.Common.BacklogPriority'] as number | undefined,
    };
  }

  // Helper: Map DevOps work item to WorkItem
  private mapToWorkItem(wi: DevOpsWorkItem, parentId?: number): WorkItem {
    const fields = wi.fields;
    return {
      id: wi.id,
      title: fields['System.Title'],
      description: fields['System.Description'] || '',
      state: fields['System.State'],
      workItemType: fields['System.WorkItemType'],
      parentId,
      areaPath: fields['System.AreaPath'],
      project: fields['System.TeamProject'],
      createdAt: new Date(fields['System.CreatedDate']),
      updatedAt: new Date(fields['System.ChangedDate']),
      completedWork: (fields['Microsoft.VSTS.Scheduling.CompletedWork'] as number) || 0,
      remainingWork: (fields['Microsoft.VSTS.Scheduling.RemainingWork'] as number) || 0,
      originalEstimate: (fields['Microsoft.VSTS.Scheduling.OriginalEstimate'] as number) || 0,
      assignee: identityToUser(fields['System.AssignedTo']),
      devOpsUrl:
        wi._links?.html?.href ||
        workItemWebUrl(this.organization, fields['System.TeamProject'], wi.id),
      tags:
        fields['System.Tags']
          ?.split(';')
          .map((t: string) => t.trim())
          .filter(Boolean) || [],
      priority: mapPriority(fields['Microsoft.VSTS.Common.Priority']),
      resolution: readResolutionField(fields),
      mitigation: readMitigationField(fields),
      resolvedReason: (fields['Microsoft.VSTS.Common.ResolvedReason'] as string) || undefined,
    };
  }

  // Fetch current iteration path for each project (cached per-org)
  async getCurrentIterations(): Promise<Map<string, string>> {
    const cached = currentIterationsCache.get(this.organization);
    if (cached) {
      if (Date.now() - cached.timestamp < CURRENT_ITERATIONS_TTL_MS) {
        return cached.data;
      }
      // Expired — evict so the map doesn't accumulate stale per-org entries forever.
      currentIterationsCache.delete(this.organization);
    }
    const inFlight = currentIterationsInFlight.get(this.organization);
    if (inFlight) return inFlight;

    const promise = this.fetchCurrentIterations();
    currentIterationsInFlight.set(this.organization, promise);
    try {
      const data = await promise;
      currentIterationsCache.set(this.organization, { data, timestamp: Date.now() });
      return data;
    } finally {
      currentIterationsInFlight.delete(this.organization);
    }
  }

  private async fetchCurrentIterations(): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    try {
      const projects = await this.getProjects();
      if (!projects || projects.length === 0) return result;

      // Each project costs two requests (its team, then its current iteration).
      // Now that every page of projects is read (#845), look them up a batch at
      // a time so a large organisation does not fire them all at once.
      const lookup = async (project: (typeof projects)[number]) => {
        try {
          // Resolve the default team for this project
          let teamName = project.name;
          try {
            const teamsResponse = await fetch(
              `${this.baseUrl}/_apis/projects/${encodeURIComponent(project.name)}/teams?api-version=7.0`,
              { headers: this.headers }
            );
            if (teamsResponse.ok) {
              const teamsData = await teamsResponse.json();
              const teams: { name: string }[] = teamsData.value || [];
              if (teams.length > 0) {
                teamName = teams[0].name;
              }
            }
          } catch {
            // Fall back to project name as team name
          }

          const response = await fetch(
            `${this.baseUrl}/${encodeURIComponent(project.name)}/${encodeURIComponent(teamName)}/_apis/work/teamsettings/iterations?$timeframe=current&api-version=7.0`,
            { headers: this.headers }
          );
          if (!response.ok) return null;
          const data = await response.json();
          const iterations = data.value || [];
          if (iterations.length > 0) {
            return { project: project.name, path: iterations[0].path as string };
          }
          return null;
        } catch {
          return null;
        }
      };
      const iterationResults: PromiseSettledResult<{ project: string; path: string } | null>[] = [];
      for (let i = 0; i < projects.length; i += CURRENT_ITERATIONS_CONCURRENCY) {
        iterationResults.push(
          ...(await Promise.allSettled(
            projects.slice(i, i + CURRENT_ITERATIONS_CONCURRENCY).map(lookup)
          ))
        );
      }

      for (const r of iterationResults) {
        if (r.status === 'fulfilled' && r.value) {
          result.set(r.value.project, r.value.path);
        }
      }
    } catch (error) {
      console.error('Failed to fetch current iterations:', error);
    }

    return result;
  }

  // Kanban / Standup: fetch work items across all projects for a given date.
  // Uses org-level WIQL queries (no project scope) for performance.
  async getStandupData(
    targetDate: Date,
    stateCategories: Record<string, string>,
    /**
     * project -> work item type -> state name -> category. Optional: when it
     * is absent (state discovery failed) the flat `stateCategories` map is
     * used on its own, which is what happened before #277.
     */
    categoriesByProjectType?: Record<string, Record<string, Record<string, string>>>,
    /** False when part of the org's type/state discovery failed. */
    discoveryComplete = true,
    /**
     * Whether to fetch work nobody owns.
     *
     * The board's default is `false` (#581, #530): in a busy organisation the
     * unassigned group is often the largest, and it is filtered here in WIQL
     * rather than in the browser so the ids are never fetched and their fields
     * never hydrated. Hiding them client-side would have left the slow part --
     * the query and the batched field reads -- exactly as it was.
     *
     * Defaults to `true` so the method on its own still answers "all the work",
     * and only the board asks for less.
     */
    includeUnassigned = true,
    /**
     * How far back the closed columns reach: the bounded window, or 'all' for
     * the whole history (#6713). Defaults to the bounded one, so a caller that
     * says nothing still gets the quick board.
     */
    closedWindow: ClosedWindow = 'recent'
  ): Promise<{ items: DevOpsWorkItem[] }> {
    // How far back closed work is shown. The floor is null for 'all', which is
    // the one case with no lower bound at all.
    //
    // The upper bound (< nextDay) anchors the window to targetDate, so a
    // historical ?date=... request doesn't pick up work closed after the day
    // it is showing. Both bounds are days in UTC; see closed-window.ts for why
    // that matters.
    //
    // The floor used to be seven days, to match the "recently-solved" view and
    // keep work closed today on the board (#317, #436). It is now fourteen,
    // and selectable, because fourteen days is the span 6713 asked for.
    const closedFloorStr = closedWindowStartDay(closedWindow, targetDate);
    const nextDayStr = closedWindowEndDay(targetDate);

    // Build state lists dynamically from categories.
    //
    // Removed work items are hidden from the Kanban board (#277), but WIQL can
    // only filter on the state *name*, while categories are defined per work
    // item type. Two types can therefore share a name in different categories.
    // So the query is deliberately coarse and fails *open*: a name is dropped
    // only when every type that defines it agrees it is Removed. Anything
    // ambiguous is fetched and then filtered per item below, which is the only
    // place the item's own type is known.
    const removedOnly = isRemovedForEveryType(
      stateCategories,
      categoriesByProjectType,
      discoveryComplete
    );

    // Resolved states get a query of their own with no date floor: a resolved
    // item awaits verification, so it stays until somebody closes it (#436,
    // #518).
    const {
      closedStates: doneStates,
      openStates: activeStates,
      resolvedStates,
    } = partitionStandupStates(
      stateCategories,
      removedOnly,
      categoriesByProjectType,
      discoveryComplete
    );

    // Any list can be empty, for example when no state name is Completed
    // for every type. Each query runs only when it has states to match.
    if (doneStates.length === 0 && activeStates.length === 0 && resolvedStates.length === 0) {
      return { items: [] };
    }

    const escapeState = (s: string) => s.replace(/'/g, "''");
    const doneStatesList = doneStates.map((s) => `'${escapeState(s)}'`).join(', ');
    const activeStatesList = activeStates.map((s) => `'${escapeState(s)}'`).join(', ');
    const resolvedStatesList = resolvedStates.map((s) => `'${escapeState(s)}'`).join(', ');

    // Work nobody owns, left out unless asked for. An identity field compares
    // against the empty string in WIQL; there is no IS NULL for it.
    const assignedClause = includeUnassigned ? '' : "AND [System.AssignedTo] <> '' ";

    // Only the actionable types (no Epic, Feature or User Story). Shared with
    // state discovery, which must ask about exactly these and no others
    // (#4337) -- see board-work-item-types.ts for what drifting apart costs.
    const allowedTypesList = BOARD_WORK_ITEM_TYPES.map((t) => `'${t}'`).join(', ');

    // Ids only. Every one of these queries is read with
    // `data.workItems.map((wi) => wi.id)` and the fields are then fetched by
    // `fetchWorkItemBatch`, so naming any other column here changed nothing --
    // except the ways it could fail. WIQL validates the SELECT list and
    // answers `400 TF51005` for a field the organisation does not define, so
    // the list was a standing risk of losing the whole board, and it already
    // named `Microsoft.VSTS.Common.Priority`, which this project treats as a
    // field not every process has.
    const fields = 'System.Id';

    // Query 1: items in a closed state, bounded by when they last changed.
    //
    // ChangedDate, not ClosedDate, and deliberately so: this is the coarse
    // half of the pair, exactly as the Removed filter is coarse here and
    // precise per item. An item closed inside the window must also have
    // changed inside it -- closing an item changes it, so ChangedDate is never
    // earlier than ClosedDate -- which makes this bound a superset of the one
    // that is wanted, and never drops an item the window should hold. The
    // precise closed-date bound is applied per item below, where ClosedDate
    // has been fetched and can be trusted. Querying ClosedDate directly would
    // be tighter but would fail closed: a process that leaves it unset would
    // match nothing and empty the column.
    //
    // No floor at all for 'all', which is the whole point of that choice.
    const doneFloorClause = closedFloorStr
      ? `AND [System.ChangedDate] >= '${closedFloorStr}' `
      : '';
    const doneQuery = {
      query: `
        SELECT ${fields}
        FROM WorkItems
        WHERE [System.State] IN (${doneStatesList})
          AND [System.WorkItemType] IN (${allowedTypesList})
          ${doneFloorClause}
          AND [System.ChangedDate] < '${nextDayStr}'
          ${assignedClause}
        ORDER BY [System.ChangedDate] DESC, [System.TeamProject] ASC
      `,
    };

    // Query 2: Open items (including Resolved), touched in last 90 days
    const ninetyDaysAgo = new Date(targetDate);
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
    const ninetyDaysAgoStr = ninetyDaysAgo.toISOString().split('T')[0];

    const activeQuery = {
      query: `
        SELECT ${fields}
        FROM WorkItems
        WHERE [System.State] IN (${activeStatesList})
          AND [System.WorkItemType] IN (${allowedTypesList})
          AND [System.ChangedDate] >= '${ninetyDaysAgoStr}'
          ${assignedClause}
        ORDER BY [System.ChangedDate] DESC, [System.TeamProject] ASC
      `,
    };

    // Query 3: Resolved items, with no date floor. These are waiting on a
    // person, so age is a reason to show them rather than to hide them (#518).
    // Unbounded by design: the column is a work queue, and one long enough to
    // strain this query is itself the thing the board needs to make visible.
    const resolvedQuery = {
      query: `
        SELECT ${fields}
        FROM WorkItems
        WHERE [System.State] IN (${resolvedStatesList})
          AND [System.WorkItemType] IN (${allowedTypesList})
          ${assignedClause}
        ORDER BY [System.ChangedDate] DESC, [System.TeamProject] ASC
      `,
    };

    // Execute the WIQL queries in parallel at org level
    // Capped, because WIQL refuses outright above its own ceiling rather than
    // truncating: a query matching more than 20,000 work items answers
    // VS402337, which would fail the whole board with a 500 and keep failing,
    // since the window is remembered in the address. 'All' removed the date
    // floor from the closed query and so removed the thing that had kept it
    // small. $top asks for as much as WIQL will give instead.
    //
    // Which is why every query orders by ChangedDate first, with project only as
    // a tie-breaker. Sorted by project first -- as they were -- a cap would keep
    // whole alphabetically-early projects and drop later ones entirely, so a
    // project late in the alphabet could lose today's work while another kept
    // last year's. Ordered by date, what a cap drops is the oldest, which is the
    // same bargain the GitHub reads make with their page caps.
    //
    // Nothing depends on the old ordering: the route groups the items by project
    // itself and sorts those groups with localeCompare.
    const runQuery = async (query: { query: string }, label: string): Promise<number[]> => {
      const response = await fetch(
        `${this.baseUrl}/_apis/wit/wiql?api-version=7.0&$top=${WIQL_MAX_RESULTS}`,
        {
          method: 'POST',
          headers: this.headers,
          body: JSON.stringify(query),
        }
      );
      if (!response.ok) {
        throw new Error(`Standup ${label} query failed: ${response.statusText}`);
      }
      const data = await response.json();
      const ids: number[] = data.workItems?.map((wi: { id: number }) => wi.id) || [];
      if (ids.length >= WIQL_MAX_RESULTS) {
        console.warn(
          `[Standup] the ${label} query reached the ${WIQL_MAX_RESULTS}-item limit; ` +
            'the oldest matches are not on the board'
        );
      }
      return ids;
    };

    const [doneIds, activeIds, resolvedIds] = await Promise.all([
      doneStates.length > 0 ? runQuery(doneQuery, 'done') : Promise.resolve([]),
      activeStates.length > 0 ? runQuery(activeQuery, 'active') : Promise.resolve([]),
      resolvedStates.length > 0 ? runQuery(resolvedQuery, 'resolved') : Promise.resolve([]),
    ]);

    // Combine IDs and batch-fetch in one pass — saves a round-trip when the
    // total fits in a single 200-item batch (the common case).
    const items = await this.fetchWorkItemBatch([...doneIds, ...activeIds, ...resolvedIds]);
    // The precise half of both filters. Here each item carries its own project
    // and type, so the ambiguous state names the queries let through can
    // finally be judged correctly (#277), and its ClosedDate has been fetched
    // so the closed window can be applied to the date it is really about
    // (#6713).
    //
    // Every item is offered to isOutsideClosedWindow, not just the ones the
    // 90-day and resolved queries brought in. It guards on the item's own
    // category, so an item that is Resolved for its type is never windowed --
    // those wait on a person and age is a reason to show them (#518) -- while
    // the closed query's own items now get the closed-date bound its coarse
    // ChangedDate clause could not express.
    return {
      items: items.filter(
        (item) =>
          !isRemovedItem(item, stateCategories, categoriesByProjectType) &&
          !isOutsideClosedWindow(item, closedFloorStr, nextDayStr, categoriesByProjectType)
      ),
    };
  }

  // Fetch work item details in batches of 200
  private async fetchWorkItemBatch(workItemIds: number[]): Promise<DevOpsWorkItem[]> {
    if (workItemIds.length === 0) return [];

    const batchSize = 200;
    const allWorkItems: DevOpsWorkItem[] = [];
    // Only the fields this organisation defines. The batch endpoint is
    // all-or-nothing: one field it has never heard of answers
    // `400 TF51535` and loses every item in the batch, which here would be
    // the whole board rather than one column. The org's field list is cached,
    // so the guard costs nothing after the first read.
    const fields = boardFieldsToRequest(await this.availableFieldNames()).join(',');

    for (let i = 0; i < workItemIds.length; i += batchSize) {
      const batch = workItemIds.slice(i, i + batchSize);
      const response = await fetch(
        `${this.baseUrl}/_apis/wit/workitems?ids=${batch.join(',')}&fields=${fields}&api-version=7.0`,
        { headers: this.headers }
      );

      if (!response.ok) {
        throw new Error(`Failed to fetch work items batch: ${response.statusText}`);
      }

      const data = await response.json();
      allWorkItems.push(...data.value);
    }

    return allWorkItems;
  }

  // Git API Methods

  // Get all repositories in a project
  async getRepositories(projectName: string): Promise<{ id: string; name: string }[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/repositories?api-version=7.0`,
      { headers: this.headers }
    );

    if (!response.ok) {
      console.error(`Failed to fetch repositories for ${projectName}:`, response.statusText);
      return [];
    }

    const data = await response.json();
    return (
      data.value?.map((repo: { id: string; name: string }) => ({
        id: repo.id,
        name: repo.name,
      })) || []
    );
  }

  // Get commits from a repository within a date range
  // Note: Returns up to 1000 commits per repo. For very active repos over a 365-day period,
  // pagination via continuation tokens could be added if needed.
  async getCommits(
    projectName: string,
    repositoryId: string,
    fromDate?: Date,
    toDate?: Date
  ): Promise<{ date: string; authorId: string; authorName: string; authorEmail: string }[]> {
    const url = new URL(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/repositories/${repositoryId}/commits`
    );
    url.searchParams.set('api-version', '7.0');
    url.searchParams.set('$top', '1000');

    if (fromDate) {
      url.searchParams.set('searchCriteria.fromDate', fromDate.toISOString());
    }
    if (toDate) {
      url.searchParams.set('searchCriteria.toDate', toDate.toISOString());
    }

    const response = await fetch(url.toString(), { headers: this.headers });

    if (!response.ok) {
      console.error(`Failed to fetch commits:`, response.statusText);
      return [];
    }

    const data = await response.json();
    return (
      data.value?.map(
        (commit: {
          author: { date: string; name: string; email: string };
          committer: { date: string };
        }) => ({
          date: commit.author.date.split('T')[0],
          authorId: commit.author.email,
          authorName: commit.author.name,
          authorEmail: commit.author.email,
        })
      ) || []
    );
  }

  // Get pull requests from a project within a date range
  // Note: Returns up to 500 PRs per project. For orgs with very high PR volume,
  // pagination via continuation tokens could be added if needed.
  async getPullRequests(
    projectName: string,
    fromDate?: Date,
    toDate?: Date
  ): Promise<{ date: string; authorId: string; authorName: string; status: string }[]> {
    const url = new URL(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/pullrequests`
    );
    url.searchParams.set('api-version', '7.0');
    url.searchParams.set('searchCriteria.status', 'all');
    url.searchParams.set('$top', '500');

    if (fromDate) {
      url.searchParams.set('searchCriteria.minTime', fromDate.toISOString());
    }
    if (toDate) {
      url.searchParams.set('searchCriteria.maxTime', toDate.toISOString());
    }

    const response = await fetch(url.toString(), { headers: this.headers });

    if (!response.ok) {
      console.error(`Failed to fetch pull requests:`, response.statusText);
      return [];
    }

    const data = await response.json();
    const prs = data.value || [];

    return prs.map(
      (pr: {
        creationDate: string;
        createdBy: { id: string; displayName: string };
        status: string;
      }) => ({
        date: pr.creationDate.split('T')[0],
        authorId: pr.createdBy.id,
        authorName: pr.createdBy.displayName,
        status: pr.status,
      })
    );
  }

  // Pull requests with activity since `since`, across every project: opened,
  // merged, or pushed to. Each carries the work items it links, so the Kanban
  // board can highlight them. A project that can't be read is reported rather
  // than failing the lot.
  async getPullRequestActivity(
    since: Date
  ): Promise<{ pullRequests: PullRequestActivity[]; failedProjects: string[] }> {
    const projects = await this.getProjects();
    const results = await Promise.allSettled(
      projects.map((project) => this.getProjectPullRequestActivity(project.name, since))
    );

    const pullRequests: PullRequestActivity[] = [];
    const failedProjects: string[] = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        pullRequests.push(...result.value);
      } else {
        console.error(
          `Failed to fetch pull request activity for ${projects[i].name}:`,
          result.reason
        );
        failedProjects.push(projects[i].name);
      }
    });

    pullRequests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { pullRequests, failedProjects };
  }

  /**
   * Every open (active) pull request in every project, with its reviewers,
   * for the Pull requests page. A project that can't be read is reported
   * rather than failing the lot. `mine` and `attention` are left for the
   * caller, which knows who is signed in. `truncatedProjects` names projects
   * with more open than one request returns (500), so only some are listed.
   */
  async getOpenPullRequests(projects?: { name: string }[]): Promise<{
    pullRequests: OpenPullRequest[];
    failedProjects: string[];
    truncatedProjects: string[];
  }> {
    const list = projects ?? (await this.getProjects());
    const results = await Promise.allSettled(
      list.map((project) => this.listPullRequests(project.name, { status: 'active' }))
    );

    const pullRequests: OpenPullRequest[] = [];
    const failedProjects: string[] = [];
    const truncatedProjects: string[] = [];
    results.forEach((result, i) => {
      const projectName = list[i].name;
      if (result.status === 'rejected') {
        console.error(`Failed to fetch open pull requests for ${projectName}:`, result.reason);
        failedProjects.push(projectName);
        return;
      }
      if (result.value.length >= PULL_REQUEST_PAGE_SIZE) truncatedProjects.push(projectName);
      for (const pr of result.value) {
        pullRequests.push(this.toOpenPullRequest(pr, projectName));
      }
    });
    return { pullRequests, failedProjects, truncatedProjects };
  }

  private toOpenPullRequest(pr: RawPullRequest, projectName: string): OpenPullRequest {
    const project = pr.repository.project?.name ?? projectName;
    return {
      id: pr.pullRequestId,
      title: pr.title,
      project,
      repository: pr.repository.name,
      url: `${this.baseUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(pr.repository.name)}/pullrequest/${pr.pullRequestId}`,
      source: 'devops',
      author: {
        id: pr.createdBy.id,
        displayName: pr.createdBy.displayName,
        email: pr.createdBy.uniqueName ?? '',
        avatarUrl: pr.createdBy.imageUrl,
      },
      createdAt: pr.creationDate,
      isDraft: pr.isDraft === true,
      reviewers: (pr.reviewers ?? [])
        // Someone who declined to review is no longer a reviewer.
        .filter((reviewer) => !reviewer.hasDeclined)
        .map(
          (reviewer): PullRequestReviewer => ({
            person: {
              id: reviewer.id,
              displayName: reviewer.displayName,
              email: reviewer.isContainer ? '' : (reviewer.uniqueName ?? ''),
              avatarUrl: reviewer.imageUrl,
            },
            state: devOpsReviewState(reviewer.vote),
            ...(reviewer.isRequired ? { required: true } : {}),
            ...(reviewer.isContainer ? { isGroup: true } : {}),
          })
        ),
      mine: false,
    };
  }

  private async getProjectPullRequestActivity(
    projectName: string,
    since: Date
  ): Promise<PullRequestActivity[]> {
    const sinceIso = since.toISOString();
    const [created, merged, active] = await Promise.all([
      this.listPullRequests(projectName, {
        status: 'all',
        queryTimeRangeType: 'created',
        minTime: sinceIso,
      }),
      this.listPullRequests(projectName, {
        status: 'completed',
        queryTimeRangeType: 'closed',
        minTime: sinceIso,
      }),
      this.listPullRequests(projectName, { status: 'active' }),
    ]);

    const byId = new Map<number, { pr: RawPullRequest; activity: Set<PullRequestActivityKind> }>();
    const record = (pr: RawPullRequest, kind: PullRequestActivityKind) => {
      const entry = byId.get(pr.pullRequestId) ?? { pr, activity: new Set() };
      entry.activity.add(kind);
      byId.set(pr.pullRequestId, entry);
    };

    // The time filters are re-checked here: they're only honoured from
    // api-version 7.1, and an older server would silently return everything.
    for (const pr of created) {
      if (new Date(pr.creationDate) >= since) record(pr, 'created');
    }
    for (const pr of merged) {
      if (pr.closedDate && new Date(pr.closedDate) >= since) record(pr, 'merged');
    }

    // "Updated" means new commits pushed to a pull request opened before the
    // window. The list API has no last-changed date, so read each one's
    // iterations — a push is a new iteration. Newest first, capped, so a
    // backlog of stale pull requests can't fan out without limit. The API
    // doesn't promise an order, so sort before capping.
    const openedEarlier = active
      .filter((pr) => new Date(pr.creationDate) < since)
      .sort((a, b) => b.creationDate.localeCompare(a.creationDate))
      .slice(0, MAX_PULL_REQUESTS_TO_CHECK);
    await forEachInBatches(openedEarlier, PULL_REQUEST_BATCH_SIZE, async (pr) => {
      const lastPush = await this.getLatestIterationDate(
        projectName,
        pr.repository.id,
        pr.pullRequestId
      );
      if (lastPush && lastPush >= since) record(pr, 'updated');
    });

    const entries = Array.from(byId.values());
    const workItemIds = new Map<number, number[]>();
    await forEachInBatches(entries, PULL_REQUEST_BATCH_SIZE, async ({ pr }) => {
      workItemIds.set(
        pr.pullRequestId,
        await this.getPullRequestWorkItemIds(projectName, pr.repository.id, pr.pullRequestId)
      );
    });

    return entries.map(({ pr, activity }) => ({
      id: pr.pullRequestId,
      title: pr.title,
      project: pr.repository.project?.name ?? projectName,
      repository: pr.repository.name,
      url: `${this.baseUrl}/${encodeURIComponent(projectName)}/_git/${encodeURIComponent(pr.repository.name)}/pullrequest/${pr.pullRequestId}`,
      author: {
        id: pr.createdBy.id,
        displayName: pr.createdBy.displayName,
        email: pr.createdBy.uniqueName ?? '',
        avatarUrl: pr.createdBy.imageUrl,
      },
      createdAt: pr.creationDate,
      closedAt: pr.closedDate,
      activity: (['created', 'updated', 'merged'] as const).filter((kind) => activity.has(kind)),
      workItemIds: workItemIds.get(pr.pullRequestId) ?? [],
    }));
  }

  private async listPullRequests(
    projectName: string,
    criteria: Record<string, string>
  ): Promise<RawPullRequest[]> {
    const url = new URL(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/pullrequests`
    );
    url.searchParams.set('api-version', '7.1');
    url.searchParams.set('$top', String(PULL_REQUEST_PAGE_SIZE));
    for (const [key, value] of Object.entries(criteria)) {
      url.searchParams.set(`searchCriteria.${key}`, value);
    }

    // One deadline for the request and the body: a stalled project must not
    // hold back every other project's pull requests.
    const response = await fetch(url.toString(), {
      headers: this.headers,
      signal: AbortSignal.timeout(PULL_REQUEST_LIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Failed to list pull requests: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return (data.value || []) as RawPullRequest[];
  }

  // When the pull request last had commits pushed, or null if unknown.
  private async getLatestIterationDate(
    projectName: string,
    repositoryId: string,
    pullRequestId: number
  ): Promise<Date | null> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/repositories/${repositoryId}/pullRequests/${pullRequestId}/iterations?api-version=7.1`,
      { headers: this.headers }
    );
    if (!response.ok) return null;
    const data = await response.json();
    const iterations = (data.value || []) as { createdDate?: string; updatedDate?: string }[];
    let latest: Date | null = null;
    for (const iteration of iterations) {
      const stamp = iteration.updatedDate ?? iteration.createdDate;
      if (!stamp) continue;
      const date = new Date(stamp);
      if (!latest || date > latest) latest = date;
    }
    return latest;
  }

  private async getPullRequestWorkItemIds(
    projectName: string,
    repositoryId: string,
    pullRequestId: number
  ): Promise<number[]> {
    const response = await fetch(
      `${this.baseUrl}/${encodeURIComponent(projectName)}/_apis/git/repositories/${repositoryId}/pullRequests/${pullRequestId}/workitems?api-version=7.1`,
      { headers: this.headers }
    );
    if (!response.ok) return [];
    const data = await response.json();
    return ((data.value || []) as { id: string }[])
      .map((ref) => Number(ref.id))
      .filter((id) => Number.isInteger(id));
  }

  // Get all Git activity (commits + PRs) across all projects
  // Uses sequential project processing to avoid overwhelming the Azure DevOps API
  async getGitActivity(
    fromDate?: Date,
    toDate?: Date
  ): Promise<{
    commits: { date: string; count: number }[];
    pullRequests: { date: string; count: number }[];
  }> {
    const projects = await this.getProjects();
    const commitsByDate = new Map<string, number>();
    const prsByDate = new Map<string, number>();

    // Process projects sequentially to limit concurrent API requests
    const projectActivities = await Promise.allSettled(
      projects.map(async (project) => {
        // Get repositories
        const repos = await this.getRepositories(project.name);

        // Process repos in batches of 5 to limit concurrency
        for (let i = 0; i < repos.length; i += 5) {
          const batch = repos.slice(i, i + 5);
          const commitResults = await Promise.allSettled(
            batch.map((repo) => this.getCommits(project.name, repo.id, fromDate, toDate))
          );

          for (const result of commitResults) {
            if (result.status === 'fulfilled') {
              for (const commit of result.value) {
                commitsByDate.set(commit.date, (commitsByDate.get(commit.date) || 0) + 1);
              }
            }
          }
        }

        // Get PRs
        const prs = await this.getPullRequests(project.name, fromDate, toDate);
        for (const pr of prs) {
          prsByDate.set(pr.date, (prsByDate.get(pr.date) || 0) + 1);
        }
      })
    );

    // Log any failures
    for (let i = 0; i < projectActivities.length; i++) {
      if (projectActivities[i].status === 'rejected') {
        console.error(
          `Failed to fetch Git activity for ${projects[i].name}:`,
          (projectActivities[i] as PromiseRejectedResult).reason
        );
      }
    }

    return {
      commits: Array.from(commitsByDate.entries()).map(([date, count]) => ({ date, count })),
      pullRequests: Array.from(prsByDate.entries()).map(([date, count]) => ({ date, count })),
    };
  }
}

// Pull request activity for the Kanban board's 24-hour summary.
const MAX_PULL_REQUESTS_TO_CHECK = 100;
const PULL_REQUEST_BATCH_SIZE = 10;

/** How many pull requests one list request returns at most. */
const PULL_REQUEST_PAGE_SIZE = 500;
/** How long one project's pull request list may take, body included. */
const PULL_REQUEST_LIST_TIMEOUT_MS = 30_000;

interface RawPullRequest {
  pullRequestId: number;
  title: string;
  status: string;
  creationDate: string;
  closedDate?: string;
  isDraft?: boolean;
  createdBy: { id: string; displayName: string; uniqueName?: string; imageUrl?: string };
  repository: { id: string; name: string; project?: { name: string } };
  reviewers?: RawReviewer[];
}

interface RawReviewer {
  id: string;
  displayName: string;
  uniqueName?: string;
  imageUrl?: string;
  /** 10 approved, 5 approved with suggestions, 0 none, -5 waiting for author, -10 rejected. */
  vote: number;
  isRequired?: boolean;
  /** A team or group. */
  isContainer?: boolean;
  hasDeclined?: boolean;
}

/** An Azure DevOps reviewer vote as a review state. */
export function devOpsReviewState(vote: number): PullRequestReviewer['state'] {
  if (vote >= 10) return 'approved';
  if (vote >= 5) return 'approved-with-suggestions';
  if (vote <= -10) return 'changes-requested';
  if (vote <= -5) return 'waiting';
  return 'requested';
}

/** Run `fn` over `items`, at most `size` at a time. */
async function forEachInBatches<T>(
  items: T[],
  size: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

// Email routing: Maps email domains to DevOps projects
// Reads from project descriptions in format: "Email: domain1.com, domain2.com"
// Falls back to hardcoded defaults if DevOps query fails

interface DomainMapCache {
  map: Record<string, string>;
  timestamp: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
let domainMapCache: DomainMapCache | null = null;

// Parse project description for email domains
// Expected format in description: "Email: domain1.com, domain2.com" or "Email domains: ..."
export function parseEmailDomainsFromDescription(description: string): string[] {
  if (!description) return [];

  // Match patterns like "Email: domain.com" or "Email domains: domain1.com, domain2.com"
  const emailMatch = description.match(/email(?:\s+domains?)?\s*:\s*([^\n]+)/i);
  if (!emailMatch) return [];

  return emailMatch[1]
    .split(/[,;\s]+/)
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.includes('.') && !d.startsWith('.'));
}

// Fetch domain map from DevOps project descriptions
/**
 * Reads every project's email domains from its description.
 *
 * Throws `DevOpsApiError` when Azure DevOps can't be read, rather than
 * returning an empty map (#819). An empty map reads as "no project is mapped
 * to this sender", so an expired PAT failed every new email as "No project
 * mapping found" and sent the investigation the wrong way.
 *
 * `X-TFS-FedAuthRedirect: Suppress` makes DevOps answer a bad PAT with 401.
 * Without it the answer is a 302 to a sign-in page, which fetch follows to an
 * HTML 200 that only fails later, as a JSON parse error.
 */
async function fetchDomainMapFromDevOps(): Promise<Record<string, string>> {
  const pat = process.env.AZURE_DEVOPS_PAT;
  const org = configuredDevOpsOrg();

  if (!pat || !org) {
    console.warn('AZURE_DEVOPS_PAT or AZURE_DEVOPS_ORG not set; no email domains are mapped');
    return {};
  }

  // Every page, not just DevOps's default first 100 (#845); each page keeps
  // the same headers and the same errors
  const projects = await fetchAllProjectPages<{ name: string; description?: string }>(
    `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects?api-version=7.0&$expand=description`,
    async (pageUrl, signal) => {
      let response: Response;
      try {
        response = await fetch(pageUrl, {
          headers: {
            Authorization: `Basic ${Buffer.from(':' + pat).toString('base64')}`,
            'Content-Type': 'application/json',
            'X-TFS-FedAuthRedirect': 'Suppress',
          },
          redirect: 'manual',
          signal,
        });
      } catch (error) {
        throw new DevOpsApiError(
          0,
          `Could not reach Azure DevOps: ${error instanceof Error ? error.message : String(error)}`
        );
      }

      if (!response.ok) {
        throw new DevOpsApiError(
          response.status,
          `Azure DevOps refused the project list (${response.status} ${response.statusText})`
        );
      }
      return response;
    },
    async (response) => {
      try {
        return await response.json();
      } catch (error) {
        // A body that stalls past the page deadline (#873) is unreachable, not
        // a sign-in page
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new DevOpsApiError(0, `Could not reach Azure DevOps: ${error.message}`);
        }
        throw new DevOpsApiError(
          response.status,
          'Azure DevOps answered the project list with something other than JSON (a sign-in page?)'
        );
      }
    }
  );

  const domainMap: Record<string, string> = {};
  for (const project of projects) {
    const domains = parseEmailDomainsFromDescription(project.description || '');
    for (const domain of domains) {
      domainMap[domain] = project.name;
    }
  }

  if (Object.keys(domainMap).length === 0) {
    console.warn(
      'No email domains found in DevOps project descriptions; add "Email: example.com" to a project to route its mail'
    );
  }

  return domainMap;
}

// Get domain map with caching. A failed read throws and is not cached, so the
// next email tries again instead of seeing an empty map for the cache's life.
export async function getProjectDomainMap(): Promise<Record<string, string>> {
  const now = Date.now();

  if (domainMapCache && now - domainMapCache.timestamp < CACHE_TTL_MS) {
    return domainMapCache.map;
  }

  const map = await fetchDomainMapFromDevOps();
  domainMapCache = { map, timestamp: now };
  return map;
}

// Get project name from email address
export async function getProjectFromEmail(email: string): Promise<string | undefined> {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return undefined;

  const domainMap = await getProjectDomainMap();
  return domainMap[domain];
}

// Clear cache (useful for testing or when project descriptions change)
export function clearDomainMapCache(): void {
  domainMapCache = null;
}

// SLA Level Map - Maps project names to SLA levels
// Reads from project descriptions in format: "SLA: Gold" or "sla=silver"

interface SLAMapCache {
  map: Record<string, SLALevel>;
  timestamp: number;
}

let slaMapCache: SLAMapCache | null = null;

// Fetch SLA map from DevOps project descriptions
// SLA levels should be configured in each Azure DevOps project's description
// using format: "SLA: Gold" or "sla=silver" or "SLA Level: Bronze"
// Projects without SLA configured will use DEFAULT_SLA_LEVEL (Bronze)
async function fetchSLAMapFromDevOps(): Promise<Record<string, SLALevel>> {
  const pat = process.env.AZURE_DEVOPS_PAT;
  const org = configuredDevOpsOrg();

  if (!pat || !org) {
    console.warn('AZURE_DEVOPS_PAT or AZURE_DEVOPS_ORG not set, SLA levels will use defaults');
    return {};
  }

  try {
    // Every page, not just DevOps's default first 100 (#845)
    const projects = await fetchAllProjectPages<{ name: string; description?: string }>(
      `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects?api-version=7.0&$expand=description`,
      async (pageUrl, signal) => {
        const response = await fetch(pageUrl, {
          headers: {
            Authorization: `Basic ${Buffer.from(':' + pat).toString('base64')}`,
            'Content-Type': 'application/json',
          },
          signal,
        });
        if (!response.ok) {
          throw new Error(`Failed to fetch projects: ${response.statusText}`);
        }
        return response;
      }
    );
    const slaMap: Record<string, SLALevel> = {};

    for (const project of projects) {
      const slaLevel = parseSLAFromDescription(project.description || '');
      if (slaLevel) {
        slaMap[project.name] = slaLevel;
      }
    }

    return slaMap;
  } catch (error) {
    console.error('Failed to fetch SLA map from DevOps:', error);
    return {};
  }
}

// Get SLA map with caching
export async function getProjectSLAMap(): Promise<Record<string, SLALevel>> {
  const now = Date.now();

  if (slaMapCache && now - slaMapCache.timestamp < CACHE_TTL_MS) {
    return slaMapCache.map;
  }

  const map = await fetchSLAMapFromDevOps();
  slaMapCache = { map, timestamp: now };
  return map;
}

// Get SLA level for a specific project
export async function getSLALevelForProject(projectName: string): Promise<SLALevel> {
  const slaMap = await getProjectSLAMap();
  return slaMap[projectName] || DEFAULT_SLA_LEVEL;
}

// Clear SLA cache (useful for testing or when project descriptions change)
export function clearSLAMapCache(): void {
  slaMapCache = null;
}

/**
 * Files attached to a work item, read from its relations.
 *
 * Exported so a caller that already holds the work item (fetched with
 * `$expand=all` or `relations`) need not fetch it again.
 *
 * `commentHtmls`, the work item's comments, date the files the Zendesk import
 * attached: DevOps dates them all to the import, and the imported comment that
 * links a file says when it was really sent (#800). Pass null when the
 * comments could not all be read: the files then keep their DevOps dates.
 */
export function attachmentsFromRelations(
  workItem: {
    relations?: DevOpsWorkItemRelation[];
    fields?: Record<string, unknown>;
  },
  commentHtmls: string[] | null = []
): Attachment[] {
  const attachments: Attachment[] = [];
  const description = workItem.fields?.['System.Description'];
  const sent =
    commentHtmls && hasZendeskFiles(workItem)
      ? zendeskFileTimes([
          ...(typeof description === 'string' ? [description] : []),
          ...commentHtmls,
        ])
      : new Map<string, Date>();

  // Filter relations for AttachedFile type
  for (const relation of workItem.relations || []) {
    if (relation.rel === 'AttachedFile') {
      // Extract attachment ID from URL
      const attachmentUrl = relation.url;
      const idMatch = attachmentUrl.match(/attachments\/([a-f0-9-]+)/i);
      const id = idMatch ? idMatch[1] : attachmentUrl;

      // Parse filename from attributes or URL
      const fileName =
        relation.attributes?.name ||
        relation.attributes?.comment ||
        attachmentUrl.split('/').pop()?.split('?')[0] ||
        'attachment';

      attachments.push({
        id,
        fileName,
        url: attachmentUrl,
        contentType: relation.attributes?.contentType || 'application/octet-stream',
        size: relation.attributes?.length || 0,
        // When it was attached to this work item, which is when it was sent;
        // the upload time is the fallback (#7726). With neither it is left
        // unknown: "now" would make an old file look new and move on refresh.
        // Each parsed on its own, so an unreadable attach date still falls
        // back to a readable upload date.
        createdAt:
          (relation.attributes?.comment === ZENDESK_FILE_COMMENT
            ? sent.get(zendeskFileKey(fileName))
            : undefined) ??
          dateOrUndefined(relation.attributes?.authorizedDate) ??
          dateOrUndefined(relation.attributes?.resourceCreatedDate),
      });
    }
  }

  return attachments;
}

/** Whether the Zendesk import attached any of the work item's files. */
export function hasZendeskFiles(workItem: { relations?: DevOpsWorkItemRelation[] }): boolean {
  return (workItem.relations ?? []).some(
    (r) => r.rel === 'AttachedFile' && r.attributes?.comment === ZENDESK_FILE_COMMENT
  );
}

/** A date from a DevOps attribute, or undefined when it is missing or unparseable. */
function dateOrUndefined(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
