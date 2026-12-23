import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { AzureDevOpsService } from '@/lib/devops';
import { validateOrganizationAccess } from '@/lib/devops-auth';

/**
 * The members of a project's Azure DevOps teams, for the Team card on the
 * project page (#282). Unlike `/members`, which lists everyone licensed in the
 * organisation for assignee pickers, this is only the people on the project.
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
    if (!(await validateOrganizationAccess(session.accessToken, organization))) {
      return NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      );
    }

    const { project } = await params;
    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    // Strict: a failed teams or members request is an error the card shows,
    // not an empty or partial team.
    const members = await devopsService.getTeamMembers(project, { strict: true });
    members.sort((a, b) => a.displayName.localeCompare(b.displayName));

    return NextResponse.json({ members, total: members.length });
  } catch (error) {
    console.error('Error fetching project team:', error);
    return NextResponse.json({ error: 'Failed to fetch project team' }, { status: 500 });
  }
}
