import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac, createVerify, generateKeyPairSync } from 'crypto';
import {
  appJwt,
  repoListDigest,
  appProjectRepos,
  clearGitHubAppCaches,
  findInstallation,
  gitHubAppConfig,
  gitHubAppConfigs,
  signConnectState,
  signInstallationGrant,
  readProjectInstallation,
  userCanAccessInstallation,
  userGitHub,
  installUrl,
  verifyConnectState,
  verifyInstallationGrant,
  verifyWebhookSignature,
  withProjectLinkLock,
  writeProjectInstallation,
  type GitHubAppConfig,
} from './github-app';

// The ZapDesk GitHub App (#457). GitHub and Azure DevOps are mocked at fetch;
// signing, verification and the mapping are real.

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const config: GitHubAppConfig = {
  appId: '12345',
  privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
  slug: 'zapdesk',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  webhookSecret: 'hook-secret',
};

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

/** A second App, as another organisation's own private App would be. */
const otherConfig: GitHubAppConfig = {
  ...config,
  appId: '67890',
  slug: 'zapdesk-other',
  clientId: 'other-client-id',
  clientSecret: 'other-client-secret',
  webhookSecret: 'other-hook-secret',
};

/** Set up the server's Apps the way App Service settings would: the first is the default. */
function useApps(first: GitHubAppConfig, ...rest: GitHubAppConfig[]) {
  vi.stubEnv('GITHUB_APP_ID', first.appId);
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', first.privateKey.replace(/\n/g, '\\n'));
  vi.stubEnv('GITHUB_APP_SLUG', first.slug);
  vi.stubEnv('GITHUB_APP_CLIENT_ID', first.clientId);
  vi.stubEnv('GITHUB_APP_CLIENT_SECRET', first.clientSecret);
  vi.stubEnv('GITHUB_APP_WEBHOOK_SECRET', first.webhookSecret ?? '');
  vi.stubEnv('GITHUB_APPS', rest.length ? JSON.stringify(rest) : '');
}

/** The App ID a GitHub request authenticated as, from its JWT. */
function jwtApp(init?: RequestInit): string | undefined {
  const auth = new Headers(init?.headers).get('Authorization') ?? '';
  const payload = auth.replace('Bearer ', '').split('.')[1];
  if (!payload) return undefined;
  try {
    return String(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).iss);
  } catch {
    return undefined;
  }
}

describe('app settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads the default App, then each one GITHUB_APPS adds', () => {
    useApps(config, otherConfig);
    expect(gitHubAppConfigs().map((c) => c.appId)).toEqual(['12345', '67890']);
    expect(gitHubAppConfig()?.appId).toBe('12345');
    expect(gitHubAppConfig('67890')?.slug).toBe('zapdesk-other');
    expect(gitHubAppConfig('99999')).toBeNull();
    // The key written with \n in the setting is a real PEM again
    expect(gitHubAppConfig()?.privateKey).toBe(config.privateKey.trim());
  });

  it('skips an incomplete, repeated or badly written extra App', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    useApps(config, { ...otherConfig, clientSecret: '' }, config, {
      ...otherConfig,
      appId: 'not-a-number',
    });
    expect(gitHubAppConfigs().map((c) => c.appId)).toEqual(['12345']);
    expect(error).toHaveBeenCalledTimes(2);

    vi.stubEnv('GITHUB_APPS', '{not json');
    expect(gitHubAppConfigs().map((c) => c.appId)).toEqual(['12345']);
  });

  it('uses GITHUB_APPS alone when no default App is set', () => {
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APPS', JSON.stringify([otherConfig]));
    expect(gitHubAppConfig()?.appId).toBe('67890');
  });
});

describe('app JWT', () => {
  it('is signed with the private key and names the App', () => {
    const now = Date.UTC(2026, 9, 15, 12, 0, 0);
    const [header, payload, signature] = appJwt(config, now).split('.');

    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, signature, 'base64url');
    expect(valid).toBe(true);

    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims.iss).toBe('12345');
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });
});

describe('connect state', () => {
  const now = 1_000_000;
  const state = { org: 'acme', projectId: 'p1', user: 'u1' };

  it('round-trips', () => {
    expect(verifyConnectState(signConnectState(state, now, 'secret'), now, 'secret')).toEqual({
      ...state,
      exp: now + 30 * 60 * 1000,
    });
  });

  it('rejects a changed, forged or expired state', () => {
    const signed = signConnectState(state, now, 'secret');
    const [, signature] = signed.split('.');
    const otherProject = Buffer.from(
      JSON.stringify({ ...state, projectId: 'p2', exp: now + 1000 })
    ).toString('base64url');

    expect(verifyConnectState(`${otherProject}.${signature}`, now, 'secret')).toBeNull();
    expect(verifyConnectState(signed, now, 'another-secret')).toBeNull();
    expect(verifyConnectState(signed, now + 31 * 60 * 1000, 'secret')).toBeNull();
    expect(verifyConnectState('rubbish', now, 'secret')).toBeNull();
    expect(verifyConnectState(null, now, 'secret')).toBeNull();
  });
});

describe('installation grant', () => {
  const now = 1_000_000;
  const who = { org: 'acme', user: 'u1' };
  const grant = { installationIds: [12], ...who };

  it('round-trips for the same user and organization, any case', () => {
    const signed = signInstallationGrant(grant, now, 'secret');
    expect(verifyInstallationGrant(signed, who, now, 'secret')?.installationIds).toEqual([12]);
    expect(
      verifyInstallationGrant(signed, { org: 'ACME', user: 'u1' }, now, 'secret')
    ).not.toBeNull();
  });

  it('rejects a changed, forged, expired or misdirected grant', () => {
    const signed = signInstallationGrant(grant, now, 'secret');
    const [, signature] = signed.split('.');
    const changed = `${Buffer.from(JSON.stringify({ ...grant, installationIds: [99], exp: now + 1e9 })).toString('base64url')}.${signature}`;
    expect(verifyInstallationGrant(changed, who, now, 'secret')).toBeNull();
    expect(verifyInstallationGrant(signed, who, now, 'other-secret')).toBeNull();
    expect(verifyInstallationGrant(signed, who, now + 2 * 60 * 60 * 1000, 'secret')).toBeNull();
    expect(verifyInstallationGrant(signed, { org: 'acme', user: 'u2' }, now, 'secret')).toBeNull();
    expect(verifyInstallationGrant(signed, { org: 'other', user: 'u1' }, now, 'secret')).toBeNull();
    expect(verifyInstallationGrant(null, who, now, 'secret')).toBeNull();
  });
});

describe('webhook signature', () => {
  it('accepts only GitHub-signed bodies', () => {
    const body = '{"action":"opened"}';
    const signature = `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`;
    expect(verifyWebhookSignature(body, signature, 'hook-secret')).toBe(true);
    expect(verifyWebhookSignature(`${body} `, signature, 'hook-secret')).toBe(false);
    expect(verifyWebhookSignature(body, signature, 'wrong')).toBe(false);
    expect(verifyWebhookSignature(body, null, 'hook-secret')).toBe(false);
  });
});

describe('with GitHub and Azure DevOps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('trusts an installation id only when the authorising user can reach it', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (url.includes('/login/oauth/access_token')) return Response.json({ access_token: 'user' });
      if (url.includes('/user/installations')) {
        return Response.json({ installations: [{ id: 11 }, { id: 12 }] });
      }
      return new Response('{}', { status: 404 });
    });

    expect(await userCanAccessInstallation(config, 'code', 12)).toBe(true);
    expect(await userCanAccessInstallation(config, 'code', 99)).toBe(false);
  });

  /**
   * GitHub for the sign-in tests: installation 12 (Contoso) has two
   * repositories, installation 34 (Fabrikam) has two, 56 is on a personal
   * account. `adminOn` lists the repositories the user administers.
   */
  function signInWorld(adminOn: string[]) {
    const ids: Record<string, number> = {
      'contoso/portal': 1,
      'contoso/api': 2,
      'fabrikam/web': 3,
      'fabrikam/data': 4,
      'alex-morgan/notes': 5,
    };
    const repos: Record<number, string[]> = {
      12: ['contoso/portal', 'contoso/api'],
      34: ['fabrikam/web', 'fabrikam/data'],
      56: ['alex-morgan/notes'],
    };
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/login/oauth/access_token')) return Response.json({ access_token: 'user' });
      if (url.endsWith('/user')) return Response.json({ id: 100, login: 'alex-morgan' });
      if (url.includes('/user/installations?')) {
        return Response.json({
          installations: [
            { id: 12, account: { id: 500, login: 'contoso', type: 'Organization' } },
            { id: 34, account: { id: 600, login: 'fabrikam', type: 'Organization' } },
            { id: 56, account: { id: 100, login: 'alex-morgan', type: 'User' } },
          ],
        });
      }
      // The repositories of an installation this user can reach, with their permission
      const mine = /\/user\/installations\/(\d+)\/repositories/.exec(url);
      if (mine) {
        return Response.json({
          repositories: repos[Number(mine[1])].map((name) => ({
            id: ids[name],
            full_name: name,
            permissions: { admin: adminOn.includes(name) },
          })),
        });
      }
      const token = /\/app\/installations\/(\d+)\/access_tokens/.exec(url);
      if (token && init?.method === 'POST') {
        return Response.json({ token: `inst-${token[1]}`, expires_at: '2099-01-01T00:00:00Z' });
      }
      // How many repositories the App can read, asked with the installation token
      if (url.includes('/installation/repositories')) {
        const id = Number(
          String((init?.headers as Record<string, string>).Authorization).split('-')[1]
        );
        return Response.json({ total_count: repos[id].length, repositories: [] });
      }
      return new Response('{}', { status: 404 });
    });
  }

  it('offers an organisation only when the user administers every repository the app reads', async () => {
    // Admin of all of Contoso's; only one of Fabrikam's
    signInWorld(['contoso/portal', 'contoso/api', 'fabrikam/web', 'alex-morgan/notes']);

    expect(await userGitHub(config, 'code')).toEqual({
      login: 'alex-morgan',
      manageableInstallationIds: [12],
      // A fingerprint of the repositories checked, so later changes are noticed
      repoDigests: { '12': repoListDigest([1, 2]) },
      // Fabrikam is left out, and so is the personal account
      accounts: [
        { id: 500, login: 'contoso', type: 'Organization', installationId: 12, appId: '12345' },
      ],
    });
  });

  it('offers nothing to someone who can only see a repository', async () => {
    signInWorld([]);
    expect((await userGitHub(config, 'code'))?.manageableInstallationIds).toEqual([]);
  });

  it('sends an install for a chosen organisation straight to it', () => {
    expect(installUrl(config, 'st', 600)).toBe(
      'https://github.com/apps/zapdesk/installations/new/permissions?target_id=600&state=st'
    );
    expect(installUrl(config, 'st')).toBe(
      'https://github.com/apps/zapdesk/installations/new?state=st'
    );
  });

  it('refuses when the code cannot be exchanged', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'bad_verification_code' }));
    expect(await userCanAccessInstallation(config, 'stale', 12)).toBe(false);
  });

  it('keeps the link on the DevOps project, written with the user token', async () => {
    fetchMock.mockResolvedValue(Response.json({}));

    await writeProjectInstallation('acme', 'p1', 'user-token', {
      installationId: 12,
      account: 'acme-gh',
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('https://dev.azure.com/acme/_apis/projects/p1/properties');
    expect(init?.method).toBe('PATCH');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
    expect(JSON.parse(String(init?.body))).toEqual([
      {
        op: 'add',
        path: '/ZapDesk.GitHubInstallation',
        value: JSON.stringify({ installationId: 12, account: 'acme-gh' }),
      },
    ]);
  });

  // A project's link is read with the user's token, so Azure DevOps checks they
  // may see the project; a cached copy must not reach anyone else (#457 review).
  it('caches a project link per user, and forgets every copy when it changes', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'PATCH'
        ? Response.json({})
        : Response.json({
            value: [
              {
                name: 'ZapDesk.GitHubInstallation',
                value: JSON.stringify({ installationId: 12, account: 'acme-gh' }),
              },
            ],
          })
    );
    const reads = () => fetchMock.mock.calls.filter(([, init]) => init?.method !== 'PATCH');

    await readProjectInstallation('acme', 'p1', 'alice-token');
    await readProjectInstallation('acme', 'p1', 'alice-token');
    expect(reads()).toHaveLength(1);

    await readProjectInstallation('acme', 'p1', 'bob-token');
    expect(reads()).toHaveLength(2);
    expect((reads()[1][1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer bob-token'
    );

    await writeProjectInstallation('acme', 'p1', 'alice-token', null);
    await readProjectInstallation('acme', 'p1', 'bob-token');
    expect(reads()).toHaveLength(3);
  });

  it('forgets the cached link even when the write times out', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      // The write gets no answer in time; Azure DevOps may still have saved it
      if (init?.method === 'PATCH') throw new DOMException('timed out', 'TimeoutError');
      return Response.json({
        value: [
          {
            name: 'ZapDesk.GitHubInstallation',
            value: JSON.stringify({ installationId: 12, account: 'acme-gh' }),
          },
        ],
      });
    });
    const reads = () => fetchMock.mock.calls.filter(([, init]) => init?.method !== 'PATCH');

    await readProjectInstallation('acme', 'p1', 'alice-token');
    await expect(writeProjectInstallation('acme', 'p1', 'alice-token', null)).rejects.toThrow();
    // Asked again, not answered from the copy made before the write
    await readProjectInstallation('acme', 'p1', 'alice-token');
    expect(reads()).toHaveLength(2);
  });

  it('passes on a refusal from Azure DevOps', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 403 }));
    await expect(
      writeProjectInstallation('acme', 'p1', 'user-token', { installationId: 12, account: '' })
    ).rejects.toMatchObject({ status: 403 });
  });

  it('maps each connected project to its installation repositories and token', async () => {
    useApps(config);
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/projects/p1/properties')) {
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({ installationId: 12, account: 'acme-gh' }),
            },
          ],
        });
      }
      if (url.includes('/projects/p2/properties')) return Response.json({ value: [] });
      if (url.includes('/app/installations/12/access_tokens') && init?.method === 'POST') {
        return Response.json({ token: 'inst-12', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (url.includes('/installation/repositories')) {
        return Response.json({
          repositories: [{ full_name: 'acme-gh/portal' }, { full_name: 'acme-gh/API' }],
        });
      }
      return new Response('{}', { status: 404 });
    });

    const projects = [
      { id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' },
      { id: 'p2', name: 'Internal', url: '', state: 'wellFormed' },
    ];
    const mapping = await appProjectRepos('acme', projects, 'user-token');

    expect(mapping.projectRepos).toEqual({ 'Help Desk': ['acme-gh/portal', 'acme-gh/API'] });
    expect(mapping.tokens).toEqual({ 'acme-gh/portal': 'inst-12', 'acme-gh/api': 'inst-12' });
    expect(mapping.failed).toEqual([]);
  });

  it('shows only the repositories ticked for a project, and none when none are', async () => {
    useApps(config);
    const links: Record<string, unknown> = {
      p1: { installationId: 12, account: 'acme-gh', repos: ['ACME-GH/api', 'acme-gh/removed'] },
      p2: { installationId: 12, account: 'acme-gh', repos: [] },
    };
    fetchMock.mockImplementation(async (url, init) => {
      const project = /\/projects\/(p\d)\/properties/.exec(url)?.[1];
      if (project) {
        return Response.json({
          value: [{ name: 'ZapDesk.GitHubInstallation', value: JSON.stringify(links[project]) }],
        });
      }
      if (url.includes('/app/installations/12/access_tokens') && init?.method === 'POST') {
        return Response.json({ token: 'inst-12', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (url.includes('/installation/repositories')) {
        return Response.json({
          repositories: [{ full_name: 'acme-gh/portal' }, { full_name: 'acme-gh/API' }],
        });
      }
      return new Response('{}', { status: 404 });
    });

    const projects = [
      { id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' },
      { id: 'p2', name: 'Internal', url: '', state: 'wellFormed' },
    ];
    const mapping = await appProjectRepos('acme', projects, 'user-token');

    // Ticked and still readable; a repository GitHub no longer allows drops out
    expect(mapping.projectRepos).toEqual({ 'Help Desk': ['acme-gh/API'] });
    expect(mapping.tokens).toEqual({ 'acme-gh/api': 'inst-12' });
  });

  // #735: an App uninstalled or suspended on GitHub fails every load until
  // someone acts, so the warning must be able to say which it was.
  function gitHubWithToken(tokenResponse: () => Response) {
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/projects/p1/properties')) {
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({ installationId: 12, account: 'contoso-gh' }),
            },
          ],
        });
      }
      if (url.includes('/app/installations/12/access_tokens') && init?.method === 'POST') {
        return tokenResponse();
      }
      return new Response('{}', { status: 404 });
    });
  }
  const helpDesk = [{ id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' }];

  it('names an installation removed on GitHub as removed', async () => {
    useApps(config);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    gitHubWithToken(() => Response.json({ message: 'Not Found' }, { status: 404 }));
    const mapping = await appProjectRepos('acme', helpDesk, 'user-token');
    expect(mapping.failed).toEqual(['contoso-gh/*']);
    expect(mapping.problems).toEqual([{ name: 'contoso-gh/*', reason: 'removed' }]);
  });

  it('names an installation suspended on GitHub as suspended', async () => {
    useApps(config);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    gitHubWithToken(() =>
      Response.json({ message: 'This installation has been suspended' }, { status: 403 })
    );
    const mapping = await appProjectRepos('acme', helpDesk, 'user-token');
    expect(mapping.problems).toEqual([{ name: 'contoso-gh/*', reason: 'suspended' }]);
  });

  it('gives no reason for a failure that may pass', async () => {
    useApps(config);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    gitHubWithToken(() => new Response('{}', { status: 502 }));
    const mapping = await appProjectRepos('acme', helpDesk, 'user-token');
    expect(mapping.failed).toEqual(['contoso-gh/*']);
    expect(mapping.problems).toEqual([]);
  });

  it('gives no reason for a 403 GitHub does not call a suspension', async () => {
    useApps(config);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    gitHubWithToken(() => Response.json({ message: 'Forbidden' }, { status: 403 }));
    const mapping = await appProjectRepos('acme', helpDesk, 'user-token');
    expect(mapping.problems).toEqual([]);
  });
});

describe('with more than one App', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubAppCaches();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useApps(config, otherConfig);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** GitHub where installation 77 belongs to the other App only. */
  function gitHubWithOtherAppInstallation() {
    fetchMock.mockImplementation(async (url, init) => {
      const app = jwtApp(init);
      if (url.endsWith('/app/installations/77') && app === '67890') {
        return Response.json({
          id: 77,
          account: { login: 'fabrikam-gh', type: 'Organization' },
          repository_selection: 'selected',
        });
      }
      if (url.endsWith('/app/installations/77/access_tokens') && app === '67890') {
        return Response.json({ token: 'inst-77', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (url.includes('/installation/repositories')) {
        return Response.json({ repositories: [{ full_name: 'fabrikam-gh/site' }] });
      }
      if (url.includes('/projects/p1/properties')) {
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({ installationId: 77, account: 'fabrikam-gh' }),
            },
          ],
        });
      }
      return new Response('{}', { status: 404 });
    });
  }

  it('finds the App an installation belongs to, and remembers it', async () => {
    gitHubWithOtherAppInstallation();
    const found = await findInstallation(77);
    expect(found?.config.appId).toBe('67890');
    expect(found?.installation.account).toBe('fabrikam-gh');

    // Asked of the App it belongs to first the next time
    fetchMock.mockClear();
    await findInstallation(77);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jwtApp(fetchMock.mock.calls[0][1])).toBe('67890');
  });

  it('asks every App at once, so a slow App costs one wait, not one per App', async () => {
    let release: (response: Response) => void = () => {};
    const slow = new Promise<Response>((resolve) => (release = resolve));
    fetchMock.mockImplementation(() => slow);

    const lookup = findInstallation(77);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map(([, init]) => jwtApp(init)).sort()).toEqual(['12345', '67890']);
    release(new Response('{}', { status: 404 }));
    expect(await lookup).toBeNull();
  });

  it('once an installation is known, asks only its App, and reads a 404 there as removed', async () => {
    gitHubWithOtherAppInstallation();
    await findInstallation(77);

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }));
    expect(await findInstallation(77)).toBeNull();
    expect(fetchMock.mock.calls.map(([, init]) => jwtApp(init))).toEqual(['67890']);
  });

  it('reads as removed only when no App has the installation', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }));
    expect(await findInstallation(77)).toBeNull();
  });

  it('passes on a GitHub failure rather than reading it as removed', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      jwtApp(init) === '12345'
        ? new Response('{}', { status: 502 })
        : new Response('{}', { status: 404 })
    );
    await expect(findInstallation(77)).rejects.toThrow('502');
  });

  it("reads a project's issues through the App its installation belongs to", async () => {
    gitHubWithOtherAppInstallation();
    const mapping = await appProjectRepos(
      'acme',
      [{ id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' }],
      'user-token'
    );
    expect(mapping.projectRepos).toEqual({ 'Help Desk': ['fabrikam-gh/site'] });
    expect(mapping.tokens).toEqual({ 'fabrikam-gh/site': 'inst-77' });
    expect(mapping.failed).toEqual([]);
  });

  it('names an installation no App has any more as removed (#735)', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (url.includes('/projects/p1/properties')) {
        return Response.json({
          value: [
            {
              name: 'ZapDesk.GitHubInstallation',
              value: JSON.stringify({ installationId: 77, account: 'fabrikam-gh' }),
            },
          ],
        });
      }
      return new Response('{}', { status: 404 });
    });
    const mapping = await appProjectRepos(
      'acme',
      [{ id: 'p1', name: 'Help Desk', url: '', state: 'wellFormed' }],
      'user-token'
    );
    expect(mapping.problems).toEqual([{ name: 'fabrikam-gh/*', reason: 'removed' }]);
  });

  it('lists an organisation a sign-in found with the App it was made through', async () => {
    fetchMock.mockImplementation(async (url, init) => {
      if (url.includes('/login/oauth/access_token')) {
        expect(JSON.parse(String(init?.body)).client_id).toBe('other-client-id');
        return Response.json({ access_token: 'user' });
      }
      if (url.includes('/user/installations?')) {
        return Response.json({
          installations: [
            { id: 77, account: { id: 9, login: 'fabrikam-gh', type: 'Organization' } },
          ],
        });
      }
      if (url.endsWith('/app/installations/77/access_tokens')) {
        return Response.json({ token: 'inst-77', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (url.includes('/installation/repositories?per_page=1')) {
        return Response.json({ total_count: 1 });
      }
      if (url.includes('/user/installations/77/repositories')) {
        return Response.json({ repositories: [{ id: 5, permissions: { admin: true } }] });
      }
      if (url.endsWith('/user')) return Response.json({ login: 'sam' });
      return new Response('{}', { status: 404 });
    });
    const github = await userGitHub(otherConfig, 'code');
    expect(github?.accounts).toEqual([
      { id: 9, login: 'fabrikam-gh', type: 'Organization', installationId: 77, appId: '67890' },
    ]);
  });

  it('keeps the chosen App in a signed connect link', () => {
    const state = signConnectState(
      { org: 'acme', projectId: '', user: 'u1', from: 'settings', appId: '67890' },
      Date.now(),
      'secret'
    );
    expect(verifyConnectState(state, Date.now(), 'secret')?.appId).toBe('67890');
  });
});

// Changes to one project's link run one after another on a server, so two
// saves cannot both pass the "unchanged since loaded" check (#743)
describe('project link lock', () => {
  /** A change that waits until released, recording when it starts and ends. */
  function gate(log: string[], name: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const change = async () => {
      log.push(`${name} start`);
      await released;
      log.push(`${name} end`);
      return name;
    };
    return { change, release };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('runs two changes to the same project one after another', async () => {
    const log: string[] = [];
    const first = gate(log, 'first');
    const second = gate(log, 'second');

    const a = withProjectLinkLock('contoso', 'p1', first.change);
    // The organisation and project id are matched whatever their case
    const b = withProjectLinkLock('Contoso', 'P1', second.change);
    try {
      await tick();
      expect(log).toEqual(['first start']);

      second.release();
      await tick();
      expect(log).toEqual(['first start']);

      first.release();
      expect(await a).toBe('first');
      expect(await b).toBe('second');
      expect(log).toEqual(['first start', 'first end', 'second start', 'second end']);
    } finally {
      // A failed assertion must not leave the contoso/p1 queue held for later tests
      first.release();
      second.release();
      await Promise.allSettled([a, b]);
    }
  });

  it('does not make a different project wait', async () => {
    const log: string[] = [];
    const first = gate(log, 'p1');
    const other = gate(log, 'p2');
    const elsewhere = gate(log, 'fabrikam');

    const a = withProjectLinkLock('contoso', 'p1', first.change);
    const b = withProjectLinkLock('contoso', 'p2', other.change);
    // The same project id in another organisation is another project
    const c = withProjectLinkLock('fabrikam', 'p1', elsewhere.change);
    try {
      await tick();
      expect(log).toEqual(['p1 start', 'p2 start', 'fabrikam start']);

      other.release();
      elsewhere.release();
      expect(await b).toBe('p2');
      expect(await c).toBe('fabrikam');
      first.release();
      expect(await a).toBe('p1');
    } finally {
      // A failed assertion must not leave any of the three queues held
      first.release();
      other.release();
      elsewhere.release();
      await Promise.allSettled([a, b, c]);
    }
  });

  it('lets the next change run after one fails, and passes the failure on', async () => {
    const log: string[] = [];
    const failing = withProjectLinkLock('contoso', 'p1', async () => {
      log.push('failing');
      throw new Error('Azure DevOps returned 500');
    });
    const next = withProjectLinkLock('contoso', 'p1', async () => {
      log.push('next');
      return 'saved';
    });

    await expect(failing).rejects.toThrow('Azure DevOps returned 500');
    expect(await next).toBe('saved');
    expect(log).toEqual(['failing', 'next']);
  });

  // The race #742 left open: each save reads the link, finds it as loaded, and
  // writes. Queued, the second save reads what the first wrote and stops.
  it('makes the second of two saves see the first one', async () => {
    let stored = JSON.stringify({ installationId: 12, account: 'contoso-gh' });
    const fetchStub = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        const [operation] = JSON.parse(String(init.body));
        stored = operation.value;
        return Response.json({});
      }
      return Response.json({ value: [{ name: 'ZapDesk.GitHubInstallation', value: stored }] });
    });
    vi.stubGlobal('fetch', fetchStub);
    try {
      const loaded = await readProjectInstallation('contoso', 'p1', 'token', { fresh: true });
      const save = (repos: string[]) =>
        withProjectLinkLock('contoso', 'p1', async () => {
          const current = await readProjectInstallation('contoso', 'p1', 'token', {
            fresh: true,
          });
          if (JSON.stringify(current) !== JSON.stringify(loaded)) return 'changed';
          await writeProjectInstallation('contoso', 'p1', 'token', { ...loaded!, repos });
          return 'saved';
        });

      const results = await Promise.all([save(['contoso/web']), save(['contoso/api'])]);
      expect(results).toEqual(['saved', 'changed']);
      expect(JSON.parse(stored).repos).toEqual(['contoso/web']);
    } finally {
      vi.unstubAllGlobals();
      clearGitHubAppCaches();
    }
  });
});
