/**
 * The ZapDesk GitHub App (#457).
 *
 * One GitHub App, registered once, serves every organisation that uses this
 * ZapDesk. A DevOps project admin clicks "Connect GitHub", installs the App on
 * their GitHub organisation, and picks repositories; their issues then show
 * beside that project's work items. Which installation belongs to which
 * project is kept on the DevOps project itself, as a project property, so
 * ZapDesk keeps no database and only someone who may edit the project can
 * change it.
 *
 * Server-only: it holds the App's private key and client secret.
 */

import { createHash, createHmac, createSign, timingSafeEqual } from 'crypto';
import type { DevOpsProject, GitHubAppProblem } from '@/types';

const GITHUB_API_URL = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const DEVOPS_TIMEOUT_MS = 15_000;

/** Project property holding the project's GitHub installation. */
export const INSTALLATION_PROPERTY = 'ZapDesk.GitHubInstallation';
/** How long a "Connect GitHub" link stays valid. */
const CONNECT_STATE_TTL_MS = 30 * 60 * 1000;
/** Installation tokens last an hour; one is replaced this long before it ends. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** How long an installation's repository list, and a project's link, are reused. */
const REPOS_CACHE_TTL_MS = 5 * 60 * 1000;
const PROPERTY_CACHE_TTL_MS = 2 * 60 * 1000;
/** Ceiling on pages of an installation's repositories (100 each). */
const MAX_REPO_PAGES = 10;

/** Azure DevOps "Project" security namespace, and its "Edit project-level information" bit. */
const PROJECT_NAMESPACE_ID = '52d39943-cb85-4d7f-8fa8-c6baac873819';
const PROJECT_GENERIC_WRITE = 2;

export interface GitHubAppConfig {
  appId: string;
  /** PEM private key of the App. */
  privateKey: string;
  /** The App's URL name: github.com/apps/<slug>. */
  slug: string;
  /** OAuth client of the App, used to check who installed it. */
  clientId: string;
  clientSecret: string;
  /** Secret GitHub signs webhook deliveries with; webhooks are refused without it. */
  webhookSecret?: string;
}

/** One App's settings from loose values, or null when any required one is missing. */
function appConfigFrom(values: Record<string, unknown>): GitHubAppConfig | null {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  // App Service settings cannot hold line breaks, so they may be written as \n
  const privateKey = text(values.privateKey).replace(/\\n/g, '\n').trim();
  const config = {
    appId: text(values.appId),
    privateKey,
    slug: text(values.slug),
    clientId: text(values.clientId),
    clientSecret: text(values.clientSecret),
  };
  if (Object.values(config).some((value) => !value)) return null;
  // Only a whole-number App ID: it is compared, and sent in signed links
  if (!/^[1-9][0-9]{0,15}$/.test(config.appId)) return null;
  return { ...config, webhookSecret: text(values.webhookSecret) || undefined };
}

/**
 * Every GitHub App this server uses, the default first.
 *
 * The default App comes from the `GITHUB_APP_*` settings. `GITHUB_APPS` adds
 * more, as a JSON array of `{appId, slug, clientId, clientSecret, privateKey,
 * webhookSecret?}`: each GitHub organisation can then install its own private
 * App, which GitHub only lets the organisation that owns it install. One App
 * made public serves any number of organisations without this.
 */
export function gitHubAppConfigs(): GitHubAppConfig[] {
  const configs: GitHubAppConfig[] = [];
  const main = appConfigFrom({
    appId: process.env.GITHUB_APP_ID,
    privateKey: process.env.GITHUB_APP_PRIVATE_KEY,
    slug: process.env.GITHUB_APP_SLUG,
    clientId: process.env.GITHUB_APP_CLIENT_ID,
    clientSecret: process.env.GITHUB_APP_CLIENT_SECRET,
    webhookSecret: process.env.GITHUB_APP_WEBHOOK_SECRET,
  });
  if (main) configs.push(main);

  const extra = (process.env.GITHUB_APPS || '').trim();
  if (extra) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(extra);
    } catch {
      console.error('[GitHub App] GITHUB_APPS is not valid JSON; its apps are not used.');
      parsed = [];
    }
    const list = Array.isArray(parsed) ? parsed : [];
    list.forEach((entry, index) => {
      const config =
        entry && typeof entry === 'object' ? appConfigFrom(entry as Record<string, unknown>) : null;
      if (!config) {
        console.error(`[GitHub App] GITHUB_APPS entry ${index + 1} is incomplete; it is not used.`);
      } else if (!configs.some((known) => known.appId === config.appId)) {
        configs.push(config);
      }
    });
  }
  return configs;
}

/**
 * An App's settings: the given one, or the default without an id. Null when
 * no App (or not that one) is set up on this server.
 */
export function gitHubAppConfig(appId?: string): GitHubAppConfig | null {
  const configs = gitHubAppConfigs();
  if (appId === undefined) return configs[0] ?? null;
  return configs.find((config) => config.appId === appId) ?? null;
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** A short-lived JWT that authenticates as the App itself. */
export function appJwt(config: GitHubAppConfig, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // Back-dated a minute for clock drift; GitHub allows at most ten minutes
  const payload = base64url(
    JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: config.appId })
  );
  const signature = createSign('RSA-SHA256')
    .update(`${header}.${payload}`)
    .sign(config.privateKey, 'base64url');
  return `${header}.${payload}.${signature}`;
}

async function gitHub(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(path.startsWith('http') ? path : `${GITHUB_API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
}

export interface GitHubInstallation {
  id: number;
  account: string;
  /** 'Organization' or 'User': where the installation's settings live on GitHub. */
  accountType: string;
  /** 'all' or 'selected' repositories. */
  repositorySelection: string;
}

/**
 * The GitHub page where an installation's repository access is changed.
 *
 * Only an organisation owner, or an admin of a repository, can give the App
 * access to it, so ZapDesk links there rather than changing access itself.
 */
export function installationSettingsUrl(installation: GitHubInstallation): string {
  const id = encodeURIComponent(String(installation.id));
  return installation.accountType === 'User'
    ? `https://github.com/settings/installations/${id}`
    : `https://github.com/organizations/${encodeURIComponent(installation.account)}/settings/installations/${id}`;
}

/** The installation as GitHub knows it, or null when it does not exist (any more). */
export async function getInstallation(
  config: GitHubAppConfig,
  installationId: number
): Promise<GitHubInstallation | null> {
  const response = await gitHub(`/app/installations/${installationId}`, appJwt(config));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub returned ${response.status} for the installation`);
  const data = (await response.json()) as {
    id: number;
    account?: { login?: string; type?: string };
    repository_selection?: string;
  };
  return {
    id: data.id,
    account: data.account?.login ?? '',
    accountType: data.account?.type ?? 'Organization',
    repositorySelection: data.repository_selection ?? 'selected',
  };
}

const tokenCache = new Map<number, { token: string; expires: number }>();
const reposCache = new Map<number, { repos: string[]; expires: number }>();
const propertyCache = new Map<string, { value: ProjectInstallation | null; expires: number }>();
/** The App each installation belongs to. An installation never moves to another App. */
const installationAppCache = new Map<number, string>();
const appDetailsCache = new Map<string, { details: GitHubAppDetails; expires: number }>();

/** For tests: forget cached tokens, repository lists and project links. */
export function clearGitHubAppCaches(): void {
  tokenCache.clear();
  reposCache.clear();
  propertyCache.clear();
  installationAppCache.clear();
  appDetailsCache.clear();
}

/**
 * The installation and the App it belongs to, or null when none of this
 * server's Apps has it (any more).
 *
 * Every installation belongs to exactly one App, and only that App can read
 * it. Once known, only that App is asked; otherwise every App is asked at
 * once, so one slow App costs one GitHub timeout, not one per App. A failure
 * to reach GitHub is thrown rather than read as "removed".
 */
export async function findInstallation(
  installationId: number
): Promise<{ config: GitHubAppConfig; installation: GitHubInstallation } | null> {
  const configs = gitHubAppConfigs();
  // An installation never moves to another App: if its App no longer has it,
  // it was removed
  const known = configs.find((c) => c.appId === installationAppCache.get(installationId));
  if (known) {
    const installation = await getInstallation(known, installationId);
    return installation ? { config: known, installation } : null;
  }

  const results = await Promise.allSettled(
    configs.map((config) => getInstallation(config, installationId))
  );
  let failure: unknown = null;
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      failure ??= result.reason;
    } else if (result.value) {
      installationAppCache.set(installationId, configs[index].appId);
      return { config: configs[index], installation: result.value };
    }
  }
  if (failure) throw failure;
  return null;
}

/** The App that reads an installation, for when the installation's details are not needed. */
export async function installationApp(installationId: number): Promise<GitHubAppConfig | null> {
  const known = installationAppCache.get(installationId);
  const cached = known ? gitHubAppConfig(known) : null;
  if (cached) return cached;
  // With one App there is nothing to choose
  const configs = gitHubAppConfigs();
  if (configs.length === 1) return configs[0];
  return (await findInstallation(installationId))?.config ?? null;
}

/** What the settings page shows of an App, to tell one from another. */
export interface GitHubAppDetails {
  appId: string;
  /** The App's name on GitHub. */
  name: string;
  /** The GitHub account that owns it: a private App installs only there. */
  owner: string;
}

/** The name and owner of each App, from GitHub, kept for ten minutes. */
export async function gitHubAppDetails(): Promise<GitHubAppDetails[]> {
  return Promise.all(
    gitHubAppConfigs().map(async (config) => {
      const cached = appDetailsCache.get(config.appId);
      if (cached && Date.now() < cached.expires) return cached.details;
      const fallback = { appId: config.appId, name: config.slug, owner: '' };
      try {
        const response = await gitHub('/app', appJwt(config));
        if (!response.ok) return fallback;
        const data = (await response.json()) as { name?: string; owner?: { login?: string } };
        const details = {
          appId: config.appId,
          name: data.name || config.slug,
          owner: data.owner?.login ?? '',
        };
        appDetailsCache.set(config.appId, { details, expires: Date.now() + 10 * 60 * 1000 });
        return details;
      } catch {
        return fallback;
      }
    })
  );
}

/** How cached GitHub issues name an installation's credential. */
export function installationCredential(installationId: number): string {
  return `app:${installationId}`;
}

/**
 * Project links are cached per user as well as per project: the read is the
 * user's own, so Azure DevOps has checked they can see the project, and a
 * cached link must not reach someone it would refuse.
 */
function propertyCacheKey(org: string, projectId: string, accessToken: string): string {
  const user = createHash('sha256').update(accessToken).digest('hex').slice(0, 16);
  return `${org.toLowerCase()}/${projectId}/${user}`;
}

/** Forget an installation's token and repositories, after GitHub reports a change to it. */
export function forgetInstallation(installationId: number): void {
  tokenCache.delete(installationId);
  reposCache.delete(installationId);
}

/**
 * GitHub's answer when the App cannot act on an installation at all: it was
 * uninstalled (404) or suspended (403) on GitHub. Kept apart from a failure to
 * reach GitHub, which may pass, because this one lasts until someone on
 * GitHub or in ZapDesk does something about it (#735).
 */
export class InstallationUnavailableError extends Error {
  constructor(
    readonly installationId: number,
    readonly reason: GitHubAppProblem['reason']
  ) {
    super(`GitHub installation ${installationId} is ${reason}`);
    this.name = 'InstallationUnavailableError';
  }
}

/** An hour-long token for reading one installation's repositories. */
export async function installationToken(
  config: GitHubAppConfig,
  installationId: number
): Promise<string> {
  const cached = tokenCache.get(installationId);
  if (cached && Date.now() < cached.expires) return cached.token;

  const response = await gitHub(
    `/app/installations/${installationId}/access_tokens`,
    appJwt(config),
    { method: 'POST' }
  );
  if (response.status === 404) throw new InstallationUnavailableError(installationId, 'removed');
  if (response.status === 403) {
    // 403 is also how GitHub refuses for other reasons; only say "suspended"
    // when GitHub does
    const body = await response.text().catch(() => '');
    if (/suspended/i.test(body)) {
      throw new InstallationUnavailableError(installationId, 'suspended');
    }
  }
  if (!response.ok) {
    throw new Error(`GitHub returned ${response.status} for an installation token`);
  }
  const data = (await response.json()) as { token: string; expires_at: string };
  const expires = new Date(data.expires_at).getTime() - TOKEN_REFRESH_MARGIN_MS;
  tokenCache.set(installationId, { token: data.token, expires });
  return data.token;
}

/** `owner/repo` of every repository the installation may read. */
export async function installationRepos(
  config: GitHubAppConfig,
  installationId: number
): Promise<string[]> {
  const cached = reposCache.get(installationId);
  if (cached && Date.now() < cached.expires) return cached.repos;

  const token = await installationToken(config, installationId);
  const repos: string[] = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(`/installation/repositories?per_page=100&page=${page}`, token);
    if (!response.ok) {
      throw new Error(`GitHub returned ${response.status} listing installation repositories`);
    }
    const data = (await response.json()) as { repositories?: Array<{ full_name: string }> };
    const batch = data.repositories ?? [];
    repos.push(...batch.map((repo) => repo.full_name));
    if (batch.length < 100) break;
    if (page === MAX_REPO_PAGES) {
      console.warn(
        `[GitHub App] Installation ${installationId} has more than ${MAX_REPO_PAGES * 100} repositories; the rest are not read.`
      );
    }
  }
  reposCache.set(installationId, { repos, expires: Date.now() + REPOS_CACHE_TTL_MS });
  return repos;
}

/** A repository the installation may read, as the settings page lists it. */
export interface InstallationRepo {
  /** GitHub's id for the repository: unlike the name, it is never reused. */
  id: number;
  fullName: string;
  private: boolean;
  archived: boolean;
  /** Open issues and pull requests together, as GitHub counts them. */
  openItems: number;
}

/**
 * Every repository the installation may read, with the details the settings
 * page shows. Not cached: an admin who has just given the App access to a
 * repository on GitHub expects to see it on the next load.
 */
export async function installationRepoDetails(
  config: GitHubAppConfig,
  installationId: number
): Promise<{ repos: InstallationRepo[]; complete: boolean }> {
  const token = await installationToken(config, installationId);
  const repos: InstallationRepo[] = [];
  // False when the page cap stopped the read: a save must not treat the
  // repositories past it as gone. Judged by GitHub's own total, so exactly
  // 1,000 repositories still counts as complete.
  let total: number | null = null;
  let ended = false;
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(`/installation/repositories?per_page=100&page=${page}`, token);
    if (!response.ok) {
      throw new Error(`GitHub returned ${response.status} listing installation repositories`);
    }
    const data = (await response.json()) as {
      total_count?: number;
      repositories?: Array<{
        id: number;
        full_name: string;
        private?: boolean;
        archived?: boolean;
        open_issues_count?: number;
      }>;
    };
    const batch = data.repositories ?? [];
    repos.push(
      ...batch.map((repo) => ({
        id: repo.id,
        fullName: repo.full_name,
        private: repo.private === true,
        archived: repo.archived === true,
        openItems: repo.open_issues_count ?? 0,
      }))
    );
    total ??= data.total_count ?? null;
    if (batch.length < 100) {
      ended = true;
      break;
    }
  }
  // Without a total, a short last page is the only sign the list ended
  const complete = total === null ? ended : repos.length >= total;
  // The list the issue mapping reads is now out of date as well
  reposCache.set(installationId, {
    repos: repos.map((repo) => repo.fullName),
    expires: Date.now() + REPOS_CACHE_TTL_MS,
  });
  return { repos, complete };
}

// ---------------------------------------------------------------- connect state

/** What a "Connect GitHub" link is for. Signed, so it cannot be changed or forged. */
export interface ConnectState {
  /** Azure DevOps organization. */
  org: string;
  /**
   * The project the connection is kept on. Empty when started from Admin →
   * GitHub: there the repositories are given projects after installing.
   */
  projectId: string;
  /** Who started it: the session user id. */
  user: string;
  /**
   * 'settings' when started from Settings → GitHub: the admin is sent back there,
   * and a new connection shows no repositories until some are ticked.
   */
  from?: 'settings';
  /** The App to install or sign in through, when not the default one. */
  appId?: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

function stateSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET || '';
  if (!secret) throw new Error('NEXTAUTH_SECRET is needed to sign GitHub connect links');
  return secret;
}

function stateSignature(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`github-connect:${payload}`).digest();
}

export function signConnectState(
  state: Omit<ConnectState, 'exp'>,
  now = Date.now(),
  secret = stateSecret()
): string {
  const payload = base64url(JSON.stringify({ ...state, exp: now + CONNECT_STATE_TTL_MS }));
  return `${payload}.${stateSignature(payload, secret).toString('base64url')}`;
}

/** The state, when it is ours, unchanged and not expired; otherwise null. */
export function verifyConnectState(
  value: string | null,
  now = Date.now(),
  secret = stateSecret()
): ConnectState | null {
  if (!value) return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return null;

  const expected = stateSignature(payload, secret);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  try {
    const state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ConnectState;
    if (typeof state.exp !== 'number' || now > state.exp) return null;
    if (!state.org || !state.user) return null;
    if (state.from !== undefined && state.from !== 'settings') return null;
    if (state.appId !== undefined && typeof state.appId !== 'string') return null;
    // Only Settings → GitHub may leave the project for later
    if (!state.projectId && state.from !== 'settings') return null;
    return state;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- installation grant

/**
 * Proof, for an hour after signing in to GitHub, that this user may connect
 * these installations to their DevOps organization.
 *
 * From Settings → GitHub nothing is saved when GitHub sends the admin back: the
 * repositories still need projects. Installation ids alone prove nothing
 * (anyone could type another company's), so the setup callback asks GitHub
 * which ones the user can reach, then signs this. The page hands it back when
 * listing and saving those installations' repositories.
 */
export interface InstallationGrant {
  /** Installations the user showed GitHub they can reach. */
  installationIds: number[];
  /** Their GitHub username, shown as "Connected as …". */
  login?: string;
  /** Their own account and organisations, for the page to offer. */
  accounts?: GitHubAccount[];
  /**
   * The fingerprint of each installation's repositories when the grant was
   * made (`repoListDigest`), by installation id. If the App's repositories
   * change, the grant no longer covers that installation.
   */
  repoDigests?: Record<string, string>;
  /** Azure DevOps organization. */
  org: string;
  /** The session user it was given to. */
  user: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

/** How long an admin has to tick repositories after installing. */
const GRANT_TTL_MS = 60 * 60 * 1000;

function grantSignature(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`github-grant:${payload}`).digest();
}

export function signInstallationGrant(
  grant: Omit<InstallationGrant, 'exp'>,
  now = Date.now(),
  secret = stateSecret()
): string {
  const payload = base64url(JSON.stringify({ ...grant, exp: now + GRANT_TTL_MS }));
  return `${payload}.${grantSignature(payload, secret).toString('base64url')}`;
}

/** The grant, when it is ours, unchanged, unexpired and for this user and organization. */
export function verifyInstallationGrant(
  value: string | null | undefined,
  expected: { org: string; user: string },
  now = Date.now(),
  secret?: string
): InstallationGrant | null {
  // Checked before the secret is read, so a request without a grant needs none
  if (!value) return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return null;

  const check = grantSignature(payload, secret ?? stateSecret());
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== check.length || !timingSafeEqual(given, check)) return null;

  try {
    const grant = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    ) as InstallationGrant;
    if (typeof grant.exp !== 'number' || now > grant.exp) return null;
    if (
      !Array.isArray(grant.installationIds) ||
      !grant.installationIds.every((id) => Number.isInteger(id) && id > 0)
    ) {
      return null;
    }
    if (grant.user !== expected.user) return null;
    if (String(grant.org).toLowerCase() !== expected.org.toLowerCase()) return null;
    return grant;
  } catch {
    return null;
  }
}

/**
 * Where to send an admin to sign in to GitHub through the App, so ZapDesk can
 * list the organisations they can reach that already have the App installed.
 * GitHub sends them back to the App's callback URL with a one-time code.
 */
export function authorizeUrl(config: GitHubAppConfig, state: string): string {
  return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(config.clientId)}&state=${encodeURIComponent(state)}`;
}

/**
 * Where to send an admin to install the App and pick repositories. With a
 * target, GitHub goes straight to that organisation or account.
 */
export function installUrl(config: GitHubAppConfig, state: string, targetId?: number): string {
  const app = `https://github.com/apps/${encodeURIComponent(config.slug)}/installations/new`;
  return targetId
    ? `${app}/permissions?target_id=${encodeURIComponent(String(targetId))}&state=${encodeURIComponent(state)}`
    : `${app}?state=${encodeURIComponent(state)}`;
}

/** A GitHub organisation the signed-in user may connect to ZapDesk. */
export interface GitHubAccount {
  id: number;
  login: string;
  /** Always 'Organization': personal accounts are not offered. */
  type: string;
  /** The App's installation on it. */
  installationId: number;
  /** The App that installation belongs to. */
  appId?: string;
}

/** What the GitHub user who just authorised the App may connect. */
export interface UserGitHub {
  /** Their GitHub username. */
  login: string;
  /**
   * Installations whose every repository this user administers. Only these
   * may be connected from a sign-in: being able to see one repository of an
   * installation is not enough to choose what shows from all of them.
   */
  manageableInstallationIds: number[];
  /** The fingerprint of each of those installations' repositories, by id. */
  repoDigests: Record<string, string>;
  /** The organisations behind those installations. */
  accounts: GitHubAccount[];
}

/**
 * The user's GitHub token for a one-time code from GitHub, or null when the
 * code could not be exchanged. The token is used and then dropped: ZapDesk
 * does not keep it.
 */
async function exchangeCode(config: GitHubAppConfig, code: string): Promise<string | null> {
  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
    }),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const tokenData = (await tokenResponse.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
  };
  if (!tokenResponse.ok || !tokenData.access_token) {
    console.warn('[GitHub App] Could not exchange the authorisation code:', tokenData.error);
    return null;
  }
  return tokenData.access_token;
}

/**
 * A short fingerprint of a set of repositories, by GitHub's ids (which, unlike
 * names, are never reused), ignoring order. A grant keeps one per
 * installation, so a repository added to the App after the user signed in is
 * noticed instead of shown to them, even one reusing a removed one's name.
 */
export function repoListDigest(repoIds: number[]): string {
  const list = repoIds.map(String).sort();
  return createHash('sha256').update(list.join('\n')).digest('hex').slice(0, 32);
}

/**
 * The fingerprint of the installation's repositories when the user
 * administers every one of them, or null when they do not.
 *
 * This is the proof that they may choose what shows from it. An organisation
 * owner administers every repository; so does someone who installed the App
 * on their own repositories. A collaborator who can only read one repository
 * does not pass, even though GitHub lists the installation for them.
 */
async function userAdministersInstallation(
  config: GitHubAppConfig,
  userToken: string,
  installationId: number
): Promise<string | null> {
  // How many repositories the App can read there
  const appToken = await installationToken(config, installationId);
  const all = await gitHub('/installation/repositories?per_page=1', appToken);
  if (!all.ok) return null;
  const total = ((await all.json()) as { total_count?: number }).total_count ?? 0;
  if (total === 0 || total > MAX_REPO_PAGES * 100) return null;

  // The ones this user can reach, each with their permission on it
  const ids: number[] = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(
      `/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
      userToken
    );
    if (!response.ok) return null;
    const data = (await response.json()) as {
      repositories?: Array<{ id?: number; permissions?: { admin?: boolean } }>;
    };
    const batch = data.repositories ?? [];
    if (batch.some((repo) => repo.permissions?.admin !== true)) return null;
    ids.push(...batch.map((repo) => repo.id ?? 0));
    if (batch.length < 100) break;
  }
  return ids.length === total && !ids.includes(0) ? repoListDigest(ids) : null;
}

/**
 * The GitHub organisations the user who just authorised the App may connect,
 * or null when the one-time code could not be exchanged or GitHub could not
 * list their installations.
 *
 * Installation ids arrive in the browser's URL, so on their own they prove
 * nothing. GitHub sends a one-time code with them, exchanged here for the
 * user's token; each installation that token can reach is then checked with
 * `userAdministersInstallation`.
 */
export async function userGitHub(
  config: GitHubAppConfig,
  code: string
): Promise<UserGitHub | null> {
  const token = await exchangeCode(config, code);
  if (!token) return null;

  type Account = { id?: number; login?: string; type?: string };
  const installations: Array<{ id: number; account?: Account }> = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(`/user/installations?per_page=100&page=${page}`, token);
    if (!response.ok) return null;
    const data = (await response.json()) as { installations?: typeof installations };
    const batch = data.installations ?? [];
    installations.push(...batch);
    if (batch.length < 100) break;
  }

  const me = await gitHub('/user', token).catch(() => null);
  const login = me?.ok ? (((await me.json()) as Account).login ?? '') : '';

  const accounts: GitHubAccount[] = [];
  const repoDigests: Record<string, string> = {};
  for (const installation of installations) {
    const account = installation.account;
    // ZapDesk connects organisations, not personal accounts
    if (!account?.id || !account.login || account.type === 'User') continue;
    try {
      const digest = await userAdministersInstallation(config, token, installation.id);
      if (digest) {
        repoDigests[String(installation.id)] = digest;
        accounts.push({
          id: account.id,
          login: account.login,
          type: 'Organization',
          installationId: installation.id,
          appId: config.appId,
        });
      }
    } catch (error) {
      console.warn(`[GitHub App] Could not check installation ${installation.id}:`, error);
    }
  }

  return {
    login,
    manageableInstallationIds: accounts.map((account) => account.installationId),
    repoDigests,
    accounts,
  };
}

/**
 * True when the GitHub user who just authorised the App can reach the
 * installation: the check the project page's Connect GitHub has always made.
 * It stops at the page that lists the installation.
 */
export async function userCanAccessInstallation(
  config: GitHubAppConfig,
  code: string,
  installationId: number
): Promise<boolean> {
  const token = await exchangeCode(config, code);
  if (!token) return false;
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(`/user/installations?per_page=100&page=${page}`, token);
    if (!response.ok) return false;
    const data = (await response.json()) as { installations?: Array<{ id: number }> };
    const batch = data.installations ?? [];
    if (batch.some((installation) => installation.id === installationId)) return true;
    if (batch.length < 100) return false;
  }
  return false;
}

// ---------------------------------------------------------------- DevOps project link

/** What is kept on the DevOps project. */
export interface ProjectInstallation {
  installationId: number;
  /** GitHub organisation or user the App is installed on, for display. */
  account: string;
  /**
   * The installation's repositories this project shows, chosen in Admin →
   * GitHub. Absent means all of them: what a connection made from the project
   * page, or before the choice existed, has always meant.
   */
  repos?: string[];
}

/** The last change queued for each project's link on this server, by org/project. */
const projectLinkQueues = new Map<string, Promise<void>>();

/**
 * Run a change to a project's GitHub link only after every change to the same
 * link already started on this server has finished (#743). Azure DevOps has no
 * lock or version check for project properties, so two saves at once could
 * each read the link, both find it unchanged, and the later write overwrite
 * the earlier one. Queued, the second save reads what the first wrote and is
 * refused (409) as a change made in between. Different projects never wait
 * for each other. Other servers are not covered: there the fresh read just
 * before each write still catches all but a change landing in that one gap.
 */
export async function withProjectLinkLock<T>(
  org: string,
  projectId: string,
  change: () => Promise<T>
): Promise<T> {
  const key = `${org.toLowerCase()}/${projectId.toLowerCase()}`;
  const previous = projectLinkQueues.get(key) ?? Promise.resolve();
  const run = previous.then(change);
  // The next change waits for this one to finish, whether it worked or not
  const done = run.then(
    () => undefined,
    () => undefined
  );
  projectLinkQueues.set(key, done);
  try {
    return await run;
  } finally {
    // Nothing queued behind it: forget the project, so the map does not grow
    if (projectLinkQueues.get(key) === done) projectLinkQueues.delete(key);
  }
}

function propertiesUrl(org: string, projectId: string): string {
  return `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects/${encodeURIComponent(projectId)}/properties`;
}

function parseInstallation(value: unknown): ProjectInstallation | null {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    const installationId = Number(parsed?.installationId);
    if (!Number.isInteger(installationId) || installationId <= 0) return null;
    const link: ProjectInstallation = { installationId, account: String(parsed?.account ?? '') };
    if (Array.isArray(parsed?.repos)) {
      link.repos = parsed.repos.filter((repo: unknown): repo is string => typeof repo === 'string');
    }
    return link;
  } catch {
    return null;
  }
}

/** The GitHub installation connected to a DevOps project, read with the user's token. */
export async function readProjectInstallation(
  org: string,
  projectId: string,
  accessToken: string,
  /** Skip the cached copy: for the read just before a change is written. */
  { fresh = false }: { fresh?: boolean } = {}
): Promise<ProjectInstallation | null> {
  const key = propertyCacheKey(org, projectId, accessToken);
  const cached = propertyCache.get(key);
  if (!fresh && cached && Date.now() < cached.expires) return cached.value;

  const response = await fetch(
    `${propertiesUrl(org, projectId)}?keys=${encodeURIComponent(INSTALLATION_PROPERTY)}&api-version=7.1-preview.1`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    const error = new Error(`Azure DevOps returned ${response.status} reading project properties`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  const data = (await response.json()) as { value?: Array<{ name: string; value: unknown }> };
  const property = data.value?.find((entry) => entry.name === INSTALLATION_PROPERTY);
  const value = property ? parseInstallation(property.value) : null;
  propertyCache.set(key, { value, expires: Date.now() + PROPERTY_CACHE_TTL_MS });
  return value;
}

/**
 * Connect (or, with null, disconnect) a project's GitHub installation, with the
 * user's own token. Azure DevOps refuses unless they may edit the project, so
 * that check is DevOps's, not ours.
 */
export async function writeProjectInstallation(
  org: string,
  projectId: string,
  accessToken: string,
  value: ProjectInstallation | null
): Promise<void> {
  const operation = value
    ? [{ op: 'add', path: `/${INSTALLATION_PROPERTY}`, value: JSON.stringify(value) }]
    : [{ op: 'remove', path: `/${INSTALLATION_PROPERTY}` }];
  let response: Response;
  try {
    response = await fetch(`${propertiesUrl(org, projectId)}?api-version=7.1-preview.1`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json-patch+json',
      },
      body: JSON.stringify(operation),
      signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
    });
  } finally {
    // Every user's cached copy of this project's link may now be out of date,
    // even when the write timed out: Azure DevOps may still have saved it, and
    // the next read must ask Azure DevOps rather than show the old copy
    const prefix = `${org.toLowerCase()}/${projectId}/`;
    for (const key of propertyCache.keys()) {
      if (key.startsWith(prefix)) propertyCache.delete(key);
    }
  }
  // Removing a property that is not there is not an error worth showing
  if (!response.ok && !(value === null && response.status === 404)) {
    const error = new Error(`Azure DevOps returned ${response.status} saving project properties`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
}

/** True when the user may edit the project, and so connect GitHub to it. */
export async function canManageProject(
  org: string,
  projectId: string,
  accessToken: string
): Promise<boolean> {
  try {
    const response = await fetch(
      `https://dev.azure.com/${encodeURIComponent(org)}/_apis/security/permissionevaluationbatch?api-version=7.1-preview.1`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alwaysAllowAdministrators: false,
          evaluations: [
            {
              securityNamespaceId: PROJECT_NAMESPACE_ID,
              token: `$PROJECT:vstfs:///Classification/TeamProject/${projectId}`,
              permissions: PROJECT_GENERIC_WRITE,
            },
          ],
        }),
        signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
      }
    );
    if (!response.ok) return false;
    const data = (await response.json()) as { evaluations?: Array<{ value?: boolean }> };
    return data.evaluations?.[0]?.value === true;
  } catch {
    return false;
  }
}

/**
 * Which of the projects the user may edit, in one Azure DevOps call. Any
 * failure reads as "may not": the page then offers nothing it cannot save.
 */
export async function manageableProjects(
  org: string,
  projectIds: string[],
  accessToken: string
): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set();
  try {
    const response = await fetch(
      `https://dev.azure.com/${encodeURIComponent(org)}/_apis/security/permissionevaluationbatch?api-version=7.1-preview.1`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alwaysAllowAdministrators: false,
          evaluations: projectIds.map((projectId) => ({
            securityNamespaceId: PROJECT_NAMESPACE_ID,
            token: `$PROJECT:vstfs:///Classification/TeamProject/${projectId}`,
            permissions: PROJECT_GENERIC_WRITE,
          })),
        }),
        signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
      }
    );
    if (!response.ok) return new Set();
    const data = (await response.json()) as { evaluations?: Array<{ value?: boolean }> };
    return new Set(projectIds.filter((_, index) => data.evaluations?.[index]?.value === true));
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------- issues source

export interface AppRepoMapping {
  /** DevOps project name to the repositories its installation can read. */
  projectRepos: Record<string, string[]>;
  /** Installation token per repository, keyed in lower case. */
  tokens: Record<string, string>;
  /** The installation each repository in `tokens` is read through. */
  installations: Record<string, number>;
  /** Repositories (or installations) that could not be read. */
  failed: string[];
  /**
   * Entries of `failed` that failed because the installation was removed or
   * suspended on GitHub, so the warning can say why and what to do (#735).
   */
  problems: GitHubAppProblem[];
}

/**
 * The repositories connected to each of the given projects, with a token for
 * each. Only the projects passed in are looked at, so a caller passing the
 * projects a user can see never reaches an installation of one they cannot.
 */
export async function appProjectRepos(
  org: string,
  projects: DevOpsProject[],
  accessToken: string
): Promise<AppRepoMapping> {
  const mapping: AppRepoMapping = {
    projectRepos: {},
    tokens: {},
    installations: {},
    failed: [],
    problems: [],
  };

  // In project name order, the order the GitHub page uses too: a repository
  // two projects claim then shows under the same project in both places,
  // whichever GitHub read happens to finish first
  const ordered = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const links = await Promise.allSettled(
    ordered.map((project) => readProjectInstallation(org, project.id, accessToken))
  );

  const reads = await Promise.all(
    links.map(async (link, index) => {
      if (link.status !== 'fulfilled' || !link.value) return null;
      const value = link.value;
      try {
        // Each installation is read through the App it belongs to
        const config = await installationApp(value.installationId);
        // None of the server's Apps has it any more: it was uninstalled
        if (!config) throw new InstallationUnavailableError(value.installationId, 'removed');
        const [repos, token] = await Promise.all([
          installationRepos(config, value.installationId),
          installationToken(config, value.installationId),
        ]);
        return { project: ordered[index], link: value, repos, token };
      } catch (error) {
        console.error(
          `[GitHub App] Could not read installation ${value.installationId} for ${ordered[index].name}:`,
          error
        );
        const problem = error instanceof InstallationUnavailableError ? error.reason : null;
        return { project: ordered[index], link: value, error: true as const, problem };
      }
    })
  );

  for (const read of reads) {
    if (!read) continue;
    if ('error' in read) {
      const name = read.link.account ? `${read.link.account}/*` : read.project.name;
      // Projects connected to the same account fail together; list it once.
      if (!mapping.failed.some((f) => f.toLowerCase() === name.toLowerCase())) {
        mapping.failed.push(name);
        if (read.problem) mapping.problems.push({ name, reason: read.problem });
      }
      continue;
    }
    // Only the repositories ticked for this project, when a choice was made.
    // Matched against what the installation can still read, so one removed
    // from it on GitHub drops out here too.
    const chosen = read.link.repos?.map((repo) => repo.toLowerCase());
    const shown = chosen
      ? read.repos.filter((repo) => chosen.includes(repo.toLowerCase()))
      : read.repos;
    if (shown.length > 0) mapping.projectRepos[read.project.name] = shown;
    for (const repo of shown) {
      const key = repo.toLowerCase();
      if (key in mapping.tokens) continue;
      mapping.tokens[key] = read.token;
      mapping.installations[key] = read.link.installationId;
    }
  }

  return mapping;
}

/** True when a webhook delivery carries GitHub's signature for our secret. */
export function verifyWebhookSignature(
  body: string,
  signatureHeader: string | null,
  secret: string
): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
