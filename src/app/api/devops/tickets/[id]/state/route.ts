import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { parseWorkItemId } from '@/lib/work-item-id';
import {
  AzureDevOpsService,
  DevOpsApiError,
  StateValueRefusedError,
  describeStateRefusal,
  workItemToTicket,
} from '@/lib/devops';
import { notifyStateChange } from '@/lib/notify-state-change';
import { debugLog } from '@/lib/debug';
import {
  describeMissingFields,
  parseAdditionalFields,
  type FieldContext,
} from '@/lib/required-field-values';

/** Azure DevOps work item ids are positive int32 values. */
/** Generous bound on a process-template state name. */
const MAX_STATE_LENGTH = 128;
/** Azure DevOps caps project names at 64 characters. */
const MAX_PROJECT_LENGTH = 64;
/**
 * Fields this route decides for itself, or that belong to another one. A
 * caller must not be able to move the ticket somewhere other than the state it
 * named, nor rewrite the tags the notification below reads its recipient from.
 */
const RESERVED_FIELDS = new Set([
  'System.State',
  'System.Id',
  'System.WorkItemType',
  'System.TeamProject',
  'System.Tags',
  'System.CreatedBy',
  'System.ChangedBy',
]);

/** The longest a refusal waits for the type's states that word it (#725). */
const STATES_DEADLINE_MS = 5_000;

/**
 * The type's states, for wording a refused state (#725), or none. This only
 * improves an error already known: it is held to a deadline, and a failure or
 * a timeout gives an empty list, so the refusal goes out with DevOps's own
 * reason rather than late or as a 500.
 */
async function typeStatesWithin(
  service: AzureDevOpsService,
  project: string,
  workItemType: string
): Promise<{ name: string }[]> {
  // Aborted when the deadline passes, so a stalled read does not stay open
  // after the answer has gone.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, STATES_DEADLINE_MS);
  });
  try {
    const states = await Promise.race([
      service.getWorkItemTypeStates(project, workItemType, controller.signal),
      deadline,
    ]);
    if (states) return states;
    console.error('Reading the states of a refused state change ran out of time');
  } catch (statesError) {
    console.error('Could not read the states of a refused state change:', statesError);
  } finally {
    clearTimeout(timer);
  }
  return [];
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let refusal: FieldContext | undefined;
  /**
   * The item a refused state is being moved, so the refusal can be worded
   * against its type's own states (#725). Set only once the item was read.
   */
  let moving:
    | { service: AzureDevOpsService; project: string; workItemType: string; fromState?: string }
    | undefined;
  try {
    const session = await getServerSessionWithToken();

    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    // parseInt would have accepted "123abc" and forwarded 123 to DevOps.
    // Work item ids are positive int32s upstream, so cap accordingly.
    if (!/^[0-9]+$/.test(id)) {
      return NextResponse.json({ error: 'Invalid ticket ID' }, { status: 400 });
    }
    const ticketId = parseWorkItemId(id);
    if (ticketId === null) {
      return NextResponse.json({ error: 'Invalid ticket ID' }, { status: 400 });
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Request body must be JSON' }, { status: 400 });
    }
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }

    const { state, project, additionalFields, ...unknownKeys } = rawBody as Record<string, unknown>;

    // Say what was ignored rather than dropping it silently — a caller sending
    // a key we do not honour should learn that, not assume it took effect.
    const unknown = Object.keys(unknownKeys);
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: `Unexpected field(s) in request body: ${unknown.join(', ')}` },
        { status: 400 }
      );
    }

    if (typeof state !== 'string' || state.trim().length === 0) {
      return NextResponse.json({ error: 'State is required' }, { status: 400 });
    }
    if (state.length > MAX_STATE_LENGTH) {
      return NextResponse.json({ error: 'State is too long' }, { status: 400 });
    }

    // Fields the process requires for this transition (#651). Validated here
    // rather than trusted: the values are written straight into a work item,
    // so the keys must look like field reference names and nothing may set a
    // field this route is responsible for. `System.State` is the obvious one
    // -- accepting it would let a caller move the ticket somewhere other than
    // the state it asked for, and past the notification below, which reads the
    // state it believes it set.
    const parsedFields = parseAdditionalFields(additionalFields, RESERVED_FIELDS);
    if ('error' in parsedFields) {
      return NextResponse.json({ error: parsedFields.error }, { status: 400 });
    }
    const extraFields = parsedFields.fields;

    // `project` is an optional hint that skips the cross-project scan. A blank
    // value is treated as absent rather than rejected: callers read it off a
    // work item whose project can legitimately be empty, and the scan below is
    // a correct fallback for exactly that case.
    if (project !== undefined && typeof project !== 'string') {
      return NextResponse.json({ error: 'project must be a string' }, { status: 400 });
    }
    // Trim before use: the value goes into the DevOps URL, and " Team A "
    // and "Team A" are not the same project identifier upstream.
    const trimmedProject = typeof project === 'string' ? project.trim() : '';
    if (trimmedProject.length > MAX_PROJECT_LENGTH) {
      return NextResponse.json({ error: 'project is too long' }, { status: 400 });
    }
    const projectHint = trimmedProject || undefined;

    const organization = request.headers.get('x-devops-org') || undefined;
    const devopsService = new AzureDevOpsService(session.accessToken, organization);

    debugLog('[state PATCH] incoming', {
      ticketId,
      state,
      project: projectHint,
      organization,
    });

    // If project is provided in the body, use it directly
    if (projectHint) {
      // Snapshot the old state first: the customer is only told when it moved.
      let oldState: string | undefined;
      try {
        const existing = await devopsService.getWorkItem(projectHint, ticketId);
        oldState = existing?.fields?.['System.State'];
        const workItemType = existing?.fields?.['System.WorkItemType'];
        if (typeof workItemType === 'string' && workItemType) {
          moving = {
            service: devopsService,
            project: projectHint,
            workItemType,
            fromState: oldState,
          };
        }
        if (organization && typeof workItemType === 'string' && workItemType) {
          refusal = {
            accessToken: session.accessToken,
            organization,
            project: projectHint,
            workItemType,
          };
        }
      } catch {
        // Continue without it. The update still goes ahead; the customer is
        // not mailed, because a move from an unknown state would be a guess.
      }

      const updatedWorkItem = await devopsService.updateTicketState(
        projectHint,
        ticketId,
        state,
        extraFields
      );
      notifyStateChange(updatedWorkItem, ticketId, oldState, state);
      const ticket = workItemToTicket(updatedWorkItem);
      return NextResponse.json({ ticket });
    }

    // Fallback: search all projects to find the ticket
    const projects = await devopsService.getProjects();

    for (const project of projects) {
      let workItem;
      try {
        workItem = await devopsService.getWorkItem(project.name, ticketId);
      } catch (lookupError) {
        // Only a genuine 404 means "not in this project" — 401/429/5xx are
        // real failures and must not be reported as a missing ticket. The
        // update below never falls through here either, or a rejected
        // transition would surface as "Ticket not found" (issue #391).
        if (lookupError instanceof DevOpsApiError && lookupError.status === 404) continue;
        throw lookupError;
      }
      if (!workItem) continue;

      const oldState: string | undefined = workItem.fields?.['System.State'] || undefined;
      const workItemType = workItem.fields?.['System.WorkItemType'];
      if (typeof workItemType === 'string' && workItemType) {
        moving = {
          service: devopsService,
          project: project.name,
          workItemType,
          fromState: oldState,
        };
      }
      if (organization && typeof workItemType === 'string' && workItemType) {
        refusal = {
          accessToken: session.accessToken,
          organization,
          project: project.name,
          workItemType,
        };
      }

      const updatedWorkItem = await devopsService.updateTicketState(
        project.name,
        ticketId,
        state,
        extraFields
      );

      notifyStateChange(updatedWorkItem, ticketId, oldState, state);

      const ticket = workItemToTicket(updatedWorkItem, {
        id: project.id,
        name: project.name,
        devOpsProject: project.name,
        devOpsOrg: organization || '',
        tags: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      return NextResponse.json({ ticket });
    }

    return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
  } catch (error) {
    console.error('Error updating ticket state:', error);
    // Pass through the upstream message for blocked state transitions and
    // similar workflow errors — collapsing everything to a generic 500
    // means the UI can't tell the user *why* the drag failed (issue #391).
    if (error instanceof DevOpsApiError) {
      // 400/409 are workflow rejections; 401/403/404 are auth, permission and
      // missing-item failures the client can act on — anything else is genuinely
      // ours to own, so it stays a 500.
      const passThrough = [400, 401, 403, 404, 409];
      const status = passThrough.includes(error.status) ? error.status : 500;
      // DevOps refused the state as a value: either the type has no such
      // state or a rule forbids it from here. Its states say which -- one read,
      // only on this path (#725).
      if (error instanceof StateValueRefusedError) {
        // The same refusal can also name required fields left empty. They go
        // back as they did before #725, so the dialog can still ask for them.
        const [states, missingFields] = await Promise.all([
          moving
            ? typeStatesWithin(moving.service, moving.project, moving.workItemType)
            : Promise.resolve([]),
          error.status === 400
            ? describeMissingFields(error.missingFields, refusal, RESERVED_FIELDS)
            : Promise.resolve([]),
        ]);
        const message = describeStateRefusal(
          error,
          moving?.workItemType ?? '',
          moving?.fromState,
          states
        );
        if (missingFields.length > 0) {
          return NextResponse.json(
            { error: message, missingFields, project: refusal?.project },
            { status }
          );
        }
        return NextResponse.json({ error: message }, { status });
      }
      // A rule that wanted fields filled in names them. Hand them back so the
      // board can ask for them -- the rules lookup before the drag fails open
      // when the user may not read process rules, and this is then the only
      // place the answer comes from (#663).
      const missingFields =
        error.status === 400
          ? await describeMissingFields(error.missingFields, refusal, RESERVED_FIELDS)
          : [];
      if (missingFields.length > 0) {
        // The project the item was found in, so a card that came without one
        // can still list the people a field wants.
        return NextResponse.json(
          { error: error.message, missingFields, project: refusal?.project },
          { status }
        );
      }
      return NextResponse.json({ error: error.message }, { status });
    }
    return NextResponse.json({ error: 'Failed to update ticket state' }, { status: 500 });
  }
}
