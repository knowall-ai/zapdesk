/**
 * GitHub issues shown beside Azure DevOps work items (#447).
 *
 * Read-only, and server-side only: issues are fetched with one token held by
 * the server (`GITHUB_TOKEN`), the same way email ingest uses the DevOps PAT.
 * Which repositories belong to which DevOps project comes from
 * `GITHUB_PROJECT_REPOS`. Which GitHub account is which DevOps user comes from
 * the username each person saves on their Microsoft profile (#455), and from
 * `GITHUB_USER_MAP`, which wins.
 */

import type { DevOpsProject, Organization, Ticket, User } from '@/types';
import { linkedIssueRefs } from './github-linked-issues';
import { gitHubStartUnknown, gitHubStatusFor, gitHubTicketStatus } from './github-process';
import { CLOSED_WINDOW_DAYS, type ClosedWindow } from './closed-window';

const GITHUB_API_URL = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
/** Ceiling on open issues read per repository (5 requests). */
const MAX_OPEN_PAGES = 5;
/**
 * Ceiling on pages read for a whole organization, open and closed alike. The
 * pages include pull requests, which are dropped afterwards.
 */
const MAX_ORG_PAGES = 10;
/** Ceiling on search pages read for the open pull requests past those caps. */
const MAX_OLDER_PULL_PAGES = 3;
/**
 * How far back closed issues are read for the "recently" views and the boards'
 * Closed column.
 *
 * It matches the Kanban board's own closed window (#6713) on purpose. The two
 * sources sit in one column, and a board showing a fortnight of DevOps work
 * beside a week of GitHub work would be telling two different stories about
 * the same question.
 *
 * `since` on the GitHub API filters on the issue's last update, not on when it
 * was closed, so this is a coarse bound -- the same arrangement as the DevOps
 * side, where the WIQL bounds ChangedDate and the closed date is applied per
 * item afterwards. An issue updated inside the span but closed long before it
 * is read and then dropped by `boardGitHubTickets`.
 */
const CLOSED_LOOKBACK_MS = CLOSED_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * The `since` bound for reading closed issues, or null for every one of them.
 *
 * Null is the "All" choice on the board (#6713). It is page-capped like any
 * other read here, so it means "as far back as the caps reach" and not
 * literally every closed issue: 500 for a named repository, 1,000 for an
 * `owner/*` entry, oldest lost first, with a warning in the log. The board's
 * hint and the docs say so too -- a DevOps `All` really is unbounded, and the
 * two must not be described as if they were the same thing.
 */
export function closedIssuesSince(
  window: ClosedWindow = 'recent',
  /**
   * The day the board is showing. Today unless a `?date=` asked for an earlier
   * one, in which case the clock is the wrong thing to count back from: the
   * DevOps half of the column bounds that day, so counting back from *now*
   * would fetch a window that has nothing to do with the board, and a GitHub
   * issue closed inside it but untouched since would never be read at all.
   */
  boardDate: Date = new Date()
): string | null {
  if (window === 'all') return null;
  return new Date(boardDate.getTime() - CLOSED_LOOKBACK_MS).toISOString();
}

/**
 * The board day as `YYYY-MM-DD`, for the issues cache key.
 *
 * A day rather than the instant: keying on the instant would miss the cache on
 * every single request, and keying on nothing would let a historical board and
 * today's board answer for each other.
 */
export function boardDayKey(boardDate: Date = new Date()): string {
  return boardDate.toISOString().slice(0, 10);
}
/**
 * How long a repository's issues are reused. The token's rate limit is shared
 * by every ZapDesk user, so a page reload must not cost a round of requests.
 */
const ISSUES_CACHE_TTL_MS = 60 * 1000;

/** How long the DevOps user list behind `GITHUB_USER_MAP` is reused. */
const DEVOPS_USERS_CACHE_TTL_MS = 10 * 60 * 1000;
/**
 * How long the GitHub usernames saved on profiles are reused. Reading them
 * walks the whole tenant's user list. Saving a username clears this cache.
 */
const LINKED_ACCOUNTS_CACHE_TTL_MS = 10 * 60 * 1000;
/** After a failed read, how long to wait before asking Graph again. */
const LINKED_ACCOUNTS_RETRY_MS = 60 * 1000;

/** A GitHub username: letters, digits and single hyphens, up to 39 characters. */
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** `owner/repo`, with the characters GitHub allows in each half. */
const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** `owner/*`: every repository of a GitHub organization. */
const ORG_WILDCARD_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/\*$/;

/** True for a valid GitHub username. */
export function isGitHubLogin(value: string): boolean {
  return LOGIN_PATTERN.test(value);
}

/**
 * A GitHub username as typed, or null when it is not one. Accepts a leading
 * `@` and a pasted profile link such as `https://github.com/username`.
 */
export function normalizeGitHubLogin(input: string): string | null {
  const login = input
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '');
  return isGitHubLogin(login) ? login : null;
}

/** True for an `owner/*` entry, which stands for a whole GitHub organization. */
export function isOrgWildcard(entry: string): boolean {
  return ORG_WILDCARD_PATTERN.test(entry);
}

export interface GitHubUser {
  id: number;
  login: string;
  avatar_url?: string;
  /** Present on a single-issue read; the list endpoints leave it off. */
  name?: string | null;
}

/** The fields of a GitHub REST issue that ZapDesk reads. */
export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  /** Markdown. Read for a pull request's closing references only. */
  body?: string | null;
  state: string;
  /** `completed` or `not_planned` on a closed issue; null on an open one. */
  state_reason?: string | null;
  html_url: string;
  user: GitHubUser | null;
  assignee?: GitHubUser | null;
  assignees?: GitHubUser[] | null;
  labels?: Array<string | { name?: string | null }> | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  // Present only on pull requests, which the issues endpoint also returns
  pull_request?: unknown;
  // Present when issues are listed for a whole organization
  repository?: { full_name?: string | null } | null;
}

export class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

/**
 * Read the project to repositories mapping from `GITHUB_PROJECT_REPOS`.
 *
 * The value is JSON: `{"Project name": ["owner/repo", "owner/other"]}`. An
 * entry of `owner/*` stands for every repository of that GitHub organization.
 * A key of `org/Project` binds the entry to that Azure DevOps organisation; a
 * plain project name means the default organisation (see
 * {@link projectReposForOrg}).
 * A single entry may be given as a plain string. Anything unusable is
 * dropped with a warning rather than failing every request: one mistyped
 * repository should not take the valid ones down with it.
 */
export function parseProjectRepos(raw: string | undefined): Record<string, string[]> {
  const value = (raw || '').trim();
  if (!value) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    console.warn('[GitHub] GITHUB_PROJECT_REPOS is not valid JSON; no GitHub issues are shown.');
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.warn('[GitHub] GITHUB_PROJECT_REPOS must be a JSON object of project to repositories.');
    return {};
  }

  const mapping: Record<string, string[]> = {};
  for (const [project, repos] of Object.entries(parsed)) {
    const list = typeof repos === 'string' ? [repos] : Array.isArray(repos) ? repos : [];
    const valid: string[] = [];
    for (const repo of list) {
      const name = typeof repo === 'string' ? repo.trim() : '';
      if (REPO_PATTERN.test(name) || ORG_WILDCARD_PATTERN.test(name)) {
        if (!valid.includes(name)) valid.push(name);
      } else {
        console.warn(
          `[GitHub] GITHUB_PROJECT_REPOS: ignoring ${JSON.stringify(repo)} for project "${project}"; expected "owner/repo" or "owner/*".`
        );
      }
    }
    const key = project.trim();
    const parts = key.split('/');
    // Azure DevOps project names cannot contain "/", so a key has at most one:
    // the one between the organisation and the project
    if (parts.length > 2 || parts.some((part) => !part.trim())) {
      console.warn(
        `[GitHub] GITHUB_PROJECT_REPOS: ignoring project ${JSON.stringify(project)}; expected "Project" or "organisation/Project".`
      );
      continue;
    }
    if (key && valid.length > 0) mapping[key] = valid;
  }
  return mapping;
}

/**
 * The part of the `GITHUB_PROJECT_REPOS` mapping that applies to one Azure
 * DevOps organisation, keyed by project name (#771).
 *
 * The mapping is read with the server token, so it must not follow a project
 * name into another organisation: someone who can see a project of the same
 * name there would get the mapped repositories. A key of `org/Project` applies
 * only to that organisation; a plain `Project` only to the default one
 * (`AZURE_DEVOPS_ORG`). Organisation names match without regard to case, as
 * Azure DevOps treats them.
 */
export function projectReposForOrg(
  mapping: Record<string, string[]>,
  org: string,
  defaultOrg: string | undefined = process.env.AZURE_DEVOPS_ORG
): Record<string, string[]> {
  const wanted = org.trim().toLowerCase();
  const isDefault = !!wanted && wanted === (defaultOrg || '').trim().toLowerCase();
  const scoped: Record<string, string[]> = {};
  for (const [key, repos] of Object.entries(mapping)) {
    const slash = key.indexOf('/');
    const keyOrg = slash === -1 ? null : key.slice(0, slash).trim().toLowerCase();
    const project = slash === -1 ? key : key.slice(slash + 1).trim();
    if (keyOrg === null ? !isDefault : keyOrg !== wanted) continue;
    // Own keys only: a project named "constructor" must not read Object's
    const merged = Object.hasOwn(scoped, project) ? scoped[project] : [];
    for (const repo of repos) if (!merged.includes(repo)) merged.push(repo);
    scoped[project] = merged;
  }
  return scoped;
}

/**
 * Read the GitHub username to DevOps user mapping from `GITHUB_USER_MAP`.
 *
 * The value is JSON: `{"github-username": "DevOps display name"}`. Nothing
 * links a GitHub account to a DevOps user, so without it the same person shows
 * up twice: once under each name. Usernames are keyed in lower case, because
 * GitHub treats them without regard to case. Unusable entries are dropped with
 * a warning.
 */
export function parseUserMap(raw: string | undefined): Record<string, string> {
  const value = (raw || '').trim();
  if (!value) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    console.warn('[GitHub] GITHUB_USER_MAP is not valid JSON; GitHub usernames are shown as is.');
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.warn('[GitHub] GITHUB_USER_MAP must be a JSON object of GitHub username to name.');
    return {};
  }

  const mapping: Record<string, string> = {};
  for (const [login, name] of Object.entries(parsed)) {
    const username = login.trim();
    const displayName = typeof name === 'string' ? name.trim() : '';
    if (LOGIN_PATTERN.test(username) && displayName) {
      mapping[username.toLowerCase()] = displayName;
    } else {
      console.warn(
        `[GitHub] GITHUB_USER_MAP: ignoring ${JSON.stringify(login)}; expected a GitHub username and a name.`
      );
    }
  }
  return mapping;
}

/** A person who saved a GitHub username on their Microsoft profile. */
export interface LinkedGitHubPerson {
  /** The username as saved. */
  login: string;
  displayName: string;
  email: string;
}

/** What is needed to show a GitHub account as the DevOps user it belongs to. */
export interface GitHubPeople {
  /** GitHub username, in lower case, to DevOps display name. */
  userMap: Record<string, string>;
  /** DevOps users to take the id, address and avatar from, when they could be read. */
  devOpsUsers?: User[];
  /** GitHub username, in lower case, to the person who saved it on their profile. */
  linkedAccounts?: Record<string, LinkedGitHubPerson>;
}

/** Key people by username in lower case. The first to claim a username keeps it. */
export function indexLinkedAccounts(
  accounts: LinkedGitHubPerson[]
): Record<string, LinkedGitHubPerson> {
  const index: Record<string, LinkedGitHubPerson> = {};
  for (const account of accounts) {
    const key = account.login.trim().toLowerCase();
    if (!isGitHubLogin(key)) continue;
    if (index[key]) {
      console.warn(
        `[GitHub] GitHub username ${account.login} is saved on more than one profile; using the first.`
      );
      continue;
    }
    index[key] = account;
  }
  return index;
}

export interface GitHubIssuesConfig {
  token: string;
  projectRepos: Record<string, string[]>;
  userMap: Record<string, string>;
}

/** The server token and mappings, or null when the token or the repositories are missing. */
export function gitHubIssuesConfig(): GitHubIssuesConfig | null {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (!token) return null;
  const projectRepos = parseProjectRepos(process.env.GITHUB_PROJECT_REPOS);
  if (Object.keys(projectRepos).length === 0) return null;
  return { token, projectRepos, userMap: parseUserMap(process.env.GITHUB_USER_MAP) };
}

/**
 * A GitHub account as the person to show.
 *
 * An account in `GITHUB_USER_MAP` takes the DevOps display name, so the Kanban
 * board groups its issues with that person's DevOps work. When the DevOps user
 * of that name is known it is used whole, which also makes "assigned to me"
 * views match.
 *
 * Otherwise an account someone saved on their profile becomes that person: the
 * DevOps user with their email address (or, failing that, the only one with
 * their name) when known, else their profile name and address. Any other account is shown by
 * its GitHub username.
 */
export function gitHubUserToPerson(account: GitHubUser, people?: GitHubPeople): User {
  const gitHubPerson: User = {
    id: `github:${account.id}`,
    displayName: account.login,
    email: '',
    avatarUrl: account.avatar_url,
  };

  const mappedName = people?.userMap[account.login.toLowerCase()];
  if (!mappedName) return linkedPerson(account, gitHubPerson, people);

  const devOpsUser = people?.devOpsUsers?.find(
    (user) => user.displayName?.toLowerCase() === mappedName.toLowerCase()
  );
  if (!devOpsUser) return { ...gitHubPerson, displayName: mappedName };

  return {
    id: devOpsUser.id,
    displayName: devOpsUser.displayName,
    email: devOpsUser.email || '',
    avatarUrl: devOpsUser.avatarUrl ?? account.avatar_url,
  };
}

/** The person who saved this GitHub username on their profile, if anyone did. */
function linkedPerson(account: GitHubUser, gitHubPerson: User, people?: GitHubPeople): User {
  const linked = people?.linkedAccounts?.[account.login.toLowerCase()];
  if (!linked) return gitHubPerson;

  const email = linked.email.toLowerCase();
  const name = linked.displayName.toLowerCase();
  // A name only identifies someone when no one else has it; two people of
  // the same name would otherwise share issues and "assigned to me" views.
  const sameName = people?.devOpsUsers?.filter((user) => user.displayName?.toLowerCase() === name);
  const devOpsUser =
    (email && people?.devOpsUsers?.find((user) => user.email?.toLowerCase() === email)) ||
    (sameName?.length === 1 ? sameName[0] : undefined);
  if (devOpsUser) {
    return {
      id: devOpsUser.id,
      displayName: devOpsUser.displayName,
      email: devOpsUser.email || linked.email,
      avatarUrl: devOpsUser.avatarUrl ?? account.avatar_url,
    };
  }

  return { ...gitHubPerson, displayName: linked.displayName, email: linked.email };
}

const devOpsUsersCache = new Map<string, { users: User[]; timestamp: number }>();

/** For tests: forget every cached DevOps user list. */
export function clearDevOpsUsersCache(): void {
  devOpsUsersCache.clear();
}

/**
 * The DevOps users of an organization, for matching `GITHUB_USER_MAP` names.
 *
 * Best effort: listing users needs a permission not every signed-in user has,
 * and a failure here only means mapped people are shown by name without their
 * DevOps identity. An empty answer is not cached, so the next request by
 * someone who can list users fills it in.
 */
export async function devOpsUsersForGitHub(
  devOpsOrg: string,
  load: () => Promise<User[]>
): Promise<User[]> {
  const cached = devOpsUsersCache.get(devOpsOrg);
  if (cached && Date.now() - cached.timestamp < DEVOPS_USERS_CACHE_TTL_MS) return cached.users;
  try {
    const users = await load();
    if (users.length > 0) devOpsUsersCache.set(devOpsOrg, { users, timestamp: Date.now() });
    return users;
  } catch (error) {
    console.error('[GitHub] Could not list DevOps users for GITHUB_USER_MAP:', error);
    return [];
  }
}

/** Saved usernames per Entra tenant: one tenant's people must never show in another's. */
const linkedAccountsCache = new Map<
  string,
  { accounts: Record<string, LinkedGitHubPerson>; expires: number }
>();

/**
 * Forget the saved GitHub usernames of a tenant (all tenants when none is
 * given), so a username just saved is used at once.
 */
export function clearLinkedAccountsCache(tenant?: string): void {
  if (tenant === undefined) linkedAccountsCache.clear();
  else linkedAccountsCache.delete(tenant);
}

/**
 * The GitHub usernames people saved on their profiles, keyed in lower case.
 *
 * Best effort: reading them needs the app's Graph permission, and a failure
 * only means those people are shown by their GitHub username. A failure is
 * remembered briefly so every request does not walk the tenant again.
 */
export async function linkedGitHubAccounts(
  load: () => Promise<LinkedGitHubPerson[]>,
  tenant = ''
): Promise<Record<string, LinkedGitHubPerson>> {
  const cached = linkedAccountsCache.get(tenant);
  if (cached && Date.now() < cached.expires) {
    return cached.accounts;
  }
  try {
    const accounts = indexLinkedAccounts(await load());
    linkedAccountsCache.set(tenant, {
      accounts,
      expires: Date.now() + LINKED_ACCOUNTS_CACHE_TTL_MS,
    });
    return accounts;
  } catch (error) {
    console.error('[GitHub] Could not read the GitHub usernames saved on profiles:', error);
    linkedAccountsCache.set(tenant, {
      accounts: {},
      expires: Date.now() + LINKED_ACCOUNTS_RETRY_MS,
    });
    return {};
  }
}

/** Map a GitHub issue onto the ticket shape the list already renders. */
export function gitHubIssueToTicket(
  issue: GitHubIssue,
  repo: string,
  project: string,
  organization?: Organization,
  people?: GitHubPeople,
  /** Whether an open pull request closes it; undefined when not known. */
  hasOpenPullRequest?: boolean
): Ticket {
  const assignee = issue.assignee ?? issue.assignees?.[0] ?? undefined;
  const author = issue.user ? gitHubUserToPerson(issue.user, people) : null;
  const labels = (issue.labels || [])
    .map((label) => (typeof label === 'string' ? label : label.name || ''))
    .filter(Boolean);

  // The GitHub process template, rather than open -> Open and closed ->
  // Closed: an issue can be In Progress or Pending like anything else (#567).
  const facts = {
    state: issue.state,
    stateReason: issue.state_reason,
    labels,
    hasAssignee: Boolean(assignee),
    hasOpenPullRequest,
  };
  const state = gitHubStatusFor(facts);

  return {
    // GitHub's own id, negated: unique across repositories, and it can never
    // collide with a DevOps work item id, which is always positive.
    id: -issue.id,
    workItemId: issue.number,
    source: 'github',
    sourceUrl: issue.html_url,
    sourceRef: `${repo}#${issue.number}`,
    title: issue.title,
    // The body is Markdown and the ticket views render HTML. The row links to
    // GitHub for the detail, so it is not carried over.
    description: '',
    status: gitHubTicketStatus(state),
    devOpsState: state,
    ...(gitHubStartUnknown(facts) ? { startUnknown: true } : {}),
    workItemType: 'Issue',
    requester: {
      id: author?.id ?? 'github:unknown',
      displayName: author?.displayName || 'Unknown',
      email: author?.email ?? '',
      timezone: '',
      tags: [],
      avatarUrl: author?.avatarUrl,
    },
    assignee: assignee ? gitHubUserToPerson(assignee, people) : undefined,
    organization,
    tags: labels,
    createdAt: new Date(issue.created_at),
    updatedAt: new Date(issue.updated_at),
    resolvedAt: issue.closed_at ? new Date(issue.closed_at) : undefined,
    devOpsUrl: issue.html_url,
    project,
    comments: [],
  };
}

/**
 * One page of issues. `scope` is `owner/repo` for a repository, or `owner/*`
 * for every repository of an organization the token can read.
 */
/**
 * The `labels` filter for a closed-issue read, or nothing (#708).
 *
 * The Tickets tab only shows issues with the ticket label, so it asks GitHub
 * for closed ones with that label alone. Reading every closed issue and pull
 * request and filtering afterwards ran an organization past the page cap,
 * and left older labelled issues unread. Open issues are still read in full,
 * so the page can tell "no issue carries the label" from "no issues" (#607).
 */
function closedLabelClause(closedLabel?: string): string {
  return closedLabel ? `&labels=${encodeURIComponent(closedLabel)}` : '';
}

/** An open pull request, reduced to the issues it says it closes. */
interface OpenPullLinks {
  /** `owner/repo` the pull request is in. */
  repo: string;
  /** `owner/repo#123`, lower-cased. */
  issues: string[];
}

/** What an open listing says about pull requests. */
interface OpenPulls {
  openPulls: OpenPullLinks[];
  /** False when some open pull requests may be missing from `openPulls`. */
  pullsComplete: boolean;
}

/** The headers of every GitHub read here. */
const readHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
});

/** The issues each open pull request in a listing closes; those that close none are left out. */
function pullLinks(items: GitHubIssue[], repoOf: (item: GitHubIssue) => string | null | undefined) {
  const links: OpenPullLinks[] = [];
  for (const item of items) {
    const repo = item.pull_request ? repoOf(item) : null;
    if (!repo) continue;
    const issues = linkedIssueRefs(item, repo);
    if (issues.length > 0) links.push({ repo, issues });
  }
  return links;
}

/**
 * The open pull requests an issue listing holds, and the older ones it missed.
 *
 * GitHub's issues endpoint returns pull requests too, with their description,
 * so knowing which issues have one costs no request of its own. Only when the
 * listing hit its page cap are the rest asked for, and since it is newest
 * first, the rest is what was created up to the last item read: normally one
 * search. A search that fails leaves the answer unknown rather than "none",
 * and never fails the issues themselves, so a caller can start this and read
 * on while it runs. One deadline covers every page.
 */
async function openPullsOf(
  scope: string,
  token: string,
  open: GitHubIssue[],
  capped: boolean
): Promise<OpenPulls> {
  const wholeOrg = isOrgWildcard(scope);
  const openPulls = pullLinks(open, (item) => (wholeOrg ? item.repository?.full_name : scope));
  if (!capped) return { openPulls, pullsComplete: true };

  const qualifier = wholeOrg ? `org:${scope.slice(0, -2)}` : `repo:${scope}`;
  const query = encodeURIComponent(
    `${qualifier} is:pr is:open created:<=${open[open.length - 1].created_at}`
  );
  const signal = AbortSignal.timeout(GITHUB_TIMEOUT_MS);
  try {
    for (let page = 1; page <= MAX_OLDER_PULL_PAGES; page++) {
      const response = await fetch(
        `${GITHUB_API_URL}/search/issues?q=${query}&sort=created&order=desc&per_page=${PAGE_SIZE}&page=${page}`,
        { headers: readHeaders(token), signal }
      );
      if (!response.ok)
        throw new GitHubApiError(response.status, `GitHub returned ${response.status}`);
      const data = (await response.json()) as {
        items?: Array<GitHubIssue & { repository_url?: string }>;
        incomplete_results?: boolean;
      };
      if (!Array.isArray(data.items) || data.incomplete_results) break;
      openPulls.push(
        ...pullLinks(
          data.items,
          (item: GitHubIssue & { repository_url?: string }) =>
            item.repository_url?.split('/repos/')[1]
        )
      );
      if (data.items.length < PAGE_SIZE) return { openPulls, pullsComplete: true };
    }
    console.warn(`[GitHub] Not every open pull request in ${scope} could be read.`);
  } catch (error) {
    console.error(`[GitHub] Failed to read the older open pull requests in ${scope}:`, error);
  }
  return { openPulls, pullsComplete: false };
}

async function fetchIssuePage(scope: string, token: string, query: string): Promise<GitHubIssue[]> {
  const url = isOrgWildcard(scope)
    ? `${GITHUB_API_URL}/orgs/${scope.slice(0, -2)}/issues?filter=all&${query}`
    : `${GITHUB_API_URL}/repos/${scope}/issues?${query}`;
  const response = await fetch(url, {
    headers: readHeaders(token),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });

  if (!response.ok) {
    const rateLimited =
      (response.status === 403 || response.status === 429) &&
      response.headers.get('x-ratelimit-remaining') === '0';
    throw new GitHubApiError(
      response.status,
      rateLimited
        ? `GitHub rate limit reached while reading ${scope}`
        : `GitHub returned ${response.status} for ${scope}`
    );
  }

  const data: unknown = await response.json();
  return Array.isArray(data) ? (data as GitHubIssue[]) : [];
}

/**
 * Open issues in a repository, plus closed ones updated since `closedSince`
 * (null for every closed issue the page caps reach).
 *
 * Pull requests are dropped: GitHub's issues endpoint returns them too.
 */
export async function fetchRepoIssues(
  repo: string,
  token: string,
  closedSince: string | null = closedIssuesSince(),
  closedLabel?: string
): Promise<GitHubIssue[]> {
  return (await readRepoIssues(repo, token, closedSince, closedLabel)).issues;
}

/**
 * `fetchRepoIssues`, saying whether a page cap was reached (#705).
 *
 * The caps bound each request, since every ZapDesk user shares the token's
 * rate limit, so a repository past them is read only in part. `truncated`
 * says so, so the page can warn rather than show a short list as complete.
 */
export async function readRepoIssues(
  repo: string,
  token: string,
  closedSince: string | null = closedIssuesSince(),
  closedLabel?: string
): Promise<CachedIssues> {
  const issues: GitHubIssue[] = [];
  let truncated = false;

  for (let page = 1; page <= MAX_OPEN_PAGES; page++) {
    const batch = await fetchIssuePage(
      repo,
      token,
      `state=open&per_page=${PAGE_SIZE}&page=${page}`
    );
    issues.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    if (page === MAX_OPEN_PAGES) {
      truncated = true;
      console.warn(
        `[GitHub] ${repo} has more than ${MAX_OPEN_PAGES * PAGE_SIZE} open items; the rest are not shown.`
      );
    }
  }
  // Not awaited yet: the closed pages are read meanwhile, and it never rejects.
  const pulls = openPullsOf(repo, token, issues, truncated);

  const sinceClause = closedSince ? `&since=${encodeURIComponent(closedSince)}` : '';
  for (let page = 1; page <= MAX_OPEN_PAGES; page++) {
    const batch = await fetchIssuePage(
      repo,
      token,
      `state=closed${sinceClause}${closedLabelClause(closedLabel)}&per_page=${PAGE_SIZE}&page=${page}`
    );
    issues.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    if (page === MAX_OPEN_PAGES) {
      truncated = true;
      console.warn(
        `[GitHub] ${repo} has more than ${MAX_OPEN_PAGES * PAGE_SIZE} closed items in the window read; the rest are not shown.`
      );
    }
  }

  return { issues: issues.filter((issue) => !issue.pull_request), truncated, ...(await pulls) };
}

/**
 * Open issues in every repository of an organization, plus closed ones
 * updated since `closedSince`. `wildcard` is the `owner/*` entry.
 *
 * One request stream for the whole organization, rather than two requests per
 * repository: an organization can have more repositories than the token's
 * rate limit would stand. Each issue carries the repository it belongs to.
 *
 * The stream is newest first and capped at `MAX_ORG_PAGES` pages per state,
 * shared by every repository in the organization. Past the cap, the quieter
 * repositories drop off the end without any error, which looks exactly like a
 * repository with no issues (#621). `truncated` says the cap was reached, so
 * the caller can tell the user rather than show a short list as complete.
 */
export async function fetchOrgIssues(
  wildcard: string,
  token: string,
  closedSince: string | null = closedIssuesSince(),
  closedLabel?: string
): Promise<CachedIssues> {
  const issues: GitHubIssue[] = [];
  let pulls: Promise<OpenPulls> | undefined;
  const sinceClause = closedSince ? `&since=${encodeURIComponent(closedSince)}` : '';
  let truncated = false;

  for (const query of [
    'state=open',
    `state=closed${sinceClause}${closedLabelClause(closedLabel)}`,
  ]) {
    for (let page = 1; page <= MAX_ORG_PAGES; page++) {
      const batch = await fetchIssuePage(
        wildcard,
        token,
        `${query}&per_page=${PAGE_SIZE}&page=${page}`
      );
      issues.push(...batch);
      if (batch.length < PAGE_SIZE) break;
      if (page === MAX_ORG_PAGES) {
        truncated = true;
        console.warn(
          `[GitHub] ${wildcard} has more than ${MAX_ORG_PAGES * PAGE_SIZE} items (${query.split('&')[0]}); the rest are not shown.`
        );
      }
    }
    // After the first pass `issues` holds the open listing alone. Not awaited
    // yet: the closed pages are read meanwhile, and it never rejects.
    pulls ??= openPullsOf(wildcard, token, issues, truncated);
  }

  return {
    issues: issues.filter((issue) => !issue.pull_request && issue.repository?.full_name),
    truncated,
    ...((await pulls) ?? { openPulls: [], pullsComplete: false }),
  };
}

/**
 * Cached issues, keyed by the credential that read them, the repository and
 * the closed window (`credential|owner/repo|window`).
 *
 * Two GitHub App installations, or an installation and the server token, never
 * share an entry: each read is checked by GitHub with its own credential. The
 * window is in the key for the same reason the board's cache key carries
 * `showUnassigned` -- the two reads hold different issues, so sharing an entry
 * would answer "All" with the fortnight's worth somebody else had already
 * fetched (#6713). The board day is in it too, so a board asked for an earlier
 * date and today's board cannot answer for one another.
 */
const issuesCache = new Map<string, CachedIssues & { timestamp: number }>();

/** One repository's (or organization's) issues, and whether a page cap cut them short. */
interface CachedIssues extends OpenPulls {
  issues: GitHubIssue[];
  truncated: boolean;
}

/** A token for reading a repository, and a stable name for it (e.g. `app:12`). */
export interface GitHubCredential {
  token: string;
  id: string;
}

/** The credential of repositories read with the server's own `GITHUB_TOKEN`. */
const SERVER_CREDENTIAL = 'server';

/**
 * The credential and repository a cache key names. Split rather than sliced:
 * the key has three segments now, and `everything after the first bar` would
 * read the repository as `owner/repo|window` and match nothing (#6713).
 * Neither a credential id nor a repository contains a bar.
 */
function keyParts(key: string): { credential: string; repo: string } {
  const [credential = '', repo = ''] = key.split('|');
  return { credential, repo: repo.toLowerCase() };
}

/** For tests: forget every cached repository. */
export function clearGitHubIssuesCache(): void {
  issuesCache.clear();
}

/**
 * Forget one repository's issues, and its organisation's `owner/*` entry, so
 * the next load reads them again. Used when GitHub reports a change.
 */
export function forgetRepoIssues(fullName: string): void {
  const repo = fullName.toLowerCase();
  const wildcard = `${repo.split('/')[0]}/*`;
  for (const key of issuesCache.keys()) {
    const { repo: lower } = keyParts(key);
    if (lower === repo || lower === wildcard) issuesCache.delete(key);
  }
}

/** Forget everything read with one credential, e.g. a GitHub App installation that changed. */
export function forgetCredentialIssues(credential: string): void {
  for (const key of issuesCache.keys()) {
    if (keyParts(key).credential === credential) issuesCache.delete(key);
  }
}

async function cachedRepoIssues(
  repo: string,
  token: string,
  credential: string,
  closedWindow: ClosedWindow = 'recent',
  boardDate: Date = new Date(),
  closedLabel?: string
): Promise<CachedIssues> {
  // The board day is only part of the key for the bounded window. "All" has no
  // `since` bound at all, so its read is identical whatever day the board is
  // showing -- keying it by day would miss the cache on every step through a
  // history and repeat the same paged reads against a rate limit every ZapDesk
  // user shares.
  const dayKey = closedWindow === 'all' ? 'any-day' : boardDayKey(boardDate);
  // The label last, and encoded: it holds different issues, so it must not
  // share an entry, and keyParts splits on '|'.
  const key = `${credential}|${repo.toLowerCase()}|${closedWindow}|${dayKey}|${encodeURIComponent(closedLabel ?? '')}`;
  const cached = issuesCache.get(key);
  if (cached && Date.now() - cached.timestamp < ISSUES_CACHE_TTL_MS) {
    return cached;
  }
  const closedSince = closedIssuesSince(closedWindow, boardDate);
  const read: CachedIssues = isOrgWildcard(repo)
    ? await fetchOrgIssues(repo, token, closedSince, closedLabel)
    : await readRepoIssues(repo, token, closedSince, closedLabel);
  issuesCache.set(key, { ...read, timestamp: Date.now() });
  return read;
}

/**
 * The label that marks a GitHub issue as a support ticket (#568).
 *
 * The Tickets tab is for support tickets, and for DevOps that has always meant
 * the `ticket` tag. GitHub had no equivalent filter, so every open issue in
 * every mapped repository -- feature work, bugs, tech debt -- was listed
 * beside the real tickets, which buried them.
 */
export function gitHubTicketLabel(): string {
  // Trimmed before the fallback, not after: a value of "   " is truthy, so
  // falling back afterwards left the label as the empty string. No tag
  // matches that, and the Tickets tab would have quietly lost every GitHub
  // ticket rather than saying anything was wrong.
  return (process.env.GITHUB_TICKET_LABEL?.trim() || 'ticket').toLowerCase();
}

/**
 * Whether an issue carries that label.
 *
 * Filtered here rather than with `labels=` on the GitHub query. The Kanban
 * boards need every issue, and they read the same cache: asking GitHub a
 * second time for the labelled subset would be more requests, not fewer, and
 * two caches that can disagree about the same repository.
 */
export function isGitHubSupportTicket(ticket: { tags?: readonly string[] | null }): boolean {
  const label = gitHubTicketLabel();
  return (ticket.tags ?? []).some((tag) => tag.trim().toLowerCase() === label);
}

export interface GitHubTicketsResult {
  tickets: Ticket[];
  /** Repositories that could not be read; the rest are still returned. */
  failedRepos: string[];
  /**
   * Mapping entries read only in part, so some of their issues may be missing:
   * an `owner/*` organization with more issues than one read takes (#621), or
   * a named repository past its own page caps (#705).
   */
  truncatedRepos: string[];
}

/**
 * GitHub issues for the given DevOps projects, as tickets.
 *
 * Only projects in `projects` are considered, so a caller passing the projects
 * a user can see in DevOps never returns issues mapped to a project they
 * cannot. Project names match case-insensitively. A repository mapped to more
 * than one project is listed under the first.
 *
 * An `owner/*` entry brings in every repository of that organization, except
 * the ones the mapping names for a project: those stay with their project, and
 * so stay hidden from a caller who cannot see it.
 *
 * `devOpsUsers` are the users whose identity a mapped or linked GitHub account
 * takes, and `linkedAccounts` the usernames people saved on their profiles.
 */
export async function getGitHubTickets(
  projects: DevOpsProject[],
  devOpsOrg: string,
  config: {
    token: string;
    projectRepos: Record<string, string[]>;
    userMap?: Record<string, string>;
    /**
     * The credential for a repository, when it is not `token` (a GitHub App
     * installation's). `id` names it, so cached issues are kept apart per credential.
     */
    credentialFor?: (repo: string) => GitHubCredential | undefined;
    /** Projects that may have more repositories than `projectRepos` lists, by name. */
    failedProjects?: string[];
  },
  devOpsUsers?: User[],
  linkedAccounts?: Record<string, LinkedGitHubPerson>,
  /**
   * How far back closed issues are read (#6713). The default is the bounded
   * window, so every caller but the board keeps the read it always had.
   */
  closedWindow: ClosedWindow = 'recent',
  /** The day the board is showing, so a historical board reads its own window. */
  boardDate: Date = new Date(),
  /**
   * Read only closed issues with this label (#708). The Tickets tab passes the
   * ticket label; the boards pass nothing, since they show every issue.
   */
  closedLabel?: string
): Promise<GitHubTicketsResult> {
  const people: GitHubPeople = { userMap: config.userMap ?? {}, devOpsUsers, linkedAccounts };
  const byName = new Map(projects.map((p) => [p.name.toLowerCase(), p]));
  const targets: Array<{ repo: string; project: DevOpsProject }> = [];
  const seen = new Set<string>();

  // Every repository the mapping names, whether or not the caller can see its
  // project: a wildcard must not hand those out under another project.
  const namedRepos = new Set(
    Object.values(config.projectRepos)
      .flat()
      .filter((entry) => !isOrgWildcard(entry))
      .map((entry) => entry.toLowerCase())
  );

  for (const [projectName, repos] of Object.entries(config.projectRepos)) {
    const project = byName.get(projectName.toLowerCase());
    if (!project) continue;
    for (const repo of repos) {
      const key = repo.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ repo, project });
    }
  }

  const settled = await Promise.allSettled(
    targets.map(({ repo }) => {
      const credential = config.credentialFor?.(repo);
      return credential
        ? cachedRepoIssues(
            repo,
            credential.token,
            credential.id,
            closedWindow,
            boardDate,
            closedLabel
          )
        : cachedRepoIssues(
            repo,
            config.token,
            SERVER_CREDENTIAL,
            closedWindow,
            boardDate,
            closedLabel
          );
    })
  );

  /** A wildcard leaves a repository the mapping names to that project. */
  const namedElsewhere = (repo: string) =>
    namedRepos.has(repo.toLowerCase()) || seen.has(repo.toLowerCase());

  // Every issue an open pull request closes, across all the repositories read,
  // since a pull request can close an issue in another one.
  const withOpenPull = new Set<string>();
  // Projects with a repository whose open pull requests were not all read. One
  // of them may close an issue in a sibling repository, so none of the
  // project's issues can be said to have no pull request.
  const partialProjects = new Set<string>();
  // A GitHub App connection that failed left its repositories out of the
  // mapping altogether, so there is no read below to notice it by.
  for (const name of config.failedProjects ?? []) {
    const project = byName.get(name.toLowerCase());
    if (project) partialProjects.add(project.id);
  }
  settled.forEach((result, index) => {
    if (result.status === 'rejected' || !result.value.pullsComplete) {
      partialProjects.add(targets[index].project.id);
    }
    if (result.status === 'rejected') return;
    const wholeOrg = isOrgWildcard(targets[index].repo);
    for (const pull of result.value.openPulls) {
      if (wholeOrg && namedElsewhere(pull.repo)) continue;
      for (const ref of pull.issues) withOpenPull.add(ref);
    }
  });

  const tickets: Ticket[] = [];
  const failedRepos: string[] = [];
  const truncatedRepos: string[] = [];
  settled.forEach((result, index) => {
    const { repo, project } = targets[index];
    if (result.status === 'rejected') {
      console.error(`[GitHub] Failed to read issues from ${repo}:`, result.reason);
      failedRepos.push(repo);
      return;
    }
    if (result.value.truncated) truncatedRepos.push(repo);
    const organization: Organization = {
      id: project.id,
      name: project.name,
      devOpsProject: project.name,
      devOpsOrg,
      tags: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const wholeOrg = isOrgWildcard(repo);
    for (const issue of result.value.issues) {
      const issueRepo = wholeOrg ? issue.repository?.full_name : repo;
      if (!issueRepo) continue;
      if (wholeOrg && namedElsewhere(issueRepo)) continue;
      const linked = withOpenPull.has(`${issueRepo.toLowerCase()}#${issue.number}`);
      tickets.push(
        gitHubIssueToTicket(
          issue,
          issueRepo,
          project.name,
          organization,
          people,
          // Not found in a partial read is unknown, not "none".
          linked || (partialProjects.has(project.id) ? undefined : false)
        )
      );
    }
  });

  return { tickets, failedRepos, truncatedRepos };
}
