import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { parseWorkItemId } from '@/lib/work-item-id';
import { describeFields } from '@/lib/describe-fields';
import {
  fieldHasValue,
  requiredFieldsForTransition,
  suggestedFieldsForTransition,
  type ProcessRule,
} from '@/lib/state-transition-rules';
import { missingFieldsFromRuleError } from '@/lib/rule-validation';

/**
 * GET /api/devops/tickets/[id]/state-requirements?to=Todo&project=...
 *
 * What a state change will require before it is offered (#651). A process can
 * make a field required only on certain transitions -- "any state other than
 * New requires Approved By and Approved Date" -- and ZapDesk sent only the
 * state, so the rule rejected the update and the ticket stayed put.
 *
 * `required-fields` cannot answer this: it reads the work item type's
 * unconditional `required`/`alwaysRequired` flags, and a transition rule is
 * in neither.
 *
 * Answers `{ fields: [...] }`, empty when the transition needs nothing extra.
 * A field marked `optional` comes from a "make required" rule that has been
 * switched off: it is offered, and the move may go ahead without it.
 * `{ unavailable: true }` means the process rules could not be read -- they
 * need a permission an ordinary user may not have -- in which case the caller
 * should go ahead and let the server's own error speak, rather than block a
 * transition that may well be allowed.
 */
/**
 * How long each lookup here may take. The dialog waits on this answer before
 * it will offer the transition, so an upstream call that never returns would
 * leave the user looking at a dropdown that does nothing. `devops.ts` bounds
 * its own calls the same way (raised in review on #652).
 */
const UPSTREAM_TIMEOUT_MS = 10_000;

/** A GET that cannot hang, so the fallbacks below are reached in bounded time. */
function bounded(url: string, headers: HeadersInit): Promise<Response> {
  return fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getServerSessionWithToken();
    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const ticketId = parseWorkItemId(id);
    if (ticketId === null) {
      return NextResponse.json({ error: 'Invalid ticket ID' }, { status: 400 });
    }

    const to = (request.nextUrl.searchParams.get('to') || '').trim();
    if (!to) {
      return NextResponse.json({ error: 'A target state is required' }, { status: 400 });
    }
    const project = (request.nextUrl.searchParams.get('project') || '').trim();
    if (!project) {
      return NextResponse.json({ error: 'A project is required' }, { status: 400 });
    }

    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }
    if (!(await validateOrganizationAccess(session.accessToken, organization))) {
      return NextResponse.json({ error: 'Access denied to the organization' }, { status: 403 });
    }

    const authHeaders = {
      Authorization: `Bearer ${session.accessToken}`,
      'Content-Type': 'application/json',
    };
    const org = encodeURIComponent(organization);
    const proj = encodeURIComponent(project);

    // The item itself: the state it is really in, its type, and which of the
    // required fields it already holds. Taking `from` from the server rather
    // than the caller keeps the answer honest if the board is stale.
    const itemResponse = await bounded(
      `https://dev.azure.com/${org}/${proj}/_apis/wit/workitems/${ticketId}?api-version=7.0`,
      authHeaders
    );
    if (!itemResponse.ok) {
      return NextResponse.json({ fields: [], unavailable: true });
    }
    const item = (await itemResponse.json()) as { fields?: Record<string, unknown> };
    const from = String(item.fields?.['System.State'] ?? '');
    const typeName = String(item.fields?.['System.WorkItemType'] ?? '');
    if (!typeName) return NextResponse.json({ fields: [] });
    // Nothing to require of a state the item is already in.
    if (from === to) return NextResponse.json({ fields: [] });

    const hasValue = (field: string) => fieldHasValue(item.fields, field);

    // Two answers, asked at once. The process rules say which fields a
    // transition makes required, and which a switched-off rule only suggests,
    // but reading them needs a permission an ordinary user may not have, and
    // they do not cover a field required on the type itself. DevOps itself
    // answers both by dry-running the move (#776).
    const [rules, dryRun] = await Promise.all([
      // A rules lookup that throws (a timeout, an HTML sign-in page) must not
      // take the dry run's answer down with it
      readTransitionRules(org, proj, typeName, authHeaders).catch(() => null),
      dryRunMove(org, proj, ticketId, to, authHeaders),
    ]);

    const needed = rules ? requiredFieldsForTransition(rules, from, to, hasValue) : [];
    for (const field of dryRun.missing) {
      if (!needed.includes(field) && !hasValue(field)) needed.push(field);
    }
    // DevOps requiring a field outranks a switched-off rule offering it.
    const suggested = (rules ? suggestedFieldsForTransition(rules, from, to, hasValue) : []).filter(
      (field) => !needed.includes(field)
    );
    if (needed.length === 0 && suggested.length === 0) {
      // Known to need nothing when either answer could be read in full.
      return NextResponse.json(
        rules || dryRun.accepted ? { fields: [] } : { fields: [], unavailable: true }
      );
    }

    // Describe each one well enough to draw a control for it: an identity
    // field wants a people picker, a date wants a date input.
    const described = await describeFields([...needed, ...suggested].slice(0, MAX_FIELDS), {
      organization,
      project,
      workItemType: typeName,
      authHeaders,
    });
    const offered = new Set(suggested);
    const fields = described.map((field) =>
      offered.has(field.referenceName) ? { ...field, optional: true } : field
    );

    return NextResponse.json({ fields });
  } catch (error) {
    console.error('Error reading state requirements:', error);
    // Not a failure the caller should be blocked by: let the transition be
    // attempted and report whatever the server says about it.
    return NextResponse.json({ fields: [], unavailable: true });
  }
}

/** More than a dialog could reasonably ask for; the state route takes as many. */
const MAX_FIELDS = 20;

/**
 * The process rules of the item's type, or null when they cannot be read --
 * most likely a permission the user does not have.
 */
async function readTransitionRules(
  org: string,
  proj: string,
  typeName: string,
  authHeaders: Record<string, string>
): Promise<ProcessRule[] | null> {
  // Project -> process. The properties endpoint takes the project's id and
  // answers 400 to its name, so the name has to be resolved first.
  const projectResponse = await bounded(
    `https://dev.azure.com/${org}/_apis/projects/${proj}?api-version=7.0`,
    authHeaders
  );
  if (!projectResponse.ok) return null;
  const projectId = ((await projectResponse.json()) as { id?: string }).id;
  if (!projectId) return null;

  // `System.ProcessTemplateType` is the inherited process. `System.Process
  // Template` names the base template it was derived from ("Scrum"), which
  // is not the process whose rules apply.
  const propsResponse = await bounded(
    `https://dev.azure.com/${org}/_apis/projects/${encodeURIComponent(projectId)}/properties?api-version=7.0-preview.1`,
    authHeaders
  );
  if (!propsResponse.ok) return null;
  const props = (await propsResponse.json()) as {
    value?: { name?: string; value?: string }[];
  };
  const processId = props.value?.find((p) => p.name === 'System.ProcessTemplateType')?.value;
  if (!processId) return null;

  // The rules endpoint takes the type's reference name, while the work item
  // carries its display name.
  const typesResponse = await bounded(
    `https://dev.azure.com/${org}/_apis/work/processes/${processId}/workitemtypes?api-version=7.0`,
    authHeaders
  );
  if (!typesResponse.ok) return null;
  const types = (await typesResponse.json()) as {
    value?: { name?: string; referenceName?: string }[];
  };
  const referenceName = types.value?.find((t) => t.name === typeName)?.referenceName;
  if (!referenceName) return null;

  const rulesResponse = await bounded(
    `https://dev.azure.com/${org}/_apis/work/processes/${processId}/workItemTypes/${encodeURIComponent(referenceName)}/rules?api-version=7.0`,
    authHeaders
  );
  if (!rulesResponse.ok) {
    // Most likely a permission the user does not have.
    return null;
  }
  const rules = (await rulesResponse.json()) as { value?: ProcessRule[] };
  return rules.value ?? [];
}

/**
 * Ask DevOps to check the move without saving it (`validateOnly`), and read
 * which fields it would refuse as empty (#776).
 *
 * This catches what the process rules cannot: a field required on the type
 * itself (Severity, a custom Found By), and any rule at all when the rules
 * could not be read. It needs no permission beyond the one the move itself
 * needs. `accepted` is true when DevOps would take the move as it stands.
 */
async function dryRunMove(
  org: string,
  proj: string,
  ticketId: number,
  to: string,
  authHeaders: Record<string, string>
): Promise<{ accepted: boolean; missing: string[] }> {
  try {
    const response = await fetch(
      `https://dev.azure.com/${org}/${proj}/_apis/wit/workitems/${ticketId}?validateOnly=true&api-version=7.0`,
      {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json-patch+json' },
        body: JSON.stringify([{ op: 'add', path: '/fields/System.State', value: to }]),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }
    );
    if (response.ok) return { accepted: true, missing: [] };
    const body: unknown = await response.json().catch(() => null);
    return { accepted: false, missing: missingFieldsFromRuleError(body) };
  } catch {
    return { accepted: false, missing: [] };
  }
}
