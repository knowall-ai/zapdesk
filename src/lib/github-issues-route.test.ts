import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { clearGitHubIssuesCache } from './github-issues';

// Route-level coverage for GET /api/github/issues and /api/github/status
// (#447). DevOps is mocked at the service boundary and GitHub at fetch; the
// mapping, conversion and view filtering in between are real.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {}, getGraphToken: async () => null }));

const validateOrganizationAccess = vi.fn();
vi.mock('@/lib/devops-auth', () => ({
  validateOrganizationAccess: (...args: unknown[]) => validateOrganizationAccess(...args),
}));

const getProjects = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      getProjects = getProjects;
    },
  };
});

const fetchMock = vi.fn();

// Labelled `ticket`, because the Tickets views only carry support tickets
// (#568). An issue without it belongs on the Kanban board, not here.
const gitHubIssue = (
  id: number,
  state: 'open' | 'closed',
  repo: string,
  labels: string[] = ['ticket']
) => ({
  id,
  number: id,
  title: `Issue ${id}`,
  state,
  html_url: `https://github.com/${repo}/issues/${id}`,
  user: { id: 1, login: 'dana' },
  assignees: [],
  labels,
  created_at: '2026-10-01T09:00:00Z',
  updated_at: new Date().toISOString(),
  closed_at: state === 'closed' ? new Date().toISOString() : null,
});

/** Each repository answers one open and one closed issue, or a failure status. */
function gitHub(repos: Record<string, 'ok' | number>) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    const repo = url.pathname.replace('/repos/', '').replace('/issues', '');
    const answer = repos[repo];
    if (answer === undefined) return new Response('Not Found', { status: 404 });
    if (answer !== 'ok') return new Response('nope', { status: answer });
    const state = url.searchParams.get('state') as 'open' | 'closed';
    return Response.json([gitHubIssue(state === 'open' ? 1 : 2, state, repo)]);
  });
}

const getIssues = async (params: Record<string, string> = {}, org: string | null = 'KnowAll') => {
  const { GET } = await import('@/app/api/github/issues/route');
  const url = new URL('https://zapdesk.test/api/github/issues');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (org) headers['x-devops-org'] = org;
  const response = await GET(new NextRequest(url, { headers }));
  return { status: response.status, body: await response.json() };
};

describe('GitHub issue routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubIssuesCache();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('GITHUB_TOKEN', 'secret-token');
    // A plain project name in the mapping applies to the default organisation
    vi.stubEnv('AZURE_DEVOPS_ORG', 'KnowAll');
    vi.stubEnv(
      'GITHUB_PROJECT_REPOS',
      JSON.stringify({ Internal: ['acme/portal'], Confidential: ['acme/secret'] })
    );
    getServerSession.mockResolvedValue({ accessToken: 'token', user: { email: 'me' } });
    validateOrganizationAccess.mockResolvedValue(true);
    getProjects.mockResolvedValue([{ id: 'p1', name: 'Internal' }]);
    gitHub({ 'acme/portal': 'ok', 'acme/secret': 'ok' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('GET /api/github/issues', () => {
    it('returns 401 without a session token', async () => {
      getServerSession.mockResolvedValue(null);
      const { status } = await getIssues();
      expect(status).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers "not configured" without calling GitHub when no token is set', async () => {
      vi.stubEnv('GITHUB_TOKEN', '');
      const { status, body } = await getIssues();
      expect(status).toBe(200);
      expect(body).toEqual({
        configured: false,
        tickets: [],
        total: 0,
        failedRepos: [],
        truncatedRepos: [],
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 400 without an organization', async () => {
      const { status } = await getIssues({}, null);
      expect(status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 403 for an organization the user cannot access', async () => {
      validateOrganizationAccess.mockResolvedValue(false);
      const { status } = await getIssues();
      expect(status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not read the server mapping for a project of the same name in another organisation (#771)', async () => {
      const { status, body } = await getIssues({}, 'Fabrikam');

      expect(status).toBe(200);
      expect(body.total).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads an entry named for another organisation there (#771)', async () => {
      vi.stubEnv('GITHUB_PROJECT_REPOS', JSON.stringify({ 'Fabrikam/Internal': ['acme/portal'] }));
      const { body } = await getIssues({}, 'Fabrikam');
      expect(body.total).toBe(1);
      expect(body.tickets[0]).toMatchObject({ sourceRef: 'acme/portal#1', project: 'Internal' });
    });

    it('returns open issues as tickets for the default view', async () => {
      const { status, body } = await getIssues();

      expect(status).toBe(200);
      expect(body.configured).toBe(true);
      expect(body.total).toBe(1);
      expect(body.tickets[0]).toMatchObject({
        source: 'github',
        sourceRef: 'acme/portal#1',
        // Open, unassigned and unlabelled: raised, not yet triaged (#567).
        status: 'New',
        project: 'Internal',
      });
    });

    it('leaves out issues that are not support tickets', async () => {
      // The Tickets tab filled up with feature work and tech debt from every
      // mapped repository, and the real tickets were buried (#568).
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (!url.pathname.startsWith('/repos/acme/portal')) return Response.json([]);
        return Response.json(
          url.search.includes('state=open')
            ? [
                gitHubIssue(1, 'open', 'acme/portal', ['ticket']),
                gitHubIssue(2, 'open', 'acme/portal', ['enhancement']),
                gitHubIssue(3, 'open', 'acme/portal', []),
              ]
            : []
        );
      });

      const { body } = await getIssues();

      expect(body.tickets.map((t: { sourceRef: string }) => t.sourceRef)).toEqual([
        'acme/portal#1',
      ]);
      expect(body.total).toBe(1);
      // Counted before the label filter, so the page can tell the cases apart (#607)
      expect(body).toMatchObject({ ticketLabel: 'ticket', fetchedCount: 3, labelledCount: 1 });
    });

    it('reports issues read but none labelled, naming the label (#607)', async () => {
      vi.stubEnv('GITHUB_TICKET_LABEL', 'Support');
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (!url.pathname.startsWith('/repos/acme/portal')) return Response.json([]);
        return Response.json(
          url.search.includes('state=open')
            ? [
                gitHubIssue(1, 'open', 'acme/portal', ['ticket']),
                gitHubIssue(2, 'open', 'acme/portal', []),
              ]
            : []
        );
      });

      const { body } = await getIssues();

      expect(body.tickets).toEqual([]);
      expect(body).toMatchObject({ ticketLabel: 'support', fetchedCount: 2, labelledCount: 0 });
    });

    it('reports no issues at all as none read, not none labelled', async () => {
      fetchMock.mockImplementation(async () => Response.json([]));
      const { body } = await getIssues();
      expect(body).toMatchObject({ fetchedCount: 0, labelledCount: 0, failedRepos: [] });
    });

    // The issues are read with the server's token, so this is the access check.
    it('leaves out repositories mapped to projects the user cannot see', async () => {
      const { body } = await getIssues({ view: 'recently-updated' });

      expect(body.tickets.length).toBeGreaterThan(0);
      expect(body.tickets.every((t: { project: string }) => t.project === 'Internal')).toBe(true);
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes('acme/secret'))).toBe(false);
    });

    it('applies the view: recently solved returns the closed issue', async () => {
      const { body } = await getIssues({ view: 'recently-solved' });
      expect(body.tickets.map((t: { status: string }) => t.status)).toEqual(['Closed']);
    });

    // #705: the Closed view lists closed issues however old, so it alone
    // reads closed issues with no `since` bound.
    it('reads every closed issue for the closed view, and only for it', async () => {
      const closedReads = () =>
        fetchMock.mock.calls
          .map(([url]) => new URL(String(url)))
          .filter((u) => u.searchParams.get('state') === 'closed');

      const { body } = await getIssues({ view: 'closed' });
      expect(body.tickets.map((t: { status: string }) => t.status)).toEqual(['Closed']);
      expect(closedReads().length).toBeGreaterThan(0);
      expect(closedReads().every((u) => !u.searchParams.has('since'))).toBe(true);

      fetchMock.mockClear();
      await getIssues({ view: 'recently-solved' });
      expect(closedReads().length).toBeGreaterThan(0);
      expect(closedReads().every((u) => u.searchParams.has('since'))).toBe(true);
    });

    // #708: closed issues without the ticket label never reach the Tickets tab,
    // so only labelled ones are read. Open issues are still read in full, so
    // the "none carries the label" notice keeps working (#607).
    it('reads only labelled closed issues, and every open one', async () => {
      await getIssues({ view: 'closed' });
      const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
      const closed = urls.filter((u) => u.searchParams.get('state') === 'closed');
      const open = urls.filter((u) => u.searchParams.get('state') === 'open');
      expect(closed.length).toBeGreaterThan(0);
      expect(closed.every((u) => u.searchParams.get('labels') === 'ticket')).toBe(true);
      expect(open.length).toBeGreaterThan(0);
      expect(open.every((u) => !u.searchParams.has('labels'))).toBe(true);
    });

    it('returns nothing for the removed view', async () => {
      const { body } = await getIssues({ view: 'removed' });
      expect(body.tickets).toEqual([]);
    });

    it('reports a repository that failed and still succeeds', async () => {
      gitHub({ 'acme/portal': 500 });
      const { status, body } = await getIssues();
      expect(status).toBe(200);
      expect(body.tickets).toEqual([]);
      expect(body.failedRepos).toEqual(['acme/portal']);
      // Nothing was read, so nothing may be blamed on the label
      expect(body.fetchedCount).toBe(0);
      expect(body.truncatedRepos).toEqual([]);
    });

    // An organization past the page cap loses its quieter repositories with
    // no error. The response says so, so the page can tell the user (#621).
    it('reports an organization mapping that was read only in part', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('GITHUB_PROJECT_REPOS', JSON.stringify({ Internal: ['acme/*'] }));
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (url.pathname !== '/orgs/acme/issues') return new Response('Not Found', { status: 404 });
        // Every open page is full, so the cap is reached
        if (url.searchParams.get('state') === 'closed') return Response.json([]);
        const page = Number(url.searchParams.get('page'));
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            ...gitHubIssue(page * 1000 + i, 'open', 'acme/portal'),
            repository: { full_name: 'acme/portal' },
          }))
        );
      });

      const { status, body } = await getIssues();

      expect(status).toBe(200);
      expect(body.failedRepos).toEqual([]);
      expect(body.truncatedRepos).toEqual(['acme/*']);
    });

    it('returns 500 when the project list cannot be read', async () => {
      getProjects.mockRejectedValue(new Error('DevOps down'));
      const { status } = await getIssues();
      expect(status).toBe(500);
    });
  });

  describe('GET /api/github/status', () => {
    const getStatus = async () => {
      const { GET } = await import('@/app/api/github/status/route');
      const response = await GET();
      return { status: response.status, body: await response.json() };
    };

    it('returns 401 without a session token', async () => {
      getServerSession.mockResolvedValue(null);
      expect((await getStatus()).status).toBe(401);
    });

    it('reports whether GitHub issues are set up', async () => {
      expect((await getStatus()).body).toEqual({ configured: true, app: false });
      vi.stubEnv('GITHUB_PROJECT_REPOS', '');
      expect((await getStatus()).body).toEqual({ configured: false, app: false });
    });
  });
});
