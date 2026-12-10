import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import { getProjectGitHubRepos } from '@/lib/project-github-repos';

/**
 * GET: the GitHub repositories mapped to each Azure DevOps project the user
 * can see in the organization in `x-devops-org`, for the Projects page.
 */
export async function GET(request: NextRequest) {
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
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    return NextResponse.json(
      await getProjectGitHubRepos(devopsService, organization, session.accessToken)
    );
  } catch (error) {
    console.error('Error fetching project GitHub repositories:', error);
    return NextResponse.json({ error: 'Failed to fetch GitHub repositories' }, { status: 500 });
  }
}
