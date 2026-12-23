// ZapDesk Types - Azure DevOps Work Items mapped to Zendesk-like concepts

export interface User {
  id: string;
  displayName: string;
  email: string;
  avatarUrl?: string;
  accessLevel?: string;
  licenseType?: string;
}

export interface WorkItemType {
  name: string;
  referenceName: string;
  description?: string;
  color?: string;
  icon?: string;
}

export interface Organization {
  id: string;
  name: string;
  domain?: string;
  devOpsProject: string;
  devOpsOrg: string;
  tags: string[];
  slaLevel?: SLALevel;
  createdAt: Date;
  updatedAt: Date;
  processTemplate?: string; // Azure DevOps process template (e.g., "T-Minus-15", "Basic")
  isTemplateSupported?: boolean; // Whether this template has a config in ZapDesk
}

export interface Customer {
  id: string;
  displayName: string;
  email: string;
  organizationId?: string;
  organization?: Organization;
  timezone: string;
  tags: string[];
  avatarUrl?: string;
  lastUpdated?: Date;
  license?: string;
}

export type TicketStatus = 'New' | 'Open' | 'In Progress' | 'Pending' | 'Resolved' | 'Closed';
export type TicketPriority = 'Low' | 'Normal' | 'High' | 'Urgent';
export type SLALevel = 'Gold' | 'Silver' | 'Bronze';
export type SLAStatus = 'within_sla' | 'at_risk' | 'breached';

// SLA target times in minutes
export interface SLATargets {
  firstResponseMinutes: number; // Time to first response
  resolutionMinutes: number; // Time to resolution
}

// SLA policy with targets per priority
export interface SLAPolicy {
  level: SLALevel;
  name: string;
  description: string;
  targets: {
    urgent: SLATargets;
    high: SLATargets;
    normal: SLATargets;
    low: SLATargets;
  };
}

// SLA status information for a ticket
export interface TicketSLAInfo {
  level: SLALevel;
  policy: SLAPolicy;
  firstResponse: {
    targetMinutes: number;
    elapsedMinutes: number;
    remainingMinutes: number;
    status: SLAStatus;
    met?: boolean; // true if first response has been made
  };
  resolution: {
    targetMinutes: number;
    elapsedMinutes: number;
    remainingMinutes: number;
    status: SLAStatus;
    met?: boolean; // true if ticket is resolved
  };
}

export type SLARiskStatus = 'breached' | 'at-risk' | 'on-track';

// SLA Configuration per priority (hours-based, for config-driven SLA)
export interface SLAPriorityTargets {
  responseTimeHours: number;
  resolutionTimeHours: number;
}

export interface SLAConfig {
  Urgent: SLAPriorityTargets;
  High: SLAPriorityTargets;
  Normal: SLAPriorityTargets;
  Low: SLAPriorityTargets;
}

// SLA status for a ticket
export interface TicketSLAStatus {
  ticket: Ticket;
  riskStatus: SLARiskStatus;
  resolutionTarget: Date;
  responseTarget: Date;
  timeRemaining: number; // milliseconds, negative if breached
  percentageRemaining: number; // 0-100 percentage of SLA time remaining
  isResponseBreached: boolean;
  isResolutionBreached: boolean;
}

// Azure DevOps work item state
export interface WorkItemState {
  name: string;
  color: string;
  category: string;
}

// Utility function to ensure "Active" state exists in states array
export function ensureActiveState(states: WorkItemState[]): WorkItemState[] {
  if (states.some((s) => s.name === 'Active')) {
    return states;
  }
  // Insert "Active" after "New" (or at beginning if no "New" state)
  const newIndex = states.findIndex((s) => s.name === 'New');
  const activeState: WorkItemState = {
    name: 'Active',
    color: '007acc',
    category: 'InProgress',
  };
  if (newIndex >= 0) {
    return [...states.slice(0, newIndex + 1), activeState, ...states.slice(newIndex + 1)];
  }
  return [activeState, ...states];
}

/** Where a ticket lives. Absent on a ticket or work item means Azure DevOps. */
export type WorkSource = 'devops' | 'github';
/** Which sources the header toggle shows. */
export type SourceFilter = 'both' | WorkSource;

export interface Ticket {
  id: number;
  workItemId: number;
  source?: WorkSource;
  // For a GitHub issue: its page on GitHub, and "owner/repo#123"
  sourceUrl?: string;
  sourceRef?: string;
  title: string;
  description: string;
  reproSteps?: string;
  systemInfo?: string;
  resolution?: string;
  mitigation?: string;
  resolvedReason?: string;
  status: TicketStatus;
  devOpsState: string; // Original Azure DevOps state (e.g., 'New', 'Approved', 'To Do', etc.)
  workItemType: string; // Azure DevOps work item type (e.g., 'Task', 'Bug', 'User Story')
  priority?: TicketPriority;
  requester: Customer;
  assignee?: User;
  organization?: Organization;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  resolvedAt?: Date;
  firstResponseAt?: Date;
  slaInfo?: TicketSLAInfo;
  devOpsUrl: string;
  project: string;
  comments: TicketComment[];
  attachments?: Attachment[];
  // Customer's response on a Question work item (Custom.CustomerResponse)
  customerResponse?: string;
  // Effort hours from Microsoft.VSTS.Scheduling.*. Undefined when the field has
  // never been set on the work item, which DevOps reports by omitting it.
  completedWork?: number;
  remainingWork?: number;
  originalEstimate?: number;
  // Who approved the work item and when (Custom.ApprovedBy / ApprovedDate).
  // Undefined when the process has no such fields or they are not set yet.
  approvedBy?: User;
  approvedDate?: Date;
}

export interface TicketComment {
  id: number;
  author: User;
  content: string;
  createdAt: Date;
  isInternal: boolean;
}

// Attachment types for tickets and comments
/**
 * A change to a work item's effort hours (#7728). Only the fields being
 * changed are present: some work item types have only one of the two.
 */
export interface EffortHoursUpdate {
  completedWork?: number;
  remainingWork?: number;
}

export interface Attachment {
  id: string;
  fileName: string;
  url: string;
  contentType: string;
  size: number;
  /** When it was attached. Absent when DevOps records no date for it. */
  createdAt?: Date;
  createdBy?: User;
}

// Work item types that appear on the Tickets screen and support bulk actions.
// Higher-level types (Epic, Feature, User Story) are managed on the Projects screen.
//
// This has to cover every type the process templates list as a ticket type,
// because that is what ticket creation can produce: a project on Scrum gets a
// Product Backlog Item, one on the Support Ticket process gets a Ticket. A type
// that can be created but is not read back here is the worst kind of gap -- the
// create succeeds, reports success, and the ticket is simply absent from the
// screen. `process-template-ticket-types.test.ts` fails if a template ever lists
// one that is missing from here.
//
// Being a superset is safe: the ticket reads also require the `ticket` tag, so a
// type listed here only shows up when somebody tagged the item as a ticket.
export const TICKET_WORK_ITEM_TYPES = [
  'Task',
  'Enhancement',
  'Issue',
  'Bug',
  'Risk',
  'Question',
  'Product Backlog Item',
  'Impediment',
  'Ticket',
];

// Maximum file size for attachments (25MB)
export const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024;

// Allowed file types for attachments
export const ALLOWED_ATTACHMENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/x-zip-compressed',
];

// Work item history update (from Azure DevOps Updates API)
export interface WorkItemFieldChange {
  oldValue?: string;
  newValue?: string;
}

/** Sidebar view counts. Every field is derived from ticket status and assignee,
 * so any mutation to either invalidates all of them (issue #404). */
export interface TicketCounts {
  yourActive: number;
  unassigned: number;
  allActive: number;
  recentlyUpdated: number;
  createdToday: number;
  pending: number;
  recentlySolved: number;
  closed: number;
  /** Projects whose tickets could not be read, so every count is short (#509).
   * Present only when something failed. */
  failedProjects?: string[];
}

export interface WorkItemUpdate {
  id: number;
  rev: number;
  revisedBy: User;
  revisedDate: Date;
  fields: Record<string, WorkItemFieldChange>;
}

export interface TicketFilter {
  status?: TicketStatus[];
  priority?: TicketPriority[];
  assignee?: string;
  requester?: string;
  organization?: string;
  tags?: string[];
  search?: string;
}

export interface ViewDefinition {
  id: string;
  name: string;
  icon: string;
  filter: TicketFilter;
  count?: number;
}

export interface DevOpsWorkItem {
  id: number;
  rev: number;
  fields: {
    'System.Title': string;
    'System.Description'?: string;
    'System.State': string;
    'System.Reason'?: string;
    'System.CreatedDate': string;
    'System.ChangedDate': string;
    'System.CreatedBy': DevOpsIdentity;
    'System.AssignedTo'?: DevOpsIdentity;
    'System.Tags'?: string;
    'Microsoft.VSTS.Common.Priority'?: number;
    'System.WorkItemType': string;
    'System.AreaPath': string;
    'System.TeamProject': string;
    [key: string]: unknown;
  };
  url: string;
  _links?: {
    html?: { href: string };
  };
  /** Present when fetched with `$expand=all` or `relations`. */
  relations?: DevOpsWorkItemRelation[];
}

/** A link from a work item: a parent, a child, an attached file... */
export interface DevOpsWorkItemRelation {
  rel: string;
  url: string;
  attributes?: {
    name?: string;
    comment?: string;
    contentType?: string;
    length?: number;
    authorizedDate?: string;
    resourceCreatedDate?: string;
  };
}

export interface DevOpsIdentity {
  displayName: string;
  uniqueName: string;
  id: string;
  imageUrl?: string;
}

export interface DevOpsProject {
  id: string;
  name: string;
  description?: string;
  url: string;
  state: string;
}

// Azure DevOps Organization (account-level, contains projects)
export interface DevOpsOrganization {
  accountId: string;
  accountName: string;
  accountUri: string;
}

export interface ClassificationNode {
  id: number;
  name: string;
  structureType: 'area' | 'iteration';
  hasChildren: boolean;
  path: string;
  children?: ClassificationNode[];
}

export interface EmailWebhookPayload {
  from: string;
  to: string;
  subject: string;
  body: string;
  /** 'html' if `body` is HTML markup; 'text' (default) for plain text. */
  bodyType?: 'html' | 'text';
  attachments?: Array<{
    filename: string;
    contentType: string;
    /** Base64 file contents. Required for file attachments; omitted for reference / item attachments. */
    content?: string;
    /** Microsoft Graph contentId — used to rewrite `cid:` refs in HTML body. */
    contentId?: string;
    /** True if the mail client flagged this as inline (pasted screenshot, signature image). */
    isInline?: boolean;
    /** For OneDrive / SharePoint reference attachments — clickable link surfaced in the ticket. */
    referenceUrl?: string;
    /** For forwarded `.eml` (item attachment) — subject of the embedded message. */
    itemSubject?: string;
  }>;
}

// Session types extending next-auth
export interface ZapDeskSession {
  user: {
    id: string;
    name: string;
    email: string;
    image?: string;
    accessToken?: string;
  };
  accessToken?: string;
  error?: string;
}

// API Response types
export interface ApiResponse<T> {
  data?: T;
  error?: string;
  success: boolean;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

// SLA API response
export interface SLAStatusResponse {
  summary: {
    breached: number;
    atRisk: number;
    onTrack: number;
  };
  tickets: TicketSLAStatus[];
  /** Projects whose tickets could not be read (#509). Present only when something failed. */
  failedProjects?: string[];
}

// Monthly Checkpoint Dashboard Types
export interface SLAMetrics {
  avgResponseTimeHours: number;
  avgResolutionTimeHours: number;
  slaCompliancePercent: number;
}

export interface TicketTrendPoint {
  date: string;
  ticketsCreated: number;
  ticketsResolved: number;
  avgResponseTimeHours: number;
  avgResolutionTimeHours: number;
}

export interface MonthlyCheckpointStats {
  period: {
    startDate: string;
    endDate: string;
  };
  kpis: {
    totalTicketsCreated: number;
    totalTicketsResolved: number;
    totalTicketsPending: number;
    totalTicketsOpen: number;
    avgResponseTimeHours: number;
    avgResolutionTimeHours: number;
    slaCompliancePercent: number;
    /** Response threshold slaCompliancePercent counts against: the project's own, or 24 (#130). */
    slaResponseHours: number;
  };
  trends: TicketTrendPoint[];
  tickets: Ticket[];
  /** Everyone who raised a ticket in the project, for the requester filter (#7385). */
  requesters: CheckpointRequester[];
}

export interface CheckpointRequester {
  /** Requester email, lower-cased; the value the `requester` filter takes. */
  key: string;
  displayName: string;
  ticketCount: number;
}

export type TicketType = 'Bug' | 'Feature';

/**
 * Where a team member sits against the workload thresholds.
 *
 * Worked out by `calculateMemberStatus` in `src/lib/team-metrics.ts` from
 * `pendingTickets` and `ticketsAssigned`. A member is in the most serious
 * band either count puts them in:
 *
 * - `Needs Attention`: more than 5 pending, or more than 15 assigned.
 * - `Behind`: more than 2 pending, or more than 10 assigned.
 * - `On Track`: anything else.
 *
 * "More than" is strict, so a member exactly on a threshold is in the calmer
 * band. The numbers are defaults; each can be changed per deployment with the
 * `TEAM_THRESHOLD_*` environment variables.
 */
export type TeamMemberStatus = 'On Track' | 'Behind' | 'Needs Attention';

/**
 * A team member with their ticket workload, as returned by `/api/devops/team`.
 *
 * Only users whose email is on the signed-in user's own domain are included.
 * The counts cover tickets created or updated in the period the caller asked
 * for (`?days=`), or all tickets when none is given.
 */
export interface TeamMember extends User {
  /** Free-text description of what the person does, for display. Not a permission role. */
  role?: string;
  /** Workload band. See `TeamMemberStatus` for the thresholds. */
  status: TeamMemberStatus;
  /** Unsolved tickets assigned to the member: status New, Open, In Progress or Pending. */
  ticketsAssigned: number;
  /** Tickets assigned to the member that are Resolved or Closed. */
  ticketsResolved: number;
  /** Of `ticketsResolved`, those resolved in the last 7 days. */
  weeklyResolutions: number;
  /**
   * `weeklyResolutions` compared with the 7 days before, as a signed number
   * in a string: `"+3"` or `"-2"`. Absent when the two counts are equal.
   * Both counts see only the tickets the `?days=` filter let through, so
   * with a short period the earlier week can be incomplete.
   */
  weeklyTrend?: string;
  /**
   * Mean time from creation to first response of the member's assigned
   * tickets (#179). The first response is the earliest public comment (not an
   * internal note) by someone other than the requester, or the work item's
   * recorded first-response date when it has one. Tickets with no reply yet
   * are left out and counted in `awaitingFirstResponse`. Given in the largest
   * unit that fits: `"< 1m"`, `"45m"`, `"3h"`, `"2d"` or `"1w"`.
   *
   * When none of the member's tickets could be measured (comments unreadable,
   * or beyond the `TEAM_RESPONSE_TIME_SAMPLE` cap) this falls back to a
   * workload estimate (`"< 2 hours"`, `"2-4 hours"`, `"> 4 hours"`) and
   * `avgResponseTimeEstimated` is true. `"-"` when there is nothing to average.
   */
  avgResponseTime: string;
  /** `avgResponseTime` in whole minutes, for sorting. Absent unless measured. */
  avgResponseMinutes?: number;
  /** Tickets the response-time mean was taken over. */
  respondedTickets?: number;
  /** Tickets read in full that have had no response yet; not in the mean. */
  awaitingFirstResponse?: number;
  /** True when `avgResponseTime` is the workload estimate, not a measurement. */
  avgResponseTimeEstimated?: boolean;
  /**
   * Mean time from creation to resolution of the member's resolved tickets
   * that have a resolution date (`resolvedAt`); those without one are left
   * out. Given in the largest unit that fits: `"< 1h"`, `"5h"`, `"2d"` or `"3w"`.
   * `"-"` when there is nothing to average.
   */
  avgResolutionTime: string;
  /** Of `ticketsAssigned`, those with status Pending. */
  pendingTickets: number;
}

/**
 * Totals for the whole team, as returned by `/api/devops/team`.
 *
 * The ticket counts are taken over every ticket, whatever period the member
 * figures were asked for.
 */
export interface TeamStats {
  /** Number of team members listed. */
  totalMembers: number;
  /** Tickets with status New or Open. */
  openTickets: number;
  /** Tickets with status In Progress. */
  inProgressTickets: number;
  /**
   * Tickets the team should look at: New or Open with no assignee, or Open,
   * In Progress or Pending and last updated more than 3 days ago (strictly
   * before the cutoff). This counts tickets; it is not the number of members
   * whose status is `Needs Attention`.
   */
  needsAttention: number;
}

// Zap (Lightning Network) types
export interface ZapConfig {
  lightningAddress: string;
  presetAmounts: number[]; // in satoshis
  customAmountsEnabled: boolean;
}

export interface ZapPayment {
  id: string;
  ticketId: number;
  agentId: string;
  agentName: string;
  agentLightningAddress: string;
  amount: number; // in satoshis
  timestamp: Date;
  message?: string;
}

export const DEFAULT_ZAP_PRESETS = [100, 500, 1000, 5000] as const;

// Epic types for Epic/Feature visualization
export type EpicType = 'Agile' | 'CISP'; // Agile Epic or Continuous Improvement Service Plan

export interface Epic {
  id: number;
  title: string;
  description: string;
  state: string;
  epicType: EpicType;
  areaPath: string;
  project: string;
  createdAt: Date;
  updatedAt: Date;
  completedWork: number;
  remainingWork: number;
  totalWork: number;
  features: Feature[];
  devOpsUrl: string;
  tags: string[];
}

export interface Feature {
  id: number;
  title: string;
  description: string;
  state: string;
  parentId?: number;
  areaPath: string;
  project: string;
  createdAt: Date;
  updatedAt: Date;
  completedWork: number;
  remainingWork: number;
  originalEstimate: number;
  effort?: number; // Original effort estimate for the Feature (Microsoft.VSTS.Scheduling.Effort)
  totalWork: number;
  workItems: WorkItem[];
  devOpsUrl: string;
  tags: string[];
  priority?: TicketPriority;
  stackRank?: number; // For ordering features (some templates)
  backlogPriority?: number; // For ordering features (Agile/Scrum templates)
}

export interface WorkItem {
  id: number;
  title: string;
  description: string;
  state: string;
  workItemType: string;
  parentId?: number;
  areaPath: string;
  project: string;
  createdAt: Date;
  updatedAt: Date;
  completedWork: number;
  remainingWork: number;
  originalEstimate: number;
  assignee?: User;
  devOpsUrl: string;
  tags: string[];
  priority?: TicketPriority;
  resolution?: string;
  mitigation?: string;
  resolvedReason?: string;
  // Customer's response on a Question work item (Custom.CustomerResponse)
  customerResponse?: string;
  // A Bug's Repro Steps and System Info. DevOps keeps a Bug's text here, not
  // in Description, so without them the dialog showed a Bug as empty.
  reproSteps?: string;
  systemInfo?: string;
  // Who approved the work item and when (Custom.ApprovedBy / ApprovedDate).
  approvedBy?: User;
  approvedDate?: Date;
  source?: WorkSource;
  sourceUrl?: string;
  sourceRef?: string;
  // Optional ticket-specific fields (populated when item is a ticket)
  requester?: Customer;
  organization?: Organization;
}

/**
 * Changes saved from a work item's edit form. `additionalFields` holds the
 * required fields the item is missing, by reference name (#781).
 */
export interface WorkItemEdits {
  title?: string;
  description?: string;
  resolution?: string;
  mitigation?: string;
  additionalFields?: Record<string, string>;
}

// Treemap data structure for visualization
export interface TreemapNode {
  name: string;
  id: number;
  value: number; // Size based on effort/completed work
  state: string;
  type: 'epic' | 'feature' | 'workitem';
  priority?: TicketPriority;
  workItemType?: string;
  children?: TreemapNode[];
  devOpsUrl: string;
}

// Color scheme for treemap visualization
export type TreemapColorScheme = 'status' | 'priority' | 'type';

export interface TreemapConfig {
  colorScheme: TreemapColorScheme;
  showLabels: boolean;
  minBlockSize: number;
}

// Daily Standup Types

/** A single work item in the standup view */
export interface StandupWorkItem {
  id: number;
  title: string;
  state: string;
  stateCategory: string;
  workItemType: string;
  assignee?: User;
  priority?: TicketPriority;
  updatedAt: string;
  createdAt: string;
  project: string;
  devOpsUrl: string;
  tags: string[];
  iterationPath?: string;
  remainingWork?: number;
  // Set for a GitHub issue shown as a read-only card (#447)
  source?: WorkSource;
  sourceUrl?: string;
  sourceRef?: string;
}

/** What happened to a pull request inside the activity window. */
export type PullRequestActivityKind = 'created' | 'updated' | 'merged';

/** A pull request with activity in the Kanban board's 24-hour summary window. */
export interface PullRequestActivity {
  id: number;
  title: string;
  project: string;
  repository: string;
  url: string;
  author: User;
  createdAt: string;
  closedAt?: string;
  /**
   * Everything that happened in the window. `created` and `merged` can both
   * hold; `updated` (new commits pushed) only counts for a pull request opened
   * before the window and still open.
   */
  activity: PullRequestActivityKind[];
  /** Work items the pull request links to. */
  workItemIds: number[];
  /**
   * GitHub issues the pull request closes, as `owner/repo#123`, lower-cased
   * (#583).
   *
   * Separate from `workItemIds` because the two sources cannot share a key: a
   * GitHub issue card's id is GitHub's global database id negated, while a
   * closing reference names the per-repository number. This is matched
   * against a card's `sourceRef`. Absent on an Azure DevOps pull request,
   * which has no way to close a GitHub issue.
   */
  issueRefs?: string[];
  /** Where it lives; Azure DevOps when absent (#483). */
  source?: WorkSource;
}

export interface PullRequestActivityResponse {
  /** Start of the window, ISO 8601. */
  since: string;
  pullRequests: PullRequestActivity[];
  /** Projects whose pull requests could not be read. */
  failedProjects?: string[];
}

/**
 * Where a reviewer stands on a pull request.
 *
 * `requested`: asked, nothing said yet. `waiting`: Azure DevOps "waiting for
 * author". `changes-requested`: GitHub "changes requested" or DevOps
 * "rejected".
 */
export type PullRequestReviewState =
  | 'requested'
  | 'approved'
  | 'approved-with-suggestions'
  | 'waiting'
  | 'changes-requested';

export interface PullRequestReviewer {
  person: User;
  state: PullRequestReviewState;
  /** Azure DevOps: the reviewer is required by a branch policy. */
  required?: boolean;
  /** A team or group rather than one person. */
  isGroup?: boolean;
}

/**
 * Why an open pull request needs the signed-in person.
 *
 * `review`: they were asked to review it and have not answered.
 * `changes-requested`: theirs, and a reviewer asked for changes.
 * `approved`: theirs, approved, with no one asking for changes and no
 * required reviewer outstanding. Branch rules and policies are not read, so
 * GitHub or Azure DevOps may still block the merge.
 */
export type PullRequestAttention = 'review' | 'changes-requested' | 'approved';

/** An open pull request, for the Pull requests page and the Projects counts. */
export interface OpenPullRequest {
  id: number;
  title: string;
  project: string;
  repository: string;
  url: string;
  source: WorkSource;
  author: User;
  createdAt: string;
  isDraft: boolean;
  reviewers: PullRequestReviewer[];
  /**
   * Its reviews could not be read (or it is past the newest ones read), so
   * `reviewers` may be missing people and `attention` may be missing.
   */
  reviewsUnknown?: boolean;
  /** The signed-in person opened it. */
  mine: boolean;
  /** Set when it needs the signed-in person. */
  attention?: PullRequestAttention;
}

export interface OpenPullRequestsResponse {
  pullRequests: OpenPullRequest[];
  /**
   * What could not be read: project names, or a GitHub connection
   * (`owner/*`) whose repositories are unknown.
   */
  failedProjects: string[];
  /** Projects with more open pull requests than were read. */
  truncatedProjects: string[];
}

/** Open pull requests per project, for the Projects page. */
export interface OpenPullRequestCountsResponse {
  /** Project name to its count of open pull requests. */
  counts: Record<string, number>;
  /**
   * Open GitHub pull requests per repository, keyed `project/owner/repo` in
   * lower case, so each repository row on the Projects page has its own count.
   */
  repoCounts: Record<string, number>;
  failedProjects: string[];
  truncatedProjects: string[];
}

/** A GitHub repository shown under its Azure DevOps project on the Projects page. */
export interface ProjectGitHubRepo {
  /** The DevOps project it is mapped to. */
  project: string;
  /** `owner/repo`, or `owner/*` for every repository of a GitHub organisation. */
  repo: string;
  /** True for `owner/*`. */
  wholeOrg: boolean;
  /** Where it opens on GitHub. */
  url: string;
}

export interface ProjectGitHubReposResponse {
  repos: ProjectGitHubRepo[];
  /** GitHub connections that could not be read, so their repositories are missing. */
  failed: string[];
}

/** A column definition pulled from DevOps state configuration */
export interface StandupColumn {
  /** The DevOps state name (e.g. "New", "Active", "Resolved") */
  name: string;
  /** The DevOps state category (e.g. "Proposed", "InProgress", "Resolved", "Completed") */
  category: string;
  items: StandupWorkItem[];
}

/** Per-project standup data */
export interface ProjectStandupData {
  projectName: string;
  columns: StandupColumn[];
}

/** Full standup response */
/** A connected GitHub account whose ZapDesk App installation cannot be used at all (#735). */
export interface GitHubAppProblem {
  /** The entry in the failed list it explains, e.g. `contoso/*`. */
  name: string;
  /** Uninstalled on GitHub, or suspended there by an owner. */
  reason: 'removed' | 'suspended';
}

export interface StandupData {
  date: string;
  projects: ProjectStandupData[];
  /** Column definitions in display order (from DevOps state categories) */
  columns: { name: string; category: string }[];
  /**
   * Project -> work item type -> the DevOps state names that type defines in
   * that project. States come from the project's process template and are
   * defined per work item type, so a display column valid for one card can be
   * invalid for another; the board uses this to disable impossible drop
   * targets. Keyed by project so a state that exists only in some other
   * project's template can't unblock a column the card can't actually enter.
   *
   * A successful response always carries this, though it may be `{}` or be
   * missing an entry for a given project or type when discovery came back
   * empty for it. Treat any missing entry as "allow everything" and let the
   * server decide — total discovery failure is a 500, not an omission here.
   */
  allowedStatesByProjectType?: Record<string, Record<string, string[]>>;
  /**
   * Project -> work item type -> state name -> that state's category for that
   * type. Lets a column take a state of another name in its category, such as
   * a Scrum or Basic Task's "Done" under Closed (#685).
   */
  stateCategoriesByProjectType?: Record<string, Record<string, Record<string, string>>>;
  /** GitHub repositories whose issues could not be read; the board is shown without them. */
  failedGitHubRepos?: string[];
  /** Entries of `failedGitHubRepos` whose GitHub App was removed or suspended on GitHub (#735). */
  gitHubAppProblems?: GitHubAppProblem[];
  /** `owner/*` mappings whose organization has more issues than one read takes, so some may be missing (#621). */
  truncatedGitHubRepos?: string[];
  summary: {
    columnCounts: Record<string, number>;
    projectCount: number;
  };
}
