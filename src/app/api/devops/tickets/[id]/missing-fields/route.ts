import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { parseWorkItemId } from '@/lib/work-item-id';
import { missingFieldsFromRuleError } from '@/lib/rule-validation';
import { describeMissingFields, EDIT_RESERVED_FIELDS } from '@/lib/required-field-values';

/**
 * GET /api/devops/tickets/[id]/missing-fields?project=...
 *
 * The required fields a work item is missing as it stands (#781).
 *
 * A process can make a field required on the type itself: a Bug's Severity,
 * a custom Found By. DevOps checks every save against the whole item, so a
 * Bug created without one refuses every change afterwards -- a resolution, a
 * description -- with a rule error that names a field the user never touched.
 * The edit form asks for these up front instead.
 *
 * Answered by DevOps itself: the item's title is written back unchanged with
 * `validateOnly`, which saves nothing and reports every rule the item breaks.
 *
 * Answers `{ fields: [...] }`, empty when the item would save as it is, or
 * when the check could not be made: this only helps the user, and a failed
 * check must not stand in the way of an edit that may well be allowed.
 */

/** The edit form waits on nothing here, but an answer that never comes helps no one. */
const UPSTREAM_TIMEOUT_MS = 10_000;
/** Azure DevOps caps project names at 64 characters. */
const MAX_PROJECT_LENGTH = 64;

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

    const unknown = [...request.nextUrl.searchParams.keys()].filter((key) => key !== 'project');
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: `Unexpected query parameter(s): ${unknown.join(', ')}` },
        { status: 400 }
      );
    }
    const project = (request.nextUrl.searchParams.get('project') || '').trim();
    if (!project) {
      return NextResponse.json({ error: 'A project is required' }, { status: 400 });
    }
    if (project.length > MAX_PROJECT_LENGTH) {
      return NextResponse.json({ error: 'project is too long' }, { status: 400 });
    }

    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }
    if (
      !(await validateOrganizationAccess(
        session.accessToken,
        organization,
        AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      ))
    ) {
      return NextResponse.json({ error: 'Access denied to the organization' }, { status: 403 });
    }

    const authHeaders = {
      Authorization: `Bearer ${session.accessToken}`,
      'Content-Type': 'application/json',
    };
    const base = `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_apis/wit/workitems/${ticketId}`;

    const itemResponse = await fetch(`${base}?api-version=7.0`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!itemResponse.ok) return NextResponse.json({ fields: [] });
    const item = (await itemResponse.json()) as { fields?: Record<string, unknown> };
    const title = item.fields?.['System.Title'];
    const workItemType = item.fields?.['System.WorkItemType'];
    if (typeof title !== 'string' || typeof workItemType !== 'string' || !workItemType) {
      return NextResponse.json({ fields: [] });
    }

    const dryRun = await fetch(`${base}?validateOnly=true&api-version=7.0`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json-patch+json' },
      body: JSON.stringify([{ op: 'add', path: '/fields/System.Title', value: title }]),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (dryRun.ok) return NextResponse.json({ fields: [] });

    const missing = missingFieldsFromRuleError(await dryRun.json().catch(() => null));
    const fields = await describeMissingFields(
      missing,
      { accessToken: session.accessToken, organization, project, workItemType },
      EDIT_RESERVED_FIELDS
    );
    return NextResponse.json({ fields });
  } catch (error) {
    console.error('Error checking a work item for missing required fields:', error);
    return NextResponse.json({ fields: [] });
  }
}
