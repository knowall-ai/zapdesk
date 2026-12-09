import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { generateKeyPairSync } from 'crypto';
import { clearGitHubAppCaches, signConnectState, verifyInstallationGrant } from './github-app';

// Route-level coverage for /api/github/setup (#457): an installation is only
// linked to a project when the state, the GitHub user and Azure DevOps all
// agree. GitHub and DevOps are mocked at fetch.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** GitHub says the user can reach these installations; DevOps answers `devOpsStatus`. */
/**
 * GitHub says the user can reach these installations, each on its own
 * organisation (account id = installation id × 10), and administers those in `owned`.
 * DevOps answers `devOpsStatus`.
 */
function world(reachable: number[], devOpsStatus = 200, owned: number[] = reachable) {
  fetchMock.mockImplementation(async (url, init) => {
    if (url.includes('/login/oauth/access_token')) return Response.json({ access_token: 'user' });
    // Each installation has one repository; the user administers it when owned
    const mine = /\/user\/installations\/(\d+)\/repositories/.exec(url);
    if (mine) {
      const id = Number(mine[1]);
      return Response.json({
        repositories: [{ id: id * 100, permissions: { admin: owned.includes(id) } }],
      });
    }
    if (url.includes('/user/installations')) {
      return Response.json({
        installations: reachable.map((id) => ({
          id,
          account: { id: id * 10, login: `org-${id}`, type: 'Organization' },
        })),
      });
    }
    if (url.includes('/access_tokens') && init?.method === 'POST') {
      return Response.json({ token: 'inst', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (url.includes('/installation/repositories')) return Response.json({ total_count: 1 });
    if (url.includes('/app/installations/')) {
      return Response.json({ id: 12, account: { login: 'acme-gh' }, repository_selection: 'all' });
    }
    if (url.includes('/properties')) return new Response('{}', { status: devOpsStatus });
    return new Response('{}', { status: 404 });
  });
}

const setup = async (params: Record<string, string>) => {
  const { GET } = await import('@/app/api/github/setup/route');
  const url = new URL('https://zapdesk.test/api/github/setup');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await GET(new NextRequest(url));
  return new URL(response.headers.get('location') || '').searchParams.get('github');
};

const devOpsWrites = () =>
  fetchMock.mock.calls.filter(
    ([url, init]) => url.includes('/properties') && init?.method === 'PATCH'
  );

describe('GET /api/github/setup', () => {
  let state: string;

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
    vi.stubEnv('NEXTAUTH_URL', 'https://zapdesk.test');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv(
      'GITHUB_APP_PRIVATE_KEY',
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    );
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    getServerSession.mockResolvedValue({ accessToken: 'devops-token', user: { id: 'u1' } });
    state = signConnectState({ org: 'acme', projectId: 'p1', user: 'u1' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('links an installation the user can reach', async () => {
    world([12]);
    expect(await setup({ state, installation_id: '12', code: 'c', setup_action: 'install' })).toBe(
      'connected'
    );
    expect(devOpsWrites()).toHaveLength(1);
  });

  it('keeps the ticked repositories when the project connects the same installation again', async () => {
    world([12]);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/properties') && init?.method !== 'PATCH') {
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({
                installationId: 12,
                account: 'acme-gh',
                repos: ['acme-gh/api'],
              }),
            },
          ],
        });
      }
      return base(url, init);
    });

    expect(await setup({ state, installation_id: '12', code: 'c' })).toBe('connected');
    const [[, init]] = devOpsWrites();
    const [operation] = JSON.parse(String(init?.body));
    expect(JSON.parse(operation.value).repos).toEqual(['acme-gh/api']);
  });

  it('refuses an installation id the user cannot reach', async () => {
    world([7]);
    expect(await setup({ state, installation_id: '12', code: 'c' })).toBe('forbidden');
    expect(devOpsWrites()).toHaveLength(0);
  });

  it('refuses a state started by someone else', async () => {
    world([12]);
    const theirs = signConnectState({ org: 'acme', projectId: 'p1', user: 'someone-else' });
    const response = await setup({ state: theirs, installation_id: '12', code: 'c' });
    expect(response).toBe('expired');
    expect(devOpsWrites()).toHaveLength(0);
  });

  it('reports when Azure DevOps will not let the user edit the project', async () => {
    world([12], 403);
    expect(await setup({ state, installation_id: '12', code: 'c' })).toBe('forbidden');
  });

  it('from Settings → GitHub, saves nothing yet and returns a grant to the settings page', async () => {
    world([12]);
    const fromAdmin = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
    });
    const { GET } = await import('@/app/api/github/setup/route');
    const url = new URL('https://zapdesk.test/api/github/setup');
    url.searchParams.set('state', fromAdmin);
    url.searchParams.set('installation_id', '12');
    url.searchParams.set('code', 'c');
    const response = await GET(new NextRequest(url));

    const location = new URL(response.headers.get('location') || '');
    expect(location.pathname).toBe('/setting');
    expect(location.searchParams.get('github')).toBe('connected');
    expect(devOpsWrites()).toHaveLength(0);

    // The grant is for this user and DevOps organization only
    const grant = location.searchParams.get('grant');
    expect(verifyInstallationGrant(grant, { org: 'acme', user: 'u1' })?.installationIds).toEqual([
      12,
    ]);
    expect(verifyInstallationGrant(grant, { org: 'acme', user: 'u2' })).toBeNull();
    expect(verifyInstallationGrant(grant, { org: 'other', user: 'u1' })).toBeNull();
  });

  it('after "Connect my GitHub account", grants only the organisations the user administers', async () => {
    // 34 is reachable (the user sees one of its repositories) but not administered
    world([12, 34], 200, [12]);
    const fromAdmin = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
    });
    const { GET } = await import('@/app/api/github/setup/route');
    const url = new URL('https://zapdesk.test/api/github/setup');
    url.searchParams.set('state', fromAdmin);
    url.searchParams.set('code', 'c');
    const location = new URL((await GET(new NextRequest(url))).headers.get('location') || '');

    expect(location.searchParams.get('github')).toBe('signed-in');
    const grant = location.searchParams.get('grant');
    expect(verifyInstallationGrant(grant, { org: 'acme', user: 'u1' })?.installationIds).toEqual([
      12,
    ]);
    expect(devOpsWrites()).toHaveLength(0);
  });

  it('signs in even when the app is on no organisation yet', async () => {
    world([]);
    const fromSettings = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
    });
    expect(await setup({ state: fromSettings, code: 'c' })).toBe('signed-in');
    expect(devOpsWrites()).toHaveLength(0);
  });

  it('from Settings → GitHub, refuses an installation the user cannot reach', async () => {
    world([7]);
    const fromAdmin = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
    });
    expect(await setup({ state: fromAdmin, installation_id: '12', code: 'c' })).toBe('forbidden');
  });

  it('refuses an installation id in the URL that the user does not administer', async () => {
    // 12 is reachable, but the user only sees its repository
    world([12], 200, []);
    const fromSettings = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
    });
    expect(await setup({ state: fromSettings, installation_id: '12', code: 'c' })).toBe(
      'forbidden'
    );
    expect(await setup({ state: fromSettings, installation_id: '0x0c', code: 'c' })).toBe('failed');
  });

  it('only Settings → GitHub may leave the project out', async () => {
    world([12]);
    const noProject = signConnectState({ org: 'acme', projectId: '', user: 'u1' });
    expect(await setup({ state: noProject, installation_id: '12', code: 'c' })).toBe('expired');
    expect(devOpsWrites()).toHaveLength(0);
  });

  it('needs the GitHub code', async () => {
    world([12]);
    expect(await setup({ state, installation_id: '12' })).toBe('failed');
    expect(devOpsWrites()).toHaveLength(0);
  });
});

vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: async () => true }));

describe('connect and setup with more than one App', () => {
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
    vi.stubEnv('NEXTAUTH_URL', 'https://zapdesk.test');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', pem);
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    vi.stubEnv(
      'GITHUB_APPS',
      JSON.stringify([
        {
          appId: '2',
          privateKey: pem,
          slug: 'zapdesk-fabrikam',
          clientId: 'cid2',
          clientSecret: 'csecret2',
        },
      ])
    );
    getServerSession.mockResolvedValue({ accessToken: 'devops-token', user: { id: 'u1' } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const connect = async (query: string) => {
    const { GET } = await import('@/app/api/github/connect/route');
    return GET(new NextRequest(`https://zapdesk.test/api/github/connect?${query}`));
  };

  it('sends the admin to the chosen App on GitHub, and keeps it in the state', async () => {
    const response = await connect('org=acme&from=settings&app=2');
    const location = new URL(response.headers.get('location') || '');
    expect(location.pathname).toBe('/apps/zapdesk-fabrikam/installations/new');
    const { verifyConnectState } = await import('./github-app');
    expect(verifyConnectState(location.searchParams.get('state'))?.appId).toBe('2');

    const signIn = await connect('org=acme&from=settings&action=signin&app=2');
    expect(signIn.headers.get('location')).toContain('client_id=cid2');
  });

  it('uses the default App when none is chosen', async () => {
    const response = await connect('org=acme&from=settings');
    expect(new URL(response.headers.get('location') || '').pathname).toBe(
      '/apps/zapdesk/installations/new'
    );
  });

  it('refuses an App that is not set up', async () => {
    const response = await connect('org=acme&from=settings&app=3');
    expect(response.status).toBe(400);
  });

  it('checks the sign-in through the App the admin went to GitHub with', async () => {
    world([77]);
    const state = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
      appId: '2',
    });
    const response = await (
      await import('@/app/api/github/setup/route')
    ).GET(
      new NextRequest(
        `https://zapdesk.test/api/github/setup?state=${encodeURIComponent(state)}&code=c`
      )
    );
    const exchange = fetchMock.mock.calls.find(([url]) => url.includes('/login/oauth/'));
    expect(JSON.parse(String(exchange?.[1]?.body)).client_id).toBe('cid2');
    const grant = verifyInstallationGrant(
      new URL(response.headers.get('location') || '').searchParams.get('grant'),
      { org: 'acme', user: 'u1' }
    );
    expect(grant?.accounts?.[0]).toMatchObject({ installationId: 77, appId: '2' });
  });

  it('stops when the App the state names is no longer set up', async () => {
    const state = signConnectState({
      org: 'acme',
      projectId: '',
      user: 'u1',
      from: 'settings',
      appId: '3',
    });
    expect(await setup({ state, code: 'c' })).toBe('unavailable');
  });
});

describe('another App from a project page', () => {
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
    vi.stubEnv('NEXTAUTH_URL', 'https://zapdesk.test');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', pem);
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    vi.stubEnv(
      'GITHUB_APPS',
      JSON.stringify([
        {
          appId: '2',
          privateKey: pem,
          slug: 'zapdesk-fabrikam',
          clientId: 'cid2',
          clientSecret: 'csecret2',
        },
      ])
    );
    getServerSession.mockResolvedValue({ accessToken: 'devops-token', user: { id: 'u1' } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // A project page links an installation without the every-repository admin
  // check the GitHub page makes, so it may only use the default App
  it('refuses to start connecting a project through another App', async () => {
    const { GET } = await import('@/app/api/github/connect/route');
    const response = await GET(
      new NextRequest('https://zapdesk.test/api/github/connect?org=acme&project=p1&app=2')
    );
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('links nothing when a project state names another App', async () => {
    world([77]);
    const state = signConnectState({ org: 'acme', projectId: 'p1', user: 'u1', appId: '2' });
    expect(await setup({ state, code: 'c', installation_id: '77' })).toBe('failed');
    expect(devOpsWrites()).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
