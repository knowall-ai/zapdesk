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
import type { DevOpsProject } from '@/types';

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

/** The App's settings, or null when the App is not set up on this server. */
export function gitHubAppConfig(): GitHubAppConfig | null {
  const appId = (process.env.GITHUB_APP_ID || '').trim();
  // App Service settings cannot hold line breaks, so they may be written as \n
  const privateKey = (process.env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const slug = (process.env.GITHUB_APP_SLUG || '').trim();
  const clientId = (process.env.GITHUB_APP_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GITHUB_APP_CLIENT_SECRET || '').trim();
  if (!appId || !privateKey || !slug || !clientId || !clientSecret) return null;
  return {
    appId,
    privateKey,
    slug,
    clientId,
    clientSecret,
    webhookSecret: (process.env.GITHUB_APP_WEBHOOK_SECRET || '').trim() || undefined,
  };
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

/** For tests: forget cached tokens, repository lists and project links. */
export function clearGitHubAppCaches(): void {
  tokenCache.clear();
  reposCache.clear();
  propertyCache.clear();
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
): Promise<InstallationRepo[]> {
  const token = await installationToken(config, installationId);
  const repos: InstallationRepo[] = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const response = await gitHub(`/installation/repositories?per_page=100&page=${page}`, token);
    if (!response.ok) {
      throw new Error(`GitHub returned ${response.status} listing installation repositories`);
    }
    const data = (await response.json()) as {
      repositories?: Array<{
        full_name: string;
        private?: boolean;
        archived?: boolean;
        open_issues_count?: number;
      }>;
    };
    const batch = data.repositories ?? [];
    repos.push(
      ...batch.map((repo) => ({
        fullName: repo.full_name,
        private: repo.private === true,
        archived: repo.archived === true,
        openItems: repo.open_issues_count ?? 0,
      }))
    );
    if (batch.length < 100) break;
  }
  // The list the issue mapping reads is now out of date as well
  reposCache.set(installationId, {
    repos: repos.map((repo) => repo.fullName),
    expires: Date.now() + REPOS_CACHE_TTL_MS,
  });
  return repos;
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

/** A GitHub organisation or personal account the signed-in user can use. */
export interface GitHubAccount {
  id: number;
  login: string;
  /** 'Organization' or 'User'. */
  type: string;
  /**
   * True when the user is an owner (admin) of it, null when GitHub did not
   * say. Only admins can install the App; others can only ask an owner.
   */
  admin: boolean | null;
  /** The App's installation on it, when it has one the user can reach. */
  installationId?: number;
}

/** What the GitHub user who just authorised the App can reach. */
export interface UserGitHub {
  /** Their GitHub username. */
  login: string;
  /**
   * Installations of this App they can reach. GitHub counts one as reachable
   * when the user can see even one of its repositories, so this alone does not
   * make them an owner of it.
   */
  installationIds: number[];
  /**
   * The installations on organisations they own (admin). Only these may be
   * connected from a sign-in: an owner chose what the App can read there.
   */
  ownedInstallationIds: number[];
  /** The organisations they own, with the App's installation if any. */
  accounts: GitHubAccount[];
}

/**
 * What the GitHub user who just authorised the App can reach, or null when
 * the one-time code could not be exchanged.
 *
 * Installation ids arrive in the browser's URL, so on their own they prove
 * nothing: anyone could paste another company's. GitHub sends a one-time code
 * with them, which is exchanged here for the user's token; that token lists
 * only the installations the user can reach. The token is used here and then
 * dropped: ZapDesk does not keep it.
 */
export async function userGitHub(
  config: GitHubAppConfig,
  code: string
): Promise<UserGitHub | null> {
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
  const token = tokenData.access_token;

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

  const accounts: GitHubAccount[] = [];
  const add = (account: Account, type: string, admin: boolean | null) => {
    if (!account.id || !account.login) return;
    if (accounts.some((known) => known.id === account.id)) return;
    const installation = installations.find((i) => i.account?.id === account.id);
    accounts.push({
      id: account.id,
      login: account.login,
      type,
      admin,
      ...(installation ? { installationId: installation.id } : {}),
    });
  };

  let login = '';
  try {
    const me = await gitHub('/user', token);
    // Only the username: ZapDesk connects organisations, not personal accounts
    if (me.ok) login = ((await me.json()) as Account).login ?? '';
    // The organisations they own. Without the role ZapDesk cannot tell an owner
    // from someone who can see one repository, so it lists none: the
    // organisation can still be connected through GitHub's install page.
    const memberships = await gitHub('/user/memberships/orgs?state=active&per_page=100', token);
    if (memberships.ok) {
      const list = (await memberships.json()) as Array<{
        role?: string;
        organization?: Account;
      }>;
      for (const membership of list) {
        if (membership.organization && membership.role === 'admin') {
          add(membership.organization, 'Organization', true);
        }
      }
    } else {
      console.warn(
        `[GitHub App] GitHub returned ${memberships.status} listing the user's organisations`
      );
    }
  } catch (error) {
    console.warn('[GitHub App] Could not list the GitHub accounts:', error);
  }

  return {
    login,
    installationIds: installations.map((installation) => installation.id),
    ownedInstallationIds: accounts.flatMap((account) =>
      account.installationId ? [account.installationId] : []
    ),
    accounts,
  };
}

/** True when the GitHub user who just authorised the App can reach the installation. */
export async function userCanAccessInstallation(
  config: GitHubAppConfig,
  code: string,
  installationId: number
): Promise<boolean> {
  return (await userGitHub(config, code))?.installationIds.includes(installationId) ?? false;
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
  accessToken: string
): Promise<ProjectInstallation | null> {
  const key = propertyCacheKey(org, projectId, accessToken);
  const cached = propertyCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.value;

  const response = await fetch(
    `${propertiesUrl(org, projectId)}?keys=${encodeURIComponent(INSTALLATION_PROPERTY)}&api-version=7.1-preview.1`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    throw new Error(`Azure DevOps returned ${response.status} reading project properties`);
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
  const response = await fetch(`${propertiesUrl(org, projectId)}?api-version=7.1-preview.1`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json-patch+json',
    },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(DEVOPS_TIMEOUT_MS),
  });
  // Every user's cached copy of this project's link is now out of date
  const prefix = `${org.toLowerCase()}/${projectId}/`;
  for (const key of propertyCache.keys()) {
    if (key.startsWith(prefix)) propertyCache.delete(key);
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
}

/**
 * The repositories connected to each of the given projects, with a token for
 * each. Only the projects passed in are looked at, so a caller passing the
 * projects a user can see never reaches an installation of one they cannot.
 */
export async function appProjectRepos(
  config: GitHubAppConfig,
  org: string,
  projects: DevOpsProject[],
  accessToken: string
): Promise<AppRepoMapping> {
  const mapping: AppRepoMapping = { projectRepos: {}, tokens: {}, installations: {}, failed: [] };

  const links = await Promise.allSettled(
    projects.map((project) => readProjectInstallation(org, project.id, accessToken))
  );

  await Promise.all(
    links.map(async (link, index) => {
      if (link.status !== 'fulfilled' || !link.value) return;
      const project = projects[index];
      try {
        const [repos, token] = await Promise.all([
          installationRepos(config, link.value.installationId),
          installationToken(config, link.value.installationId),
        ]);
        // Only the repositories ticked for this project, when a choice was made.
        // Matched against what the installation can still read, so one removed
        // from it on GitHub drops out here too.
        const chosen = link.value.repos?.map((repo) => repo.toLowerCase());
        const shown = chosen ? repos.filter((repo) => chosen.includes(repo.toLowerCase())) : repos;
        if (shown.length > 0) mapping.projectRepos[project.name] = shown;
        for (const repo of shown) {
          const key = repo.toLowerCase();
          if (key in mapping.tokens) continue;
          mapping.tokens[key] = token;
          mapping.installations[key] = link.value.installationId;
        }
      } catch (error) {
        console.error(
          `[GitHub App] Could not read installation ${link.value.installationId} for ${project.name}:`,
          error
        );
        mapping.failed.push(link.value.account ? `${link.value.account}/*` : project.name);
      }
    })
  );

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
