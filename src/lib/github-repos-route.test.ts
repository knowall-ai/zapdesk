import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { generateKeyPairSync } from 'crypto';
import { clearGitHubAppCaches, repoListDigest, signInstallationGrant } from './github-app';

// Route-level coverage for PUT /api/github/repos (Admin → GitHub): a change is
// only written for an installation already connected to a project the user can
// see, and only when Azure DevOps says they may edit every project it touches.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: async () => true }));
vi.mock('@/lib/devops', () => ({
  AzureDevOpsService: class {
    async getProjects() {
      return [
        { id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' },
        { id: 'p2', name: 'Internal', url: '', state: 'wellFormed' },
      ];
    }
  },
}));

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** p1 is linked to installation 12; `editable` are the projects the user may edit. */
function world(editable: string[]) {
  fetchMock.mockImplementation(async (url, init) => {
    if (url.includes('/projects/p1/properties') && init?.method !== 'PATCH') {
      return Response.json({
        value: [
          {
            name: 'ZapDesk.GitHubInstallation',
            value: JSON.stringify({ installationId: 12, account: 'contoso', repos: [] }),
          },
        ],
      });
    }
    if (url.includes('/properties') && init?.method === 'PATCH') return new Response('{}');
    if (url.includes('/properties')) return Response.json({ value: [] });
    if (url.includes('permissionevaluationbatch')) {
      const body = JSON.parse(String(init?.body)) as { evaluations: Array<{ token: string }> };
      return Response.json({
        evaluations: body.evaluations.map((e) => ({
          value: editable.some((id) => e.token.endsWith(id)),
        })),
      });
    }
    if (url.includes('/access_tokens')) {
      return Response.json({ token: 'inst', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (url.includes('/installation/repositories')) {
      return Response.json({ repositories: [{ id: 1001, full_name: 'contoso/portal' }] });
    }
    if (url.includes('/app/installations/12')) {
      return Response.json({ id: 12, account: { login: 'contoso', type: 'Organization' } });
    }
    // Installed from Admin → GitHub, not saved on any project yet
    if (url.includes('/app/installations/34')) {
      return Response.json({ id: 34, account: { login: 'fabrikam', type: 'Organization' } });
    }
    return new Response('{}', { status: 404 });
  });
}

const put = async (body: unknown) => {
  const { PUT } = await import('@/app/api/github/repos/route');
  const request = new NextRequest('https://zapdesk.test/api/github/repos', {
    method: 'PUT',
    headers: { 'x-devops-org': 'acme', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return PUT(request);
};

const writes = () =>
  fetchMock.mock.calls.filter(
    ([url, init]) => url.includes('/properties') && init?.method === 'PATCH'
  );

describe('PUT /api/github/repos', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv(
      'GITHUB_APP_PRIVATE_KEY',
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    );
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    getServerSession.mockResolvedValue({ accessToken: 'devops-token', user: { id: 'u1' } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('saves the ticked repository on a project the user may edit', async () => {
    world(['p1', 'p2']);
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(200);
    expect(writes().map(([url]) => url.includes('/projects/p2/'))).toEqual([true]);
  });

  it('refuses an installation not connected to a project the user can see', async () => {
    world(['p1', 'p2']);
    const response = await put({ installationId: 99, assignments: { 'contoso/portal': 'p1' } });
    expect(response.status).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  it('changes nothing when the user may not edit a project it touches', async () => {
    world(['p1']);
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it('removes every link to an installation, once the user may edit each project', async () => {
    world(['p1']);
    const { DELETE } = await import('@/app/api/github/repos/route');
    const remove = (id: string) =>
      DELETE(
        new NextRequest(`https://zapdesk.test/api/github/repos?installationId=${id}`, {
          method: 'DELETE',
          headers: { 'x-devops-org': 'acme' },
        })
      );

    expect((await remove('99')).status).toBe(404);
    expect(writes()).toHaveLength(0);

    expect((await remove('12')).status).toBe(200);
    const [[url, init]] = writes();
    expect(url).toContain('/projects/p1/');
    expect(JSON.parse(String(init?.body))).toEqual([
      { op: 'remove', path: '/ZapDesk.GitHubInstallation' },
    ]);
  });

  it('removes nothing when the user may not edit a linked project', async () => {
    world([]);
    const { DELETE } = await import('@/app/api/github/repos/route');
    const response = await DELETE(
      new NextRequest('https://zapdesk.test/api/github/repos?installationId=12', {
        method: 'DELETE',
        headers: { 'x-devops-org': 'acme' },
      })
    );
    expect(response.status).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it('saves a new installation with a grant given to this user', async () => {
    world(['p2']);
    const grant = signInstallationGrant({
      installationIds: [34],
      repoDigests: { '34': repoListDigest([1001]) },
      org: 'acme',
      user: 'u1',
    });
    const response = await put({
      installationId: 34,
      grant,
      assignments: { 'contoso/portal': 'p2' },
    });
    expect(response.status).toBe(200);
    const [[url, init]] = writes();
    expect(url).toContain('/projects/p2/');
    const [operation] = JSON.parse(String(init?.body));
    expect(JSON.parse(operation.value)).toEqual({
      installationId: 34,
      account: 'fabrikam',
      repos: ['contoso/portal'],
    });
  });

  it('lists nothing from a sign-in whose repositories changed since, even under the same name', async () => {
    world(['p2']);
    // Installation 34 is reached only through the grant. When the user signed
    // in, its repository had id 999; now it is 1001, under the same name.
    const grant = signInstallationGrant({
      installationIds: [34],
      repoDigests: { '34': repoListDigest([999]) },
      org: 'acme',
      user: 'u1',
    });
    const { GET } = await import('@/app/api/github/repos/route');
    const response = await GET(
      new NextRequest(`https://zapdesk.test/api/github/repos?grant=${encodeURIComponent(grant)}`, {
        headers: { 'x-devops-org': 'acme' },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const data = await response.json();
    const installation = data.installations.find((i: { id: number }) => i.id === 34);
    expect(installation.error).toMatch(/changed since you signed in/);
    // No repository names, counts or settings link for it
    expect(installation.repos).toBeUndefined();
    expect(installation.settingsUrl).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain('contoso/portal');
  });

  it('lists a sign-in installation whose repositories are unchanged', async () => {
    world(['p2']);
    const grant = signInstallationGrant({
      installationIds: [34],
      repoDigests: { '34': repoListDigest([1001]) },
      org: 'acme',
      user: 'u1',
    });
    const { GET } = await import('@/app/api/github/repos/route');
    const response = await GET(
      new NextRequest(`https://zapdesk.test/api/github/repos?grant=${encodeURIComponent(grant)}`, {
        headers: { 'x-devops-org': 'acme' },
      })
    );
    const data = await response.json();
    const installation = data.installations.find((i: { id: number }) => i.id === 34);
    expect(installation.repos.map((r: { fullName: string }) => r.fullName)).toEqual([
      'contoso/portal',
    ]);
  });

  it('asks for a new sign-in when the repositories changed since, even under the same name', async () => {
    world(['p2']);
    // Signed in when the app read a different repository (id 999): one added
    // since, or one replaced by a new repository under the same name
    const grant = signInstallationGrant({
      installationIds: [34],
      repoDigests: { '34': repoListDigest([999]) },
      org: 'acme',
      user: 'u1',
    });
    const response = await put({
      installationId: 34,
      grant,
      assignments: { 'contoso/portal': 'p2' },
    });
    expect(response.status).toBe(401);
    expect(writes()).toHaveLength(0);
  });

  it('reports ticked repositories that changed between planning and writing', async () => {
    world(['p1']);
    const base = fetchMock.getMockImplementation()!;
    let p1Reads = 0;
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/projects/p1/properties') && init?.method !== 'PATCH') {
        // Same installation both times, but someone ticked a repository in between
        p1Reads++;
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({
                installationId: 12,
                account: 'contoso',
                repos: p1Reads === 1 ? [] : ['contoso/portal'],
              }),
            },
          ],
        });
      }
      return base(url, init);
    });
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p1' } });
    expect(response.status).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  it('refuses a new installation without a grant, or with someone else’s', async () => {
    world(['p2']);
    const theirs = signInstallationGrant({ installationIds: [34], org: 'acme', user: 'u2' });
    const statuses = [];
    for (const grant of [undefined, theirs, 'forged.grant']) {
      const response = await put({
        installationId: 34,
        grant,
        assignments: { 'contoso/portal': 'p2' },
      });
      statuses.push(response.status);
    }
    // No grant: not theirs. A grant that does not check out: sign in again.
    expect(statuses).toEqual([404, 401, 401]);
    expect(writes()).toHaveLength(0);
  });

  it('refuses someone who can only see the connected project', async () => {
    // p1 is connected to installation 12; this user can edit p2 but not p1
    world(['p2']);
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  it('says the GitHub sign-in expired when an old grant is sent', async () => {
    world(['p2']);
    const old = signInstallationGrant(
      { installationIds: [34], org: 'acme', user: 'u1' },
      Date.now() - 2 * 60 * 60 * 1000
    );
    const response = await put({
      installationId: 34,
      grant: old,
      assignments: { 'contoso/portal': 'p2' },
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error).toMatch(/expired/);
  });

  it('writes nothing once the browser has given up on the save', async () => {
    world(['p1', 'p2']);
    const { PUT } = await import('@/app/api/github/repos/route');
    const gone = new AbortController();
    gone.abort();
    const response = await PUT(
      new NextRequest('https://zapdesk.test/api/github/repos', {
        method: 'PUT',
        headers: { 'x-devops-org': 'acme', 'content-type': 'application/json' },
        body: JSON.stringify({ installationId: 12, assignments: { 'contoso/portal': 'p1' } }),
        signal: gone.signal,
      })
    );
    expect(response.status).toBe(503);
    expect(writes()).toHaveLength(0);
  });

  it('writes nothing when the browser gives up during the last read before a write', async () => {
    world(['p1', 'p2']);
    const base = fetchMock.getMockImplementation()!;
    const gone = new AbortController();
    let p1Reads = 0;
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/projects/p1/properties') && init?.method !== 'PATCH') {
        // The second read is the fresh one just before the write
        p1Reads++;
        if (p1Reads === 2) gone.abort();
      }
      return base(url, init);
    });
    const { PUT } = await import('@/app/api/github/repos/route');
    const response = await PUT(
      new NextRequest('https://zapdesk.test/api/github/repos', {
        method: 'PUT',
        headers: { 'x-devops-org': 'acme', 'content-type': 'application/json' },
        body: JSON.stringify({ installationId: 12, assignments: { 'contoso/portal': 'p1' } }),
        signal: gone.signal,
      })
    );
    expect(response.status).toBe(503);
    expect(writes()).toHaveLength(0);
  });

  it('writes nothing once its time is up', async () => {
    world(['p1', 'p2']);
    // Every later clock reading is past the 40-second budget
    const start = Date.now();
    let first = true;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      if (first) {
        first = false;
        return start;
      }
      return start + 41_000;
    });
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p1' } });
    expect(response.status).toBe(503);
    expect(writes()).toHaveLength(0);
  });

  it('rejects a malformed body', async () => {
    world(['p1']);
    expect((await put({ installationId: 'x', assignments: {} })).status).toBe(400);
    expect((await put({ installationId: 12, assignments: { 'contoso/portal': 5 } })).status).toBe(
      400
    );
    // true is not installation 1, and unknown fields are refused
    expect((await put({ installationId: true, assignments: {} })).status).toBe(400);
    expect((await put({ installationId: 12, assignments: {}, extra: 1 })).status).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  it('refuses an installation id that is not plain decimal digits', async () => {
    world(['p1']);
    const { DELETE } = await import('@/app/api/github/repos/route');
    for (const id of ['0xc', '-12', '12.0', '1e1']) {
      const response = await DELETE(
        new NextRequest(`https://zapdesk.test/api/github/repos?installationId=${id}`, {
          method: 'DELETE',
          headers: { 'x-devops-org': 'acme' },
        })
      );
      expect(response.status).toBe(400);
    }
    expect(writes()).toHaveLength(0);
  });

  it('stops, writing nothing, when a project link cannot be read', async () => {
    world(['p1', 'p2']);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      url.includes('/projects/p2/properties') && init?.method !== 'PATCH'
        ? new Response('{}', { status: 503 })
        : base(url, init)
    );
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(502);
    expect(writes()).toHaveLength(0);
  });

  it('reports a link that changed between planning and writing', async () => {
    world(['p1', 'p2']);
    const base = fetchMock.getMockImplementation()!;
    let p2Reads = 0;
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/projects/p2/properties') && init?.method !== 'PATCH') {
        // Not connected when planned; connected elsewhere by the time of the write
        p2Reads++;
        return Response.json({
          value:
            p2Reads === 1
              ? []
              : [
                  {
                    name: 'ZapDesk.GitHubInstallation',
                    value: JSON.stringify({ installationId: 99, account: 'other' }),
                  },
                ],
        });
      }
      return base(url, init);
    });
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(409);
    expect(writes()).toHaveLength(0);
  });
});

describe('/api/github/repos with more than one App', () => {
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  /** The App ID a GitHub request authenticated as, from its JWT. */
  const jwtApp = (init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    const payload = auth.replace('Bearer ', '').split('.')[1] ?? '';
    try {
      return String(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).iss);
    } catch {
      return '';
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', pem);
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    // A second organisation's own private App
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

    // Installation 12, linked to p1, belongs to the second App only
    world(['p1', 'p2']);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url.endsWith('/app')) {
        return jwtApp(init) === '2'
          ? Response.json({ name: 'ZapDesk Fabrikam', owner: { login: 'fabrikam' } })
          : Response.json({ name: 'ZapDesk', owner: { login: 'contoso' } });
      }
      if (url.includes('/app/installations/12') && jwtApp(init) !== '2') {
        return new Response('{}', { status: 404 });
      }
      return base(url, init);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('shows an organisation connected through either App, and lists the Apps', async () => {
    const { GET } = await import('@/app/api/github/repos/route');
    const response = await GET(
      new NextRequest('https://zapdesk.test/api/github/repos', {
        headers: { 'x-devops-org': 'acme' },
      })
    );
    const data = await response.json();
    expect(data.apps).toEqual([
      { appId: '1', name: 'ZapDesk', owner: 'contoso' },
      { appId: '2', name: 'ZapDesk Fabrikam', owner: 'fabrikam' },
    ]);
    const installation = data.installations.find((i: { id: number }) => i.id === 12);
    expect(installation.appId).toBe('2');
    expect(installation.error).toBeUndefined();
    expect(installation.repos.map((r: { fullName: string }) => r.fullName)).toEqual([
      'contoso/portal',
    ]);
  });

  it('saves repositories of an installation that belongs to the second App', async () => {
    const response = await put({ installationId: 12, assignments: { 'contoso/portal': 'p2' } });
    expect(response.status).toBe(200);
    expect(writes().map(([url]) => url.includes('/projects/p2/'))).toEqual([true]);
  });
});
