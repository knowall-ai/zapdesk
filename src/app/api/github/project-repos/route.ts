import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import {
  getProjectGitHubRepos,
  PROJECT_REPOS_TIMEOUT_MS,
  ProjectReposTimeoutError,
  stopIfPast,
  withDeadline,
} from '@/lib/project-github-repos';

/** The answer depends on who is signed in: no browser or proxy may keep a copy. */
const NO_STORE = { 'Cache-Control': 'no-store' };

const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

/**
 * GET: the GitHub repositories mapped to each Azure DevOps project the user
 * can see in the organization in `x-devops-org`, for the Projects page. It
 * takes no query parameters.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSessionWithToken();
    if (!session?.accessToken) return reply({ error: 'Unauthorized' }, 401);

    const organization = request.headers.get('x-devops-org');
    if (!organization) return reply({ error: 'No organization specified' }, 400);

    // Before the access check, which reads from Azure DevOps.
    const unknown = [...new URL(request.url).searchParams.keys()][0];
    if (unknown !== undefined) return reply({ error: `Unknown parameter: ${unknown}` }, 400);

    const accessToken = session.accessToken;
    // One deadline for the access check and the lookup together: at the
    // deadline the access reads are cancelled, and a lookup not yet started
    // never starts.
    const found = await withDeadline(async (signal) => {
      if (!(await validateOrganizationAccess(accessToken, organization, signal))) return null;
      stopIfPast(signal);
      const devopsService = new AzureDevOpsService(accessToken, organization);
      return getProjectGitHubRepos(
        devopsService,
        organization,
        accessToken,
        PROJECT_REPOS_TIMEOUT_MS,
        signal
      );
    }, PROJECT_REPOS_TIMEOUT_MS);
    if (!found) return reply({ error: 'Access denied' }, 403);
    return reply(found);
  } catch (error) {
    if (error instanceof ProjectReposTimeoutError) {
      console.error('Timed out fetching project GitHub repositories');
      return reply({ error: 'Timed out fetching GitHub repositories' }, 504);
    }
    console.error('Error fetching project GitHub repositories:', error);
    return reply({ error: 'Failed to fetch GitHub repositories' }, 500);
  }
}
