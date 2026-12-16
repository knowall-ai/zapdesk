import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import { collectOpenPullRequests, countOpenPullRequests } from '@/lib/open-pull-requests';

/**
 * Every open pull request the user can see, from Azure DevOps and from the
 * GitHub repositories mapped to their projects, with each one's reviewers and
 * what it needs from the signed-in person. For the Pull requests page and the
 * Projects page's counts.
 *
 * `?sources=devops` or `?sources=github` follows the header toggle; anything
 * else is both. `?counts=1` answers only how many are open per project, which
 * is all the Projects page needs, and costs far fewer GitHub requests.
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

    // Before the access check, which reads from Azure DevOps.
    const params = new URL(request.url).searchParams;
    const invalid = invalidQuery(params);
    if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });

    const hasAccess = await validateOrganizationAccess(session.accessToken, organization);
    if (!hasAccess) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    const sources = params.get('sources');
    if (params.get('counts') === '1') {
      return NextResponse.json(
        await countOpenPullRequests(devopsService, organization, session, sources)
      );
    }
    const response = await collectOpenPullRequests(
      devopsService,
      organization,
      session,
      { email: session.user?.email },
      sources
    );
    return NextResponse.json(response);
  } catch (error) {
    console.error('Error fetching open pull requests:', error);
    return NextResponse.json({ error: 'Failed to fetch pull requests' }, { status: 500 });
  }
}

const SOURCES = ['both', 'devops', 'github'];

/** What is wrong with the query, or null. Only `sources` and `counts=1` are understood. */
function invalidQuery(params: URLSearchParams): string | null {
  for (const key of new Set(params.keys())) {
    if (key !== 'sources' && key !== 'counts') return `Unknown parameter: ${key}`;
    if (params.getAll(key).length > 1) return `${key} given more than once`;
  }
  const sources = params.get('sources');
  if (sources !== null && !SOURCES.includes(sources)) {
    return `sources must be one of: ${SOURCES.join(', ')}`;
  }
  const counts = params.get('counts');
  if (counts !== null && counts !== '1') return 'counts must be 1';
  return null;
}
