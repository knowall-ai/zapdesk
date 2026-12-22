import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  clearDevOpsUsersCache,
  clearGitHubIssuesCache,
  clearLinkedAccountsCache,
  indexLinkedAccounts,
  linkedGitHubAccounts,
  normalizeGitHubLogin,
  devOpsUsersForGitHub,
  fetchOrgIssues,
  fetchRepoIssues,
  readRepoIssues,
  closedIssuesSince,
  boardDayKey,
  forgetCredentialIssues,
  getGitHubTickets,
  gitHubIssueToTicket,
  gitHubIssuesConfig,
  gitHubTicketLabel,
  gitHubUserToPerson,
  isGitHubSupportTicket,
  parseProjectRepos,
  parseUserMap,
  projectReposForOrg,
  type GitHubIssue,
} from './github-issues';
import { CLOSED_WINDOW_DAYS } from './closed-window';
import type { DevOpsProject, User } from '@/types';

// GitHub issues beside DevOps work items (#447). GitHub is mocked at fetch; the
// mapping, the conversion and the per-repository failure handling are real.

const issue = (overrides: Partial<GitHubIssue> = {}): GitHubIssue => ({
  id: 9001,
  number: 12,
  title: 'Export fails on large files',
  state: 'open',
  html_url: 'https://github.com/acme/portal/issues/12',
  user: { id: 1, login: 'dana', avatar_url: 'https://avatars.example.test/1' },
  assignee: null,
  assignees: [],
  labels: [{ name: 'bug' }, 'customer'],
  created_at: '2026-10-01T09:00:00Z',
  updated_at: '2026-10-08T10:30:00Z',
  closed_at: null,
  ...overrides,
});

const project = (name: string, id = name.toLowerCase()): DevOpsProject => ({
  id,
  name,
  url: '',
  state: 'wellFormed',
});

describe('parseProjectRepos', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads a project to repositories mapping', () => {
    expect(
      parseProjectRepos('{"Internal": ["acme/portal", "acme/api"], "Contoso": "acme/contoso"}')
    ).toEqual({ Internal: ['acme/portal', 'acme/api'], Contoso: ['acme/contoso'] });
  });

  it.each([undefined, '', '   '])('is empty when unset (%j)', (raw) => {
    expect(parseProjectRepos(raw)).toEqual({});
  });

  it.each(['{not json', '["acme/portal"]', '"acme/portal"', 'null'])(
    'is empty, with a warning, for %j',
    (raw) => {
      expect(parseProjectRepos(raw)).toEqual({});
      expect(console.warn).toHaveBeenCalled();
    }
  );

  // The repository name goes into a GitHub API path.
  it('drops anything that is not owner/repo and keeps the rest', () => {
    const mapping = parseProjectRepos(
      JSON.stringify({
        Internal: ['acme/portal', 'acme/portal/../../user', 'no-slash', 42, 'acme/portal'],
        Empty: ['../etc'],
      })
    );
    expect(mapping).toEqual({ Internal: ['acme/portal'] });
    expect(console.warn).toHaveBeenCalled();
  });

  it('keeps organisation/Project keys and drops ones that cannot be a DevOps project', () => {
    const mapping = parseProjectRepos(
      JSON.stringify({
        'contoso/Internal': ['acme/portal'],
        'contoso/a/b': ['acme/api'],
        '/Internal': ['acme/web'],
        'contoso/': ['acme/docs'],
      })
    );
    expect(mapping).toEqual({ 'contoso/Internal': ['acme/portal'] });
    expect(console.warn).toHaveBeenCalled();
  });
});

// The server mapping is read with the server token, so it must not follow a
// project name into another DevOps organisation (#771).
describe('projectReposForOrg', () => {
  const mapping = {
    Internal: ['acme/portal'],
    'Fabrikam/Internal': ['acme/fabrikam'],
    'contoso/Support': ['acme/*'],
  };

  it('applies plain project names to the default organisation only', () => {
    expect(projectReposForOrg(mapping, 'Contoso', 'contoso')).toEqual({
      Internal: ['acme/portal'],
      Support: ['acme/*'],
    });
  });

  it('gives another organisation only the entries named for it', () => {
    expect(projectReposForOrg(mapping, 'fabrikam', 'contoso')).toEqual({
      Internal: ['acme/fabrikam'],
    });
    expect(projectReposForOrg(mapping, 'northwind', 'contoso')).toEqual({});
  });

  it('applies plain names nowhere when there is no default organisation', () => {
    // '' rather than undefined, which would fall back to AZURE_DEVOPS_ORG
    expect(projectReposForOrg(mapping, 'contoso', '')).toEqual({ Support: ['acme/*'] });
  });

  it('keeps a project named like an Object member', () => {
    expect(
      projectReposForOrg(
        { constructor: ['acme/portal'], toString: ['acme/api'] },
        'contoso',
        'contoso'
      )
    ).toEqual({ constructor: ['acme/portal'], toString: ['acme/api'] });
  });

  it('merges a plain and a named entry for the same project', () => {
    expect(
      projectReposForOrg(
        { Internal: ['acme/portal'], 'contoso/Internal': ['acme/portal', 'acme/api'] },
        'contoso',
        'contoso'
      )
    ).toEqual({ Internal: ['acme/portal', 'acme/api'] });
  });
});

describe('gitHubIssuesConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('needs both the token and a mapping', () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GITHUB_PROJECT_REPOS', '{"Internal": ["acme/portal"]}');
    expect(gitHubIssuesConfig()).toBeNull();

    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.stubEnv('GITHUB_PROJECT_REPOS', '');
    expect(gitHubIssuesConfig()).toBeNull();

    vi.stubEnv('GITHUB_PROJECT_REPOS', '{"Internal": ["acme/portal"]}');
    expect(gitHubIssuesConfig()).toEqual({
      token: 'token',
      projectRepos: { Internal: ['acme/portal'] },
      userMap: {},
    });
  });

  it('reads the username mapping when one is set', () => {
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.stubEnv('GITHUB_PROJECT_REPOS', '{"Internal": ["acme/portal"]}');
    vi.stubEnv('GITHUB_USER_MAP', '{"Dana-Dev": "Dana Scully"}');
    expect(gitHubIssuesConfig()?.userMap).toEqual({ 'dana-dev': 'Dana Scully' });
  });
});

describe('parseUserMap', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('is empty when unset', () => {
    expect(parseUserMap(undefined)).toEqual({});
    expect(parseUserMap('  ')).toEqual({});
  });

  it('keys usernames in lower case and trims names', () => {
    expect(parseUserMap('{"Dana-Dev": " Dana Scully ", "sam7": "Sam Carter"}')).toEqual({
      'dana-dev': 'Dana Scully',
      sam7: 'Sam Carter',
    });
  });

  it.each(['not json', '[]', '"dana"', 'null'])('ignores %s', (raw) => {
    expect(parseUserMap(raw)).toEqual({});
  });

  it('drops entries that are not a username and a name, keeping the rest', () => {
    const mapping = parseUserMap(
      '{"dana": "Dana Scully", "not a login": "X", "sam": 7, "alex": "  "}'
    );
    expect(mapping).toEqual({ dana: 'Dana Scully' });
    expect(console.warn).toHaveBeenCalledTimes(3);
  });
});

describe('gitHubUserToPerson', () => {
  const account = { id: 7, login: 'Dana-Dev', avatar_url: 'https://avatars.example.test/7' };
  const devOpsUsers: User[] = [
    {
      id: 'devops-42',
      displayName: 'Dana Scully',
      email: 'dana@example.test',
      avatarUrl: 'https://devops.example.test/avatar/42',
    },
  ];

  it('shows an unmapped account by its GitHub username', () => {
    expect(gitHubUserToPerson(account)).toEqual({
      id: 'github:7',
      displayName: 'Dana-Dev',
      email: '',
      avatarUrl: 'https://avatars.example.test/7',
    });
    expect(gitHubUserToPerson(account, { userMap: { sam: 'Sam Carter' } }).displayName).toBe(
      'Dana-Dev'
    );
  });

  it('becomes the DevOps user of the mapped name, whatever the case', () => {
    const person = gitHubUserToPerson(account, {
      userMap: { 'dana-dev': 'dana scully' },
      devOpsUsers,
    });
    expect(person).toEqual(devOpsUsers[0]);
  });

  it('takes just the mapped name when the DevOps user is not known', () => {
    const person = gitHubUserToPerson(account, { userMap: { 'dana-dev': 'Dana Scully' } });
    expect(person).toEqual({
      id: 'github:7',
      displayName: 'Dana Scully',
      email: '',
      avatarUrl: 'https://avatars.example.test/7',
    });
  });
});

describe('normalizeGitHubLogin', () => {
  it('takes a username as typed, an @handle or a profile link', () => {
    expect(normalizeGitHubLogin('  Dana-Dev ')).toBe('Dana-Dev');
    expect(normalizeGitHubLogin('@dana-dev')).toBe('dana-dev');
    expect(normalizeGitHubLogin('https://github.com/dana-dev/')).toBe('dana-dev');
    expect(normalizeGitHubLogin('github.com/dana-dev')).toBe('dana-dev');
  });

  it('refuses anything that is not a username', () => {
    expect(normalizeGitHubLogin('')).toBeNull();
    expect(normalizeGitHubLogin('dana dev')).toBeNull();
    expect(normalizeGitHubLogin('https://github.com/acme/portal')).toBeNull();
    expect(normalizeGitHubLogin('a'.repeat(40))).toBeNull();
  });
});

describe('people linked on their profiles (#455)', () => {
  const account = { id: 7, login: 'Dana-Dev', avatar_url: 'https://avatars.example.test/7' };
  const dana = { login: 'dana-dev', displayName: 'Dana Scully', email: 'dana@example.test' };
  const devOpsUser: User = {
    id: 'devops-42',
    displayName: 'Dana K. Scully',
    email: 'Dana@Example.test',
    avatarUrl: 'https://devops.example.test/avatar/42',
  };

  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('keys usernames in lower case and keeps the first claim', () => {
    const index = indexLinkedAccounts([
      { login: 'Dana-Dev', displayName: 'Dana Scully', email: 'dana@example.test' },
      { login: 'dana-dev', displayName: 'Someone Else', email: 'else@example.test' },
      { login: 'not a login', displayName: 'X', email: '' },
    ]);
    expect(Object.keys(index)).toEqual(['dana-dev']);
    expect(index['dana-dev'].displayName).toBe('Dana Scully');
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('becomes the DevOps user with the same email address', () => {
    const person = gitHubUserToPerson(account, {
      userMap: {},
      linkedAccounts: { 'dana-dev': dana },
      devOpsUsers: [devOpsUser],
    });
    expect(person).toEqual(devOpsUser);
  });

  it('falls back to the DevOps user of the same name', () => {
    const person = gitHubUserToPerson(account, {
      userMap: {},
      linkedAccounts: { 'dana-dev': { ...dana, email: 'other@example.test' } },
      devOpsUsers: [{ ...devOpsUser, displayName: 'Dana Scully', email: '' }],
    });
    expect(person.id).toBe('devops-42');
    expect(person.email).toBe('other@example.test');
  });

  it('does not pick between two DevOps users of the same name', () => {
    const person = gitHubUserToPerson(account, {
      userMap: {},
      linkedAccounts: { 'dana-dev': { ...dana, email: 'other@example.test' } },
      devOpsUsers: [
        { id: 'devops-1', displayName: 'Dana Scully', email: 'one@example.test' },
        { id: 'devops-2', displayName: 'dana scully', email: 'two@example.test' },
      ],
    });
    expect(person.id).toBe('github:7');
    expect(person.displayName).toBe('Dana Scully');
    expect(person.email).toBe('other@example.test');
  });

  it('takes the profile name and address when no DevOps user matches', () => {
    const person = gitHubUserToPerson(account, {
      userMap: {},
      linkedAccounts: { 'dana-dev': dana },
    });
    expect(person).toEqual({
      id: 'github:7',
      displayName: 'Dana Scully',
      email: 'dana@example.test',
      avatarUrl: 'https://avatars.example.test/7',
    });
  });

  it('lets GITHUB_USER_MAP win over a saved username', () => {
    const person = gitHubUserToPerson(account, {
      userMap: { 'dana-dev': 'Dana From Config' },
      linkedAccounts: { 'dana-dev': dana },
    });
    expect(person.displayName).toBe('Dana From Config');
  });

  it('leaves accounts nobody linked as their GitHub username', () => {
    const person = gitHubUserToPerson(
      { id: 8, login: 'sam7' },
      { userMap: {}, linkedAccounts: { 'dana-dev': dana } }
    );
    expect(person.displayName).toBe('sam7');
  });
});

describe('linkedGitHubAccounts', () => {
  const dana = { login: 'Dana-Dev', displayName: 'Dana Scully', email: 'dana@example.test' };

  beforeEach(() => {
    clearLinkedAccountsCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reads the profiles once, and again after the cache is cleared', async () => {
    const load = vi.fn().mockResolvedValue([dana]);
    expect(await linkedGitHubAccounts(load)).toEqual({ 'dana-dev': dana });
    await linkedGitHubAccounts(load);
    expect(load).toHaveBeenCalledTimes(1);

    clearLinkedAccountsCache();
    await linkedGitHubAccounts(load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('answers empty when Graph refuses, and asks again a minute later', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValueOnce(new Error('forbidden')).mockResolvedValue([dana]);
    expect(await linkedGitHubAccounts(load)).toEqual({});
    expect(await linkedGitHubAccounts(load)).toEqual({});
    expect(load).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61 * 1000);
    expect(await linkedGitHubAccounts(load)).toEqual({ 'dana-dev': dana });
  });
});

describe('devOpsUsersForGitHub', () => {
  const users: User[] = [{ id: 'devops-42', displayName: 'Dana Scully', email: '' }];

  beforeEach(() => {
    clearDevOpsUsersCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('reuses the list for an organization', async () => {
    const load = vi.fn().mockResolvedValue(users);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual(users);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual(users);
    expect(load).toHaveBeenCalledTimes(1);

    await devOpsUsersForGitHub('other', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('answers empty when the list cannot be read, and tries again next time', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('forbidden')).mockResolvedValue(users);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual([]);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual(users);
  });

  it('does not keep an empty list', async () => {
    const load = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(users);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual([]);
    expect(await devOpsUsersForGitHub('acme', load)).toEqual(users);
  });
});

describe('gitHubIssueToTicket', () => {
  it('maps an open issue onto the ticket fields', () => {
    const ticket = gitHubIssueToTicket(issue(), 'acme/portal', 'Internal');

    expect(ticket.source).toBe('github');
    expect(ticket.sourceRef).toBe('acme/portal#12');
    expect(ticket.sourceUrl).toBe('https://github.com/acme/portal/issues/12');
    expect(ticket.title).toBe('Export fails on large files');
    // Open, unassigned and carrying no status label: raised, not yet triaged
    // -- which the GitHub process template calls New (#567).
    expect(ticket.devOpsState).toBe('New');
    expect(ticket.status).toBe('New');
    expect(ticket.project).toBe('Internal');
    expect(ticket.tags).toEqual(['bug', 'customer']);
    expect(ticket.requester.displayName).toBe('dana');
    expect(ticket.assignee).toBeUndefined();
    expect(ticket.createdAt).toEqual(new Date('2026-10-01T09:00:00Z'));
    expect(ticket.updatedAt).toEqual(new Date('2026-10-08T10:30:00Z'));
  });

  it('maps a closed issue to Closed with its close time', () => {
    const ticket = gitHubIssueToTicket(
      issue({ state: 'closed', closed_at: '2026-10-09T12:00:00Z' }),
      'acme/portal',
      'Internal'
    );
    expect(ticket.status).toBe('Closed');
    expect(ticket.resolvedAt).toEqual(new Date('2026-10-09T12:00:00Z'));
  });

  it('takes the first assignee', () => {
    const ticket = gitHubIssueToTicket(
      issue({
        assignee: null,
        assignees: [
          { id: 7, login: 'sam' },
          { id: 8, login: 'alex' },
        ],
      }),
      'acme/portal',
      'Internal'
    );
    expect(ticket.assignee?.displayName).toBe('sam');
  });

  // Ticket ids key rows and selection, and DevOps ids are positive.
  it('uses an id that cannot collide with a DevOps work item or another repository', () => {
    const a = gitHubIssueToTicket(issue({ id: 9001, number: 12 }), 'acme/portal', 'Internal');
    const b = gitHubIssueToTicket(issue({ id: 9002, number: 12 }), 'acme/api', 'Internal');
    expect(a.id).toBeLessThan(0);
    expect(a.id).not.toBe(b.id);
  });

  it('shows mapped accounts as their DevOps user, for the assignee and the author', () => {
    const ticket = gitHubIssueToTicket(
      issue({ assignees: [{ id: 7, login: 'Sam7' }] }),
      'acme/portal',
      'Internal',
      undefined,
      {
        userMap: { sam7: 'Sam Carter', dana: 'Dana Scully' },
        devOpsUsers: [{ id: 'devops-9', displayName: 'Sam Carter', email: 'sam@example.test' }],
      }
    );
    expect(ticket.assignee).toMatchObject({
      id: 'devops-9',
      displayName: 'Sam Carter',
      email: 'sam@example.test',
    });
    expect(ticket.requester.displayName).toBe('Dana Scully');
  });

  it('survives an issue whose author account was deleted', () => {
    const ticket = gitHubIssueToTicket(issue({ user: null }), 'acme/portal', 'Internal');
    expect(ticket.requester.displayName).toBe('Unknown');
  });
});

describe('fetching', () => {
  const fetchMock = vi.fn();
  const config = { token: 'secret-token', projectRepos: { Internal: ['acme/portal'] } };

  /** Answer per repository and state; `open` may be a list of pages. */
  function gitHub(
    repos: Record<string, { open?: GitHubIssue[][]; closed?: GitHubIssue[] } | number>
  ) {
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      const repo = url.pathname.replace('/repos/', '').replace('/issues', '');
      const answer = repos[repo];
      if (answer === undefined) return new Response('Not Found', { status: 404 });
      if (typeof answer === 'number') return new Response('nope', { status: answer });
      if (url.searchParams.get('state') === 'closed') return Response.json(answer.closed ?? []);
      const page = Number(url.searchParams.get('page') || '1');
      return Response.json(answer.open?.[page - 1] ?? []);
    });
  }

  const calledUrls = () => fetchMock.mock.calls.map(([url]) => new URL(String(url)));

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitHubIssuesCache();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('fetchRepoIssues', () => {
    it('returns open issues and recently closed ones, without pull requests', async () => {
      gitHub({
        'acme/portal': {
          open: [[issue({ id: 1 }), issue({ id: 2, pull_request: { url: 'x' } })]],
          closed: [issue({ id: 3, state: 'closed' })],
        },
      });

      const issues = await fetchRepoIssues('acme/portal', 'secret-token');

      expect(issues.map((i) => i.id)).toEqual([1, 3]);
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    });

    // A fortnight, not a week: the span now matches the Kanban board's closed
    // window so the two sources in that column agree (#6713). Derived from the
    // shared constant rather than written out again, so the two cannot drift.
    it('only asks for issues closed inside the board window', async () => {
      gitHub({ 'acme/portal': {} });
      const before = Date.now();
      await fetchRepoIssues('acme/portal', 'secret-token');

      const closed = calledUrls().find((u) => u.searchParams.get('state') === 'closed');
      const since = new Date(closed!.searchParams.get('since')!).getTime();
      const windowMs = CLOSED_WINDOW_DAYS * 24 * 60 * 60 * 1000;
      expect(before - since).toBeGreaterThanOrEqual(windowMs - 1000);
      expect(before - since).toBeLessThanOrEqual(windowMs + 5000);
    });

    // A board asked for an earlier date counts its window back from that day,
    // not from now (#603 review). Counting back from the clock would fetch a
    // window with nothing to do with the board, and a GitHub issue closed
    // inside the board's window but untouched since would never be read.
    it('counts the window back from the board day, not the clock', async () => {
      gitHub({ 'acme/portal': {} });
      const boardDate = new Date('2026-06-15T12:00:00Z');

      await fetchRepoIssues('acme/portal', 'secret-token', closedIssuesSince('recent', boardDate));

      const closed = calledUrls().find((u) => u.searchParams.get('state') === 'closed');
      const since = new Date(closed!.searchParams.get('since')!);
      // 14 days before 15 June, give or take nothing.
      expect(since.toISOString().slice(0, 10)).toBe('2026-06-01');
    });

    // The "All" choice (#6713). No `since` at all, rather than a very old one:
    // a bound the caller did not ask for is a bound that can be wrong.
    it('keys the cache by the board day, so two boards cannot answer for each other', () => {
      expect(boardDayKey(new Date('2026-06-15T23:30:00Z'))).toBe('2026-06-15');
      expect(boardDayKey(new Date('2026-06-15T00:30:00Z'))).toBe('2026-06-15');
      expect(boardDayKey(new Date('2026-06-16T00:30:00Z'))).toBe('2026-06-16');
    });

    it('asks for every closed issue when given no floor', async () => {
      gitHub({ 'acme/portal': {} });
      await fetchRepoIssues('acme/portal', 'secret-token', null);

      const closed = calledUrls().find((u) => u.searchParams.get('state') === 'closed');
      expect(closed).toBeDefined();
      expect(closed!.searchParams.has('since')).toBe(false);
    });

    it('follows pages of open issues until a short one', async () => {
      const fullPage = Array.from({ length: 100 }, (_, i) => issue({ id: i + 1 }));
      gitHub({ 'acme/portal': { open: [fullPage, [issue({ id: 500 })]] } });

      const issues = await fetchRepoIssues('acme/portal', 'secret-token');

      expect(issues).toHaveLength(101);
      const openPages = calledUrls()
        .filter((u) => u.searchParams.get('state') === 'open')
        .map((u) => u.searchParams.get('page'));
      expect(openPages).toEqual(['1', '2']);
    });

    it('throws with the status when GitHub refuses', async () => {
      gitHub({ 'acme/portal': 404 });
      await expect(fetchRepoIssues('acme/portal', 'secret-token')).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  describe('recently closed issues of a busy repository', () => {
    it('reads past the first page', async () => {
      const firstPage = Array.from({ length: 100 }, (_, i) =>
        issue({ id: i + 1, state: 'closed' })
      );
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (url.searchParams.get('state') !== 'closed') return Response.json([]);
        const page = url.searchParams.get('page');
        if (page === '1') return Response.json(firstPage);
        if (page === '2') return Response.json([issue({ id: 500, state: 'closed' })]);
        return Response.json([]);
      });

      const issues = await fetchRepoIssues('acme/portal', 'secret-token');

      expect(issues).toHaveLength(101);
      expect(issues[100].id).toBe(500);
    });

    // #705: past the page cap the rest are not read, and the read says so
    // instead of passing a short list off as complete.
    it('says when the page cap cut the read short', async () => {
      const full = (page: number) =>
        Array.from({ length: 100 }, (_, i) => issue({ id: page * 1000 + i, state: 'closed' }));
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (url.searchParams.get('state') !== 'closed') return Response.json([]);
        return Response.json(full(Number(url.searchParams.get('page'))));
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { issues, truncated } = await readRepoIssues('acme/portal', 'secret-token', null);

      expect(issues).toHaveLength(500);
      expect(truncated).toBe(true);
    });

    // #708: the Tickets tab reads only labelled closed issues; open ones and
    // callers that pass no label (the boards) read everything as before.
    it('filters only the closed read by a label, when given one', async () => {
      gitHub({ 'acme/portal': {} });
      await readRepoIssues('acme/portal', 'secret-token', null, 'ticket');
      const byState = (s: string) => calledUrls().filter((u) => u.searchParams.get('state') === s);
      expect(byState('closed')[0].searchParams.get('labels')).toBe('ticket');
      expect(byState('open')[0].searchParams.has('labels')).toBe(false);

      fetchMock.mockClear();
      await readRepoIssues('acme/portal', 'secret-token', null);
      expect(calledUrls().some((u) => u.searchParams.has('labels'))).toBe(false);
    });

    it('says nothing was cut when the last page is short', async () => {
      gitHub({ 'acme/portal': { closed: [issue({ id: 3, state: 'closed' })] } });
      const { truncated } = await readRepoIssues('acme/portal', 'secret-token', null);
      expect(truncated).toBe(false);
    });
  });

  describe('a whole organization (owner/*)', () => {
    const inRepo = (fullName: string, overrides: Partial<GitHubIssue> = {}): GitHubIssue =>
      issue({ repository: { full_name: fullName }, ...overrides });

    /** The organization answers pages of open issues, then closed ones. */
    function gitHubOrg(open: GitHubIssue[][], closed: GitHubIssue[] = []) {
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (url.pathname !== '/orgs/acme/issues') return new Response('Not Found', { status: 404 });
        if (url.searchParams.get('state') === 'closed') {
          return Response.json(url.searchParams.get('page') === '1' ? closed : []);
        }
        return Response.json(open[Number(url.searchParams.get('page')) - 1] ?? []);
      });
    }

    it('accepts owner/* in the mapping', () => {
      expect(parseProjectRepos('{"Internal": ["acme/*", "acme/portal"]}')).toEqual({
        Internal: ['acme/*', 'acme/portal'],
      });
    });

    it('asks for every issue the token can see in the organization, not only its own', async () => {
      gitHubOrg([[inRepo('acme/portal', { id: 1 })]]);

      await fetchOrgIssues('acme/*', 'secret-token');

      const first = calledUrls()[0];
      expect(first.pathname).toBe('/orgs/acme/issues');
      expect(first.searchParams.get('filter')).toBe('all');
      expect(first.searchParams.get('state')).toBe('open');
    });

    it('filters only the closed organization read by a label, when given one', async () => {
      gitHubOrg([[inRepo('acme/portal', { id: 1 })]]);
      await fetchOrgIssues('acme/*', 'secret-token', null, 'ticket');
      const byState = (s: string) => calledUrls().filter((u) => u.searchParams.get('state') === s);
      expect(byState('closed')[0].searchParams.get('labels')).toBe('ticket');
      expect(byState('open')[0].searchParams.has('labels')).toBe(false);
    });

    it('returns open and recently closed issues, without pull requests', async () => {
      gitHubOrg(
        [
          [
            inRepo('acme/portal', { id: 1 }),
            inRepo('acme/api', { id: 2, pull_request: { url: 'x' } }),
          ],
        ],
        [inRepo('acme/api', { id: 3, state: 'closed' })]
      );

      const { issues, truncated } = await fetchOrgIssues('acme/*', 'secret-token');

      expect(issues.map((i) => i.id)).toEqual([1, 3]);
      expect(truncated).toBe(false);
    });

    // Private repositories do come back from the org endpoint (#621). What
    // drops issues is the page cap: one newest-first budget for the whole
    // organization, which the quieter repositories fall off the end of.
    const fullPage = (page: number, repo = 'acme/busy') =>
      Array.from({ length: 100 }, (_, i) => inRepo(repo, { id: page * 1000 + i }));

    it('says when the page cap cut the organization short', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      gitHubOrg(Array.from({ length: 10 }, (_, i) => fullPage(i + 1)));

      const { issues, truncated } = await fetchOrgIssues('acme/*', 'secret-token');

      expect(issues).toHaveLength(1000);
      expect(truncated).toBe(true);
      // It stops at the cap rather than reading on
      expect(calledUrls().filter((u) => u.searchParams.get('state') === 'open')).toHaveLength(10);
    });

    it('is not truncated when the last page is short', async () => {
      gitHubOrg([fullPage(1), [inRepo('acme/quiet', { id: 5 })]]);

      const { truncated } = await fetchOrgIssues('acme/*', 'secret-token');

      expect(truncated).toBe(false);
    });

    it('reports a truncated organization, but not its failures, to the caller', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      gitHubOrg(Array.from({ length: 10 }, (_, i) => fullPage(i + 1)));

      const { failedRepos, truncatedRepos } = await getGitHubTickets(
        [project('Internal')],
        'KnowAll',
        { token: 'secret-token', projectRepos: { Internal: ['acme/*'] } }
      );

      expect(failedRepos).toEqual([]);
      expect(truncatedRepos).toEqual(['acme/*']);

      // The cached answer remembers it too
      const again = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/*'] },
      });
      expect(again.truncatedRepos).toEqual(['acme/*']);
    });

    // The remedy the notice points at: a repository named in the mapping is
    // read on its own, so it is complete however busy the rest of the org is.
    it('reads a named repository in full beside a truncated organization', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        const state = url.searchParams.get('state');
        const page = Number(url.searchParams.get('page'));
        if (url.pathname === '/orgs/acme/issues') {
          return Response.json(state === 'open' ? fullPage(page) : []);
        }
        if (url.pathname === '/repos/acme/quiet/issues') {
          return Response.json(state === 'open' && page === 1 ? [issue({ id: 7, number: 3 })] : []);
        }
        return new Response('Not Found', { status: 404 });
      });

      const { tickets, truncatedRepos } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/*', 'acme/quiet'] },
      });

      expect(truncatedRepos).toEqual(['acme/*']);
      expect(tickets.map((t) => t.sourceRef)).toContain('acme/quiet#3');
    });

    it('lists each issue under the repository it belongs to', async () => {
      gitHubOrg([[inRepo('acme/portal', { id: 1 }), inRepo('acme/api', { id: 2, number: 40 })]]);

      const { tickets, failedRepos } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/*'] },
      });

      expect(failedRepos).toEqual([]);
      expect(tickets.map((t) => t.sourceRef)).toEqual(['acme/portal#12', 'acme/api#40']);
      expect(tickets.every((t) => t.project === 'Internal')).toBe(true);
    });

    // A repository named for a project belongs to that project alone, so the
    // wildcard cannot show it to someone who may not see that project.
    it('leaves out repositories the mapping names for a project the caller cannot see', async () => {
      gitHubOrg([[inRepo('acme/portal', { id: 1 }), inRepo('Acme/Secret', { id: 2 })]]);

      const { tickets } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/*'], Confidential: ['acme/secret'] },
      });

      expect(tickets.map((t) => t.sourceRef)).toEqual(['acme/portal#12']);
    });

    it('reports the organization when it cannot be read', async () => {
      fetchMock.mockResolvedValue(new Response('Not Found', { status: 404 }));

      const { tickets, failedRepos } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/*'] },
      });

      expect(tickets).toEqual([]);
      expect(failedRepos).toEqual(['acme/*']);
    });
  });

  // An assigned issue is Active only once somebody started it. The open pull
  // requests come out of the issue listing itself, which GitHub fills with both.
  describe('whether an assigned issue was started', () => {
    const sam = { id: 7, login: 'sam' };
    const assigned = (number: number, overrides: Partial<GitHubIssue> = {}) =>
      issue({ id: number, number, assignee: sam, ...overrides });
    const pull = (number: number, body: string, overrides: Partial<GitHubIssue> = {}) =>
      issue({ id: number, number, body, pull_request: { url: 'x' }, ...overrides });
    const states = (tickets: Array<{ sourceRef?: string; devOpsState: string }>) =>
      Object.fromEntries(tickets.map((t) => [t.sourceRef, t.devOpsState]));
    const read = (projectRepos: Record<string, string[]> = { Internal: ['acme/portal'] }) =>
      getGitHubTickets([project('Internal')], 'KnowAll', { token: 'secret-token', projectRepos });

    it('is told by the open pull requests in the listing, with no extra request', async () => {
      gitHub({
        'acme/portal': {
          open: [
            [
              assigned(1),
              assigned(2),
              assigned(3),
              issue({ id: 4, number: 4 }),
              pull(20, 'Fixes #2'),
              Object.assign(pull(21, 'Closes acme/portal#3'), { draft: true }),
              pull(22, 'Follows on from #1. Fixes #4'),
            ],
          ],
          // Merged, or closed without merging: no longer open either way.
          closed: [pull(23, 'Fixes #1', { state: 'closed' })],
        },
      });

      const { tickets } = await read();

      expect(states(tickets)).toEqual({
        'acme/portal#1': 'To Do',
        'acme/portal#2': 'Open',
        'acme/portal#3': 'Open',
        'acme/portal#4': 'New',
      });
      expect(tickets.find((t) => t.workItemId === 1)?.status).toBe('New');
      expect(tickets.some((t) => t.startUnknown)).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('counts a pull request in another repository', async () => {
      gitHub({
        'acme/portal': { open: [[assigned(1)]] },
        'acme/api': { open: [[pull(9, 'Fixes Acme/Portal#1')]] },
      });

      const { tickets } = await read({ Internal: ['acme/portal', 'acme/api'] });

      expect(states(tickets)).toEqual({ 'acme/portal#1': 'Open' });
    });

    // The missing repository may hold the pull request, so "none" is not known,
    // whichever project the issue is in: a pull request can close an issue in
    // any repository, so `acme/api` may hold `Fixes acme/other#3`.
    it('marks issues as unknown when any repository fails, in every project', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      gitHub({
        'acme/portal': { open: [[assigned(1), assigned(2), pull(9, 'Fixes #2')]] },
        'acme/api': 500,
        'acme/other': { open: [[assigned(3)]] },
      });

      const { tickets } = await getGitHubTickets(
        [project('Internal', 'p1'), project('Separate', 'p2')],
        'KnowAll',
        {
          token: 'secret-token',
          projectRepos: { Internal: ['acme/portal', 'acme/api'], Separate: ['acme/other'] },
        }
      );

      expect(tickets.map((t) => [t.sourceRef, t.devOpsState, t.startUnknown])).toEqual([
        ['acme/portal#1', 'Open', true],
        ['acme/portal#2', 'Open', undefined],
        ['acme/other#3', 'Open', true],
      ]);
    });

    // The App's repositories never reach the mapping when it cannot be read, so
    // no listing fails: only the source knows something is missing. Those
    // repositories may close an issue in another project too.
    it('marks issues as unknown in every project when a GitHub App could not be read', async () => {
      gitHub({
        'acme/portal': { open: [[assigned(1), assigned(2), pull(9, 'Fixes #2')]] },
        'acme/other': { open: [[assigned(3)]] },
      });

      const { tickets } = await getGitHubTickets(
        [project('Internal', 'p1'), project('Separate', 'p2')],
        'KnowAll',
        {
          token: 'secret-token',
          projectRepos: { Internal: ['acme/portal'], Separate: ['acme/other'] },
          failedProjects: ['Internal'],
        }
      );

      expect(tickets.map((t) => [t.sourceRef, t.devOpsState, t.startUnknown])).toEqual([
        ['acme/portal#1', 'Open', true],
        ['acme/portal#2', 'Open', undefined],
        ['acme/other#3', 'Open', true],
      ]);
    });

    /** A listing past its page cap, and what the search for older pull requests answers. */
    function capped(search: () => Response) {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/search/issues') return search();
        if (url.searchParams.get('state') === 'closed') return Response.json([]);
        const page = Number(url.searchParams.get('page'));
        return Response.json(
          Array.from({ length: 100 }, (_, i) =>
            assigned(page * 1000 + i, { created_at: `2026-10-0${9 - page}T09:00:00Z` })
          )
        );
      });
    }
    const searches = () => calledUrls().filter((u) => u.pathname === '/search/issues');

    it('asks once for the pull requests older than a capped listing', async () => {
      capped(() =>
        Response.json({
          items: [
            Object.assign(pull(3, 'Fixes #1001'), {
              repository_url: 'https://api.github.com/repos/acme/portal',
            }),
          ],
        })
      );

      const { tickets } = await read();

      expect(states(tickets)['acme/portal#1001']).toBe('Open');
      expect(states(tickets)['acme/portal#1002']).toBe('To Do');
      expect(searches()).toHaveLength(1);
      expect(searches()[0].searchParams.get('q')).toBe(
        'repo:acme/portal is:pr is:open created:<=2026-10-04T09:00:00Z'
      );
    });

    it.each([
      ['fails', () => new Response('nope', { status: 403 })],
      ['is incomplete', () => Response.json({ items: [], incomplete_results: true })],
    ])('keeps the issues Open and marks them when that search %s', async (_, search) => {
      capped(search);

      const { tickets, failedRepos } = await read();

      expect(failedRepos).toEqual([]);
      expect(tickets).toHaveLength(500);
      expect(tickets.every((t) => t.devOpsState === 'Open' && t.startUnknown)).toBe(true);
    });

    // What the incomplete page did return still counts; only the issues it
    // does not name stay unknown.
    it('keeps the pull requests an incomplete search returned', async () => {
      capped(() =>
        Response.json({
          items: [
            Object.assign(pull(3, 'Fixes #1001'), {
              repository_url: 'https://api.github.com/repos/acme/portal',
            }),
          ],
          incomplete_results: true,
        })
      );

      const { tickets } = await read();
      const ticket = (ref: string) => tickets.find((t) => t.sourceRef === ref);

      expect(ticket('acme/portal#1001')).toMatchObject({ devOpsState: 'Open' });
      expect(ticket('acme/portal#1001')?.startUnknown).toBeFalsy();
      expect(ticket('acme/portal#1002')).toMatchObject({ devOpsState: 'Open', startUnknown: true });
    });

    it('marks issues as unknown in another project when a sibling search is incomplete', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input);
        const open = url.searchParams.get('state') === 'open';
        const page = Number(url.searchParams.get('page'));
        if (url.pathname === '/search/issues') {
          return Response.json({ items: [], incomplete_results: true });
        }
        if (url.pathname === '/repos/acme/api/issues') {
          return Response.json(
            open
              ? Array.from({ length: 100 }, (_, i) =>
                  issue({ id: page * 1000 + i, number: page * 1000 + i })
                )
              : []
          );
        }
        if (url.pathname === '/repos/acme/other/issues') {
          return Response.json(open && page === 1 ? [assigned(3)] : []);
        }
        return new Response('Not Found', { status: 404 });
      });

      const { tickets } = await getGitHubTickets(
        [project('Internal', 'p1'), project('Separate', 'p2')],
        'KnowAll',
        {
          token: 'secret-token',
          projectRepos: { Internal: ['acme/api'], Separate: ['acme/other'] },
        }
      );

      expect(tickets.find((t) => t.sourceRef === 'acme/other#3')).toMatchObject({
        devOpsState: 'Open',
        startUnknown: true,
      });
    });

    it('does not let a wildcard use a pull request of a project the caller cannot see', async () => {
      const at = (full_name: string) => ({ repository: { full_name } });
      fetchMock.mockImplementation(async (input: string) =>
        Response.json(
          new URL(input).searchParams.get('state') === 'open'
            ? [assigned(1, at('acme/portal')), pull(2, 'Fixes acme/portal#1', at('acme/secret'))]
            : []
        )
      );

      const { tickets } = await read({ Internal: ['acme/*'], Confidential: ['acme/secret'] });

      expect(states(tickets)).toEqual({ 'acme/portal#1': 'To Do' });
    });
  });

  describe('getGitHubTickets', () => {
    // Cached issues belong to the credential that read them (#457 review): an
    // answer GitHub gave one installation is never handed to another.
    it('keeps cached issues apart per credential', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });
      const asInstallation = (id: string) => ({
        ...config,
        credentialFor: () => ({ token: `token-${id}`, id }),
      });
      const tokensUsed = () =>
        fetchMock.mock.calls.map(
          ([, init]) => (init?.headers as Record<string, string>).Authorization
        );

      await getGitHubTickets([project('Internal')], 'KnowAll', asInstallation('app:1'));
      await getGitHubTickets([project('Internal')], 'KnowAll', asInstallation('app:1'));
      const afterFirst = fetchMock.mock.calls.length;
      await getGitHubTickets([project('Internal')], 'KnowAll', asInstallation('app:2'));
      expect(fetchMock.mock.calls.length).toBeGreaterThan(afterFirst);
      expect(tokensUsed().some((auth) => auth?.includes('token-app:2'))).toBe(true);

      // Forgetting one installation leaves the other's cached answer alone
      forgetCredentialIssues('app:2');
      const beforeRefetch = fetchMock.mock.calls.length;
      await getGitHubTickets([project('Internal')], 'KnowAll', asInstallation('app:1'));
      expect(fetchMock.mock.calls.length).toBe(beforeRefetch);
    });

    it('returns the issues of repositories mapped to the given projects', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });

      const { tickets, failedRepos } = await getGitHubTickets(
        [project('Internal', 'p1')],
        'KnowAll',
        config
      );

      expect(failedRepos).toEqual([]);
      expect(tickets).toHaveLength(1);
      expect(tickets[0].project).toBe('Internal');
      expect(tickets[0].organization).toMatchObject({ id: 'p1', devOpsOrg: 'KnowAll' });
    });

    // The server token can read every mapped repository; the project list is
    // what limits a user to the ones they may see.
    it('never reads a repository mapped to a project the caller did not pass', async () => {
      gitHub({ 'acme/portal': { open: [[issue()]] }, 'acme/secret': { open: [[issue()]] } });

      const { tickets } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/portal'], Confidential: ['acme/secret'] },
      });

      expect(tickets.every((t) => t.project === 'Internal')).toBe(true);
      expect(calledUrls().some((u) => u.pathname.includes('acme/secret'))).toBe(false);
    });

    // The cache key carries the board day so a historical board and today's
    // board cannot answer for each other -- but only for the bounded window.
    // "All" has no date bound at all, so its read is identical whatever day is
    // showing, and keying it by day would repeat the same paged reads at every
    // step through a history, against a rate limit every user shares.
    it('reuses one All read across board dates, but not one Last-14-days read', async () => {
      gitHub({ 'acme/portal': { open: [[issue()]] } });
      const june = new Date('2026-06-15T12:00:00Z');
      const july = new Date('2026-07-20T12:00:00Z');

      await getGitHubTickets(
        [project('Internal')],
        'KnowAll',
        config,
        undefined,
        undefined,
        'all',
        june
      );
      const afterFirstAll = calledUrls().length;
      await getGitHubTickets(
        [project('Internal')],
        'KnowAll',
        config,
        undefined,
        undefined,
        'all',
        july
      );
      expect(calledUrls().length).toBe(afterFirstAll);

      // The bounded window does depend on the day, so it must read again.
      await getGitHubTickets(
        [project('Internal')],
        'KnowAll',
        config,
        undefined,
        undefined,
        'recent',
        june
      );
      const afterRecentJune = calledUrls().length;
      expect(afterRecentJune).toBeGreaterThan(afterFirstAll);
      await getGitHubTickets(
        [project('Internal')],
        'KnowAll',
        config,
        undefined,
        undefined,
        'recent',
        july
      );
      expect(calledUrls().length).toBeGreaterThan(afterRecentJune);
    });

    it('matches project names without regard to case', async () => {
      gitHub({ 'acme/portal': { open: [[issue()]] } });
      const { tickets } = await getGitHubTickets([project('INTERNAL')], 'KnowAll', config);
      expect(tickets).toHaveLength(1);
      expect(tickets[0].project).toBe('INTERNAL');
    });

    it('keeps the repositories that loaded when another fails', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] }, 'acme/api': 500 });

      const { tickets, failedRepos } = await getGitHubTickets([project('Internal')], 'KnowAll', {
        token: 'secret-token',
        projectRepos: { Internal: ['acme/portal', 'acme/api'] },
      });

      expect(tickets).toHaveLength(1);
      expect(failedRepos).toEqual(['acme/api']);
    });

    it('never calls a single repository truncated', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });
      const { truncatedRepos } = await getGitHubTickets([project('Internal')], 'KnowAll', config);
      expect(truncatedRepos).toEqual([]);
    });

    it('lists a repository mapped to two projects once', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });

      const { tickets } = await getGitHubTickets(
        [project('Internal'), project('Contoso')],
        'KnowAll',
        {
          token: 'secret-token',
          projectRepos: { Internal: ['acme/portal'], Contoso: ['acme/portal'] },
        }
      );

      expect(tickets).toHaveLength(1);
    });

    // One shared token: a reload must not spend its rate limit again.
    it('reuses a repository within the cache window', async () => {
      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });

      await getGitHubTickets([project('Internal')], 'KnowAll', config);
      const callsAfterFirst = fetchMock.mock.calls.length;
      await getGitHubTickets([project('Internal')], 'KnowAll', config);

      expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    });

    it('does not cache a failure', async () => {
      gitHub({ 'acme/portal': 500 });
      await getGitHubTickets([project('Internal')], 'KnowAll', config);

      gitHub({ 'acme/portal': { open: [[issue({ id: 1 })]] } });
      const { tickets } = await getGitHubTickets([project('Internal')], 'KnowAll', config);

      expect(tickets).toHaveLength(1);
    });
  });

  // The Tickets tab is for support tickets. DevOps has always needed the
  // `ticket` tag; GitHub had no equivalent, so every development issue in
  // every mapped repository was listed beside the real tickets (#568).
  describe('isGitHubSupportTicket', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('keeps an issue labelled ticket', () => {
      expect(isGitHubSupportTicket({ tags: ['bug', 'ticket'] })).toBe(true);
    });

    it('drops development issues', () => {
      expect(isGitHubSupportTicket({ tags: ['enhancement'] })).toBe(false);
      expect(isGitHubSupportTicket({ tags: [] })).toBe(false);
      expect(isGitHubSupportTicket({})).toBe(false);
    });

    it('ignores the casing and padding GitHub labels are typed with', () => {
      expect(isGitHubSupportTicket({ tags: [' Ticket '] })).toBe(true);
    });

    it('does not match a label that merely contains the word', () => {
      expect(isGitHubSupportTicket({ tags: ['ticketing'] })).toBe(false);
      expect(isGitHubSupportTicket({ tags: ['support-ticket'] })).toBe(false);
    });

    it('follows GITHUB_TICKET_LABEL when the repo names the label differently', () => {
      vi.stubEnv('GITHUB_TICKET_LABEL', 'Support');

      expect(gitHubTicketLabel()).toBe('support');
      expect(isGitHubSupportTicket({ tags: ['support'] })).toBe(true);
      expect(isGitHubSupportTicket({ tags: ['ticket'] })).toBe(false);
    });

    it('falls back to ticket when the setting is blank', () => {
      vi.stubEnv('GITHUB_TICKET_LABEL', '');

      expect(gitHubTicketLabel()).toBe('ticket');
    });

    it('falls back to ticket when the setting is only whitespace', () => {
      // "   " is truthy, so trimming after the fallback left the label empty
      // -- and an empty label matches no tag, so the Tickets tab would have
      // lost every GitHub ticket without saying why.
      vi.stubEnv('GITHUB_TICKET_LABEL', '   ');

      expect(gitHubTicketLabel()).toBe('ticket');
      expect(isGitHubSupportTicket({ tags: ['ticket'] })).toBe(true);
      expect(isGitHubSupportTicket({ tags: ['enhancement'] })).toBe(false);
    });

    it('selects exactly the labelled issues out of a mapped repository', () => {
      // What the Tickets tab does with what getGitHubTickets returns.
      const tickets = [
        gitHubIssueToTicket(
          issue({ id: 1, number: 101, labels: ['ticket'] }),
          'acme/portal',
          'Internal'
        ),
        gitHubIssueToTicket(
          issue({ id: 2, number: 102, labels: ['enhancement'] }),
          'acme/portal',
          'Internal'
        ),
        gitHubIssueToTicket(issue({ id: 3, number: 103 }), 'acme/portal', 'Internal'),
      ];

      expect(tickets.filter(isGitHubSupportTicket).map((t) => t.workItemId)).toEqual([101]);
    });
  });
});
