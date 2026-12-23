import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService, workItemToTicket, setStateCategoryCache } from '@/lib/devops';
import { TICKET_WORK_ITEM_TYPES } from '@/types';
import { filterTicketsByView } from '@/lib/ticket-views';
import { sendAssignmentNotification, sendNewTicketNotification } from '@/lib/email';
import { supportTeamRecipients } from '@/lib/support-team';
import { getTemplateConfig } from '@/config/process-templates';
import { InlineImageError, uploadInlineImages } from '@/lib/inline-images';
import {
  ZENDESK_REQUESTER_REFUSAL,
  ZENDESK_TAG_REFUSAL,
  claimsZendeskRequester,
  isZendeskImport,
} from '@/lib/zendesk-origin';

// TTL cache for state categories (avoids refetching on every request)
let stateCategoryCacheData: {
  categories: Record<string, string>;
  timestamp: number;
  org: string;
} | null = null;
const STATE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Fetch work item states and build state-to-category mapping (cached + parallelized)
async function fetchAndCacheStateCategories(accessToken: string, organization: string) {
  // Return cached data if fresh and same org
  if (
    stateCategoryCacheData &&
    stateCategoryCacheData.org === organization &&
    Date.now() - stateCategoryCacheData.timestamp < STATE_CACHE_TTL_MS
  ) {
    setStateCategoryCache(stateCategoryCacheData.categories);
    return;
  }

  try {
    // Get first project
    const projectsResponse = await fetch(
      `https://dev.azure.com/${organization}/_apis/projects?api-version=7.0`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (!projectsResponse.ok) return;

    const projectsData = await projectsResponse.json();
    const firstProject = projectsData.value?.[0]?.name;
    if (!firstProject) return;

    const stateCategories: Record<string, string> = {};
    const workItemTypes = ['Bug', 'Task', 'Enhancement', 'Issue'];

    // Fetch all work item type states in parallel
    const results = await Promise.allSettled(
      workItemTypes.map(async (witType) => {
        const statesResponse = await fetch(
          `https://dev.azure.com/${organization}/${encodeURIComponent(firstProject)}/_apis/wit/workitemtypes/${encodeURIComponent(witType)}/states?api-version=7.0`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
          }
        );

        if (!statesResponse.ok) return [];
        const statesData = await statesResponse.json();
        return (statesData.value || []) as { name: string; category: string }[];
      })
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        for (const state of result.value) {
          stateCategories[state.name] = state.category;
        }
      }
    }

    stateCategoryCacheData = {
      categories: stateCategories,
      timestamp: Date.now(),
      org: organization,
    };
    setStateCategoryCache(stateCategories);
  } catch (error) {
    console.error('Failed to fetch state categories:', error);
  }
}

/**
 * Create a ticket (or, with `asTicket: false`, an internal work item).
 *
 * Body: `project` and `title` are required; `description`, `priority`,
 * `priorityFieldRef`, `builtInPriority`, `assignee`, `tags`, `workItemType`,
 * `iterationPath`, `areaPath`, `additionalFields` and `parentId` are optional
 * and validated before reaching DevOps. `builtInPriority: true` says the type
 * also has Microsoft.VSTS.Common.Priority, so a label priority field is
 * mirrored into it (#242). The organisation comes from the `x-devops-org`
 * header and must be one the caller can access.
 *
 * When the new ticket has an assignee, they are emailed that it is theirs
 * (#7374), on the same terms as a reassignment: not for self-assignment, never
 * to the polled mailbox, and without delaying or failing the creation.
 *
 * Returns `{ ticket, success: true }`; 400 for a missing field or bad tags,
 * 401 without a session, 403 for an inaccessible organisation, 500 otherwise.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getServerSessionWithToken();

    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const {
      project,
      title,
      description,
      priority,
      priorityFieldRef,
      builtInPriority,
      assignee,
      tags,
      workItemType,
      iterationPath,
      areaPath,
      additionalFields,
      parentId,
      asTicket,
    } = body;

    if (!project || !title) {
      return NextResponse.json({ error: 'Project and title are required' }, { status: 400 });
    }

    // Get organization from header
    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }

    // Validate user has access to the requested organization
    const hasAccess = await validateOrganizationAccess(session.accessToken, organization);
    if (!hasAccess) {
      return NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      );
    }

    const devopsService = new AzureDevOpsService(session.accessToken, organization);

    // Validate priorityFieldRef to prevent arbitrary field injection
    const allowedPriorityFields = [
      'Microsoft.VSTS.Common.Priority',
      'Custom.PriorityLevel',
      'Microsoft.VSTS.CMMI.Priority',
    ];
    const validatedFieldRef =
      priorityFieldRef && allowedPriorityFields.some((f) => priorityFieldRef.startsWith(f))
        ? priorityFieldRef
        : undefined;

    // Validate additionalFields: only allow known DevOps field prefixes
    // and deny core System.* fields that are set by the handler itself
    const ALLOWED_FIELD_PREFIXES = ['Microsoft.VSTS.', 'Custom.'];
    const DENIED_FIELDS = new Set([
      'System.Title',
      'System.Description',
      'System.Tags',
      'System.AssignedTo',
      'System.State',
      'System.AreaPath',
      'System.IterationPath',
      'System.WorkItemType',
    ]);
    let validatedAdditionalFields: Record<string, string | number> | undefined;
    if (additionalFields && typeof additionalFields === 'object') {
      validatedAdditionalFields = {};
      for (const [key, value] of Object.entries(additionalFields)) {
        const isAllowedPrefix = ALLOWED_FIELD_PREFIXES.some((prefix) => key.startsWith(prefix));
        const hasPathTraversal = /[/\\]/.test(key);
        if (
          isAllowedPrefix &&
          !DENIED_FIELDS.has(key) &&
          !hasPathTraversal &&
          (typeof value === 'string' || typeof value === 'number')
        ) {
          validatedAdditionalFields[key] = value;
        }
      }
    }

    // Validate parentId — must be a positive integer to avoid arbitrary URL injection
    const validatedParentId =
      typeof parentId === 'number' && Number.isInteger(parentId) && parentId > 0
        ? parentId
        : undefined;

    // Auto-tag with 'ticket' unless the caller explicitly opts out (asTicket: false).
    // Defaulting to true preserves existing behaviour for any caller that omits
    // the field — only the Kanban Board flow currently sets it false (issue #372).
    // Sanitize the user-supplied list to strings first; a malformed request with
    // non-string entries would otherwise throw on .toLowerCase().
    const tagAsTicket = asTicket !== false;
    const userTags = (Array.isArray(tags) ? tags : [])
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter(Boolean);
    // Reject semicolons — DevOps uses ';' as the tag delimiter, so a single
    // user-supplied tag containing ';' would silently split into multiple
    // tags on the way through. Matches the PATCH handler.
    if (userTags.some((t) => t.includes(';'))) {
      return NextResponse.json({ error: 'Tags cannot contain semicolons' }, { status: 400 });
    }
    // On a ticket tagged `zendesk-import` the description's import header
    // names the requester shown (#712), so neither may come from here: only
    // the Zendesk import writes them, and it does not use this route.
    if (isZendeskImport(userTags)) {
      return NextResponse.json({ error: ZENDESK_TAG_REFUSAL }, { status: 400 });
    }
    if (typeof description === 'string' && claimsZendeskRequester(description)) {
      return NextResponse.json({ error: ZENDESK_REQUESTER_REFUSAL }, { status: 400 });
    }
    // Drop any case-variant of "ticket" from user input first so the dedup is
    // case-insensitive — Set() with exact-string equality wouldn't catch
    // "Ticket" vs "ticket" and we'd end up with both.
    const userTagsNoTicket = userTags.filter((t) => t.toLowerCase() !== 'ticket');
    const allTags = tagAsTicket ? ['ticket', ...userTagsNoTicket] : userTagsNoTicket;
    // The type the caller chose, or the project's own default when it sent none.
    //
    // It used to fall back to a hard-coded 'Task'. Task is a real configured
    // default -- it is T-Minus-15's, the KnowAll process -- but it is not every
    // project's: Agile and Basic default to Issue, Scrum to Product Backlog
    // Item, the Support Ticket process to Ticket. Assuming it for all of them
    // meant a caller that sent no type got a Task in a project whose own
    // configuration says otherwise, which is what #7379 was reporting. The
    // value was not the mistake; applying one project's answer to all of them
    // was.
    //
    // A type that was sent but is not a string is refused rather than treated
    // as absent. Quietly substituting a default for `workItemType: 123` would
    // create a ticket of a type nobody asked for and report success.
    if (workItemType !== undefined && typeof workItemType !== 'string') {
      return NextResponse.json({ error: 'workItemType must be a string' }, { status: 400 });
    }

    // Reading the project's template costs a round trip, and only on the path
    // that sent no type, which after this change is no ordinary one: all three
    // ways into ticket creation in the app now send it.
    let resolvedWorkItemType = workItemType?.trim() ?? '';
    if (!resolvedWorkItemType) {
      let template: string | null = null;
      try {
        template = await devopsService.getProjectProcessTemplate(project);
      } catch (error) {
        // Not worth failing a ticket over: the default template's own default
        // is still the project configuration talking, rather than a guess, and
        // the caller is told either way if the create itself fails.
        console.warn(`[Tickets] Could not read the process template for ${project}:`, error);
      }
      resolvedWorkItemType = getTemplateConfig(template ?? undefined).workItemTypes
        .defaultTicketType;
    }

    // Pasted screenshots become DevOps attachments first: DevOps strips an
    // inline data: image, and the picture was lost.
    const storedDescription = await uploadInlineImages(
      typeof description === 'string' ? description : '',
      project,
      devopsService
    );

    const workItem = await devopsService.createTicketWithAssignee(
      project,
      title,
      storedDescription,
      {
        priority,
        tags: allTags,
        assigneeId: assignee,
        workItemType: resolvedWorkItemType,
        hasPriority: Boolean(validatedFieldRef),
        priorityFieldRef: validatedFieldRef,
        mirrorBuiltInPriority: builtInPriority === true,
        additionalFields: validatedAdditionalFields,
        iterationPath: typeof iterationPath === 'string' ? iterationPath : undefined,
        areaPath: typeof areaPath === 'string' ? areaPath : undefined,
        parentId: validatedParentId,
      }
    );

    const ticket = workItemToTicket(workItem);

    // A ticket created already assigned is as much an assignment as one
    // reassigned later, but only the later path emailed anyone (#7374).
    // Fire-and-forget; the self-assignment and polled-mailbox guards live in
    // sendAssignmentNotification.
    const assigneeEmail = ticket.assignee?.email;
    if (assignee && !assigneeEmail) {
      // DevOps returned an identity with no address (#7374). Saying so here
      // is the difference between "the mail is broken" and "that assignee has
      // no inbox", which from outside look the same.
      console.warn(
        `[Email] Ticket #${ticket.id} created assigned, but DevOps returned no address for the assignee - not notifying.`
      );
    }
    if (assignee && assigneeEmail) {
      sendAssignmentNotification({
        ticketId: ticket.id,
        subject: ticket.title,
        assigneeEmail,
        assignedByName: session.user?.name || 'A colleague',
        assignedByEmail: session.user?.email ?? undefined,
      }).catch(() => {});
    }

    // Tell the support team, as the email path already did (#485). A ticket
    // raised in the app told nobody at all unless it happened to be assigned,
    // and then only the one person -- so an unassigned ticket raised here sat
    // silently until somebody happened to look at the board (#7369).
    //
    // The person who raised it is excluded: they know. So is the assignee,
    // who is getting the assignment email just above and does not need two
    // messages about the same ticket.
    //
    // Only tickets. The Kanban board posts `asTicket: false` to raise an
    // internal work item, which carries no 'ticket' tag and is deliberately
    // outside the Tickets screen and SLA tracking -- so announcing one to the
    // whole support team as a new ticket would be wrong twice over, and #523
    // asks for tickets.
    const teamRecipients = tagAsTicket
      ? supportTeamRecipients([session.user?.email, assigneeEmail])
      : [];
    if (teamRecipients.length > 0) {
      // Fire-and-forget: the ticket exists, and a failed notification must not
      // turn a successful creation into an error.
      sendNewTicketNotification({
        ticketId: ticket.id,
        ticketSubject: ticket.title,
        requesterEmail: session.user?.email ?? 'someone in ZapDesk',
        project: ticket.organization?.name ?? '',
        messageHtml: ticket.description ?? '',
        recipients: teamRecipients.join(', '),
      }).catch(() => {});
    }

    return NextResponse.json({ ticket, success: true });
  } catch (error) {
    console.error('Error creating ticket:', error);
    if (error instanceof InlineImageError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const errorMessage = error instanceof Error ? error.message : 'Failed to create ticket';
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSessionWithToken();

    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const view = searchParams.get('view') || 'all-unsolved';
    // ticketsOnly defaults to true - only show work items tagged with "ticket"
    const ticketsOnly = searchParams.get('ticketsOnly') !== 'false';

    // Get organization from header (client sends from localStorage selection)
    const organization = request.headers.get('x-devops-org');

    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }

    // Validate user has access to the requested organization
    const hasAccess = await validateOrganizationAccess(session.accessToken, organization);
    if (!hasAccess) {
      return NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      );
    }

    // Fetch and cache state categories before getting tickets
    await fetchAndCacheStateCategories(session.accessToken, organization);

    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    const { tickets, failedProjects } = await devopsService.getAllTickets(
      ticketsOnly,
      TICKET_WORK_ITEM_TYPES
    );

    // Filter tickets based on view
    const filteredTickets = filterTicketsByView(tickets, view, session.user?.email);

    // Named only when something failed, so a healthy response keeps its shape
    // and callers can treat the key's presence as "this list is incomplete".
    return NextResponse.json({
      tickets: filteredTickets,
      total: filteredTickets.length,
      ...(failedProjects.length > 0 ? { failedProjects } : {}),
    });
  } catch (error) {
    console.error('Error fetching tickets:', error);
    return NextResponse.json({ error: 'Failed to fetch tickets' }, { status: 500 });
  }
}
