import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { AzureDevOpsService } from '@/lib/devops';
import { validateOrganizationAccess } from '@/lib/devops-auth';

/**
 * The work items one person is assigned in a project, with the hours they
 * logged, for the Team card on the project page (#282).
 * Query: `assignee` — the person's unique name (email), required.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ project: string }> }
) {
  try {
    const session = await getServerSessionWithToken();
    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }

    const assignee = request.nextUrl.searchParams.get('assignee')?.trim();
    if (!assignee) {
      return NextResponse.json({ error: 'Assignee parameter is required' }, { status: 400 });
    }

    if (!(await validateOrganizationAccess(session.accessToken, organization))) {
      return NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      );
    }

    const { project } = await params;
    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    const { workItems, truncated } = await devopsService.getProjectWorkItemsAssignedTo(
      project,
      assignee
    );

    return NextResponse.json({ workItems, total: workItems.length, truncated });
  } catch (error) {
    console.error('Error fetching assigned work items:', error);
    return NextResponse.json({ error: 'Failed to fetch assigned work items' }, { status: 500 });
  }
}
