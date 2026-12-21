import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getGitHubOpenPullRequests,
  gitHubReviewers,
  prPerson,
  type GitHubOpenPullRequest,
  type GitHubReview,
} from './github-open-pull-requests';
import type { GitHubPeople } from './github-issues';
import type { DevOpsProject } from '@/types';

const user = (login: string, id = login.length) => ({ id, login });
const people: GitHubPeople = {
  userMap: {},
  linkedAccounts: {
    'alex-m': { login: 'alex-m', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' },
  },
};
const review = (login: string, state: string, at: string): GitHubReview => ({
  user: user(login),
  state,
  submitted_at: at,
});

describe('prPerson', () => {
  it('keeps the linked profile’s address when a same-named DevOps user has another', () => {
    const person = prPerson(user('alex-m'), {
      ...people,
      devOpsUsers: [{ id: 'd1', displayName: 'Alex Morgan', email: 'a.morgan@example.test' }],
    });
    expect(person.email).toBe('alex.morgan@example.com');
    expect(person.displayName).toBe('Alex Morgan');
  });

  it('leaves an unlinked account with no address', () => {
    expect(prPerson(user('jo-k'), people).email).toBe('');
  });
});

describe('gitHubReviewers', () => {
  const pr: Pick<GitHubOpenPullRequest, 'user' | 'requested_reviewers' | 'requested_teams'> = {
    user: user('sam-t'),
  };

  it('keeps each reviewer’s latest approval or request for changes', () => {
    const reviewers = gitHubReviewers(
      pr,
      [
        review('alex-m', 'CHANGES_REQUESTED', '2026-12-01T10:00:00Z'),
        review('alex-m', 'APPROVED', '2026-12-02T10:00:00Z'),
        // A later comment does not undo the approval.
        review('alex-m', 'COMMENTED', '2026-12-03T10:00:00Z'),
      ],
      people
    );
    expect(reviewers).toHaveLength(1);
    expect(reviewers[0]).toMatchObject({
      state: 'approved',
      person: { displayName: 'Alex Morgan', email: 'alex.morgan@example.com' },
    });
  });

  it('clears a dismissed review and leaves out the author’s own', () => {
    expect(
      gitHubReviewers(
        pr,
        [
          review('jo-k', 'APPROVED', '2026-12-01T10:00:00Z'),
          review('jo-k', 'DISMISSED', '2026-12-02T10:00:00Z'),
          review('sam-t', 'APPROVED', '2026-12-02T10:00:00Z'),
        ],
        people
      )
    ).toEqual([]);
  });

  it('shows someone asked again as requested, and teams as groups', () => {
    const reviewers = gitHubReviewers(
      {
        ...pr,
        requested_reviewers: [user('alex-m')],
        requested_teams: [{ id: 7, name: 'Platform', slug: 'platform' }],
      },
      [review('alex-m', 'CHANGES_REQUESTED', '2026-12-01T10:00:00Z')],
      people
    );
    expect(reviewers.map((r) => [r.person.displayName, r.state, r.isGroup ?? false])).toEqual([
      ['Alex Morgan', 'requested', false],
      ['Platform', 'requested', true],
    ]);
  });
});

describe('getGitHubOpenPullRequests', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const projects = [
    { id: 'p1', name: 'Contoso' },
    { id: 'p2', name: 'Fabrikam' },
  ] as DevOpsProject[];

  it('lists open pull requests under their project, with reviews', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/repos/contoso/portal/pulls?state=open')) {
        return answer([
          {
            number: 12,
            title: 'Add invoice export',
            html_url: 'https://github.com/contoso/portal/pull/12',
            user: user('sam-t'),
            created_at: '2026-12-01T10:00:00Z',
            draft: true,
            requested_reviewers: [user('alex-m')],
          },
        ]);
      }
      if (url.includes('/pulls/12/reviews')) return answer([]);
      return answer({ message: 'Not Found' }, 404);
    });

    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people
    );

    expect(result.failedProjects).toEqual([]);
    expect(result.pullRequests).toEqual([
      expect.objectContaining({
        id: 12,
        project: 'Contoso',
        repository: 'contoso/portal',
        source: 'github',
        isDraft: true,
        author: expect.objectContaining({ displayName: 'sam-t' }),
        reviewers: [expect.objectContaining({ state: 'requested' })],
      }),
    ]);
  });

  it('reports a project whose repository cannot be read, and only reads visible projects', async () => {
    fetchMock.mockResolvedValue(answer({ message: 'Forbidden' }, 403));

    const result = await getGitHubOpenPullRequests(
      projects,
      {
        token: 'token',
        projectRepos: { Fabrikam: ['fabrikam/app'], Hidden: ['hidden/repo'] },
      },
      people
    );

    expect(result).toEqual({
      pullRequests: [],
      failedProjects: ['Fabrikam'],
      truncatedProjects: [],
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContainEqual(
      expect.stringContaining('hidden/repo')
    );
  });

  it('reads no reviews for a count', async () => {
    fetchMock.mockImplementation(async () =>
      answer([
        {
          number: 3,
          title: 'Fix login',
          html_url: 'https://github.com/contoso/portal/pull/3',
          user: user('sam-t'),
          created_at: '2026-12-01T10:00:00Z',
        },
      ])
    );

    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people,
      { withReviews: false }
    );
    expect(result.pullRequests).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says when a repository has more open than were read', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `Change ${i + 1}`,
      html_url: `https://github.com/contoso/portal/pull/${i + 1}`,
      user: user('sam-t'),
      created_at: '2026-12-01T10:00:00Z',
    }));
    fetchMock.mockImplementation(async () => answer(page));

    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people,
      { withReviews: false }
    );
    expect(result.truncatedProjects).toEqual(['Contoso']);
    expect(result.pullRequests).toHaveLength(300);
  });

  it('reads a pull request found through an organisation search whole, to see who was asked', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/search/issues')) {
        return answer({
          items: [
            {
              number: 9,
              title: 'Tidy styles',
              html_url: 'https://github.com/contoso/site/pull/9',
              user: user('sam-t'),
              created_at: '2026-12-01T10:00:00Z',
              repository_url: 'https://api.github.com/repos/contoso/site',
            },
          ],
        });
      }
      if (url.endsWith('/repos/contoso/site/pulls/9')) {
        return answer({ number: 9, requested_reviewers: [user('alex-m')], draft: false });
      }
      if (url.includes('/pulls/9/reviews')) return answer([]);
      return answer({ message: 'Not Found' }, 404);
    });

    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/*'] } },
      people
    );
    expect(result.pullRequests[0]).toMatchObject({
      repository: 'contoso/site',
      reviewers: [{ state: 'requested', person: { displayName: 'Alex Morgan' } }],
    });
  });

  it('still lists a pull request whose reviews cannot be read', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/reviews')
        ? answer({ message: 'Server error' }, 500)
        : answer([
            {
              number: 3,
              title: 'Fix login',
              html_url: 'https://github.com/contoso/portal/pull/3',
              user: user('sam-t'),
              created_at: '2026-12-01T10:00:00Z',
            },
          ])
    );

    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people
    );
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0].reviewers).toEqual([]);
    // Said, so the page does not read "nothing needs you" as certain.
    expect(result.pullRequests[0].reviewsUnknown).toBe(true);
  });

  it('reads later pages of reviews, and calls a history past them unknown', async () => {
    const full = Array.from({ length: 100 }, (_, i) =>
      review('jo-k', 'COMMENTED', `2026-12-01T10:${String(i % 60).padStart(2, '0')}:00Z`)
    );
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/reviews')
        ? answer(full)
        : answer([
            {
              number: 3,
              title: 'Fix login',
              html_url: 'https://github.com/contoso/portal/pull/3',
              user: user('sam-t'),
              created_at: '2026-12-01T10:00:00Z',
            },
          ])
    );
    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people
    );
    const reviewPages = fetchMock.mock.calls.filter(([url]) => String(url).includes('/reviews'));
    expect(reviewPages.map(([url]) => String(url).match(/&page=(\d)/)?.[1])).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(result.pullRequests[0].reviewsUnknown).toBe(true);
  });

  it('says nothing is unknown when the reviews were read', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/reviews')
        ? answer([])
        : answer([
            {
              number: 3,
              title: 'Fix login',
              html_url: 'https://github.com/contoso/portal/pull/3',
              user: user('sam-t'),
              created_at: '2026-12-01T10:00:00Z',
            },
          ])
    );
    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/portal'] } },
      people
    );
    expect(result.pullRequests[0].reviewsUnknown).toBeUndefined();
  });
  const listed = (number: number) => ({
    number,
    node_id: 'pr-' + number,
    title: 'Change ' + number,
    html_url: 'https://github.com/contoso/site/pull/' + number,
    repository_url: 'https://api.github.com/repos/contoso/site',
    user: user('sam-t'),
    created_at: new Date(Date.UTC(2026, 0, number)).toISOString(),
  });
  const fullPage = Array.from({ length: 100 }, (_, i) => listed(101 - i));
  const source = { token: 'token', projectRepos: { Contoso: ['contoso/*'] } };
  function graphNode(id: string) {
    return {
      id,
      isDraft: false,
      reviewRequests: {
        pageInfo: { hasNextPage: false },
        nodes:
          id === 'pr-1'
            ? [
                { requestedReviewer: { __typename: 'User', ...user('alex-m') } },
                {
                  requestedReviewer: {
                    __typename: 'Team',
                    id: 23,
                    name: 'Platform',
                    slug: 'platform',
                  },
                },
              ]
            : [],
      },
      reviews: {
        pageInfo: { hasNextPage: false },
        nodes: [review('jo-k', 'CHANGES_REQUESTED', '2026-05-01T12:00:00Z')],
      },
    };
  }

  it('finds pending reviews past 100 search results without a REST call per PR', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes('/search/issues'))
        return answer({ items: url.endsWith('&page=1') ? fullPage : [listed(1)] });
      const ids: string[] = JSON.parse(String(init.body)).variables.ids;
      return answer({ data: { nodes: ids.map(graphNode) } });
    });
    const result = await getGitHubOpenPullRequests(projects, source, people);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(result.pullRequests).toHaveLength(101);
    expect(result.pullRequests.some((pr) => pr.reviewsUnknown)).toBe(false);
    expect(result.pullRequests.find((pr) => pr.id === 1)?.reviewers).toMatchObject([
      { state: 'changes-requested' },
      { state: 'requested', person: { displayName: 'Alex Morgan' } },
      { state: 'requested', isGroup: true, person: { displayName: 'Platform' } },
    ]);
  });

  it('isolates credentials and retries only partial or errored nodes, even on HTTP 200', async () => {
    const batches: Array<{ token: string; ids: string[] }> = [];
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes('pulls?state=open')) {
        if (url.includes('fabrikam')) return answer([listed(1)]);
        return answer(url.endsWith('&page=1') ? fullPage : []);
      }
      if (url.endsWith('/graphql')) {
        const ids: string[] = JSON.parse(String(init.body)).variables.ids;
        batches.push({ token: new Headers(init.headers).get('Authorization')!, ids });
        const nodes = ids.map(graphNode);
        if (ids.includes('pr-101')) {
          nodes[0].reviews.pageInfo.hasNextPage = true;
          return answer({ data: { nodes }, errors: [{ path: ['nodes', 1, 'reviewRequests'] }] });
        }
        return answer({ data: { nodes } });
      }
      if (url.includes('/101/reviews')) return answer([]);
      return answer({}, 403);
    });
    const result = await getGitHubOpenPullRequests(
      projects,
      {
        token: 'default',
        projectRepos: { Contoso: ['contoso/site'], Fabrikam: ['fabrikam/app'] },
        credentialFor: (repo) => ({ id: repo, token: repo.split('/')[0] }),
      },
      people
    );
    expect(batches.filter((b) => b.token === 'Bearer fabrikam')).toEqual([
      { token: 'Bearer fabrikam', ids: ['pr-1'] },
    ]);
    expect(batches.filter((b) => b.token === 'Bearer contoso').flatMap((b) => b.ids)).toEqual(
      fullPage.map((pr) => pr.node_id)
    );
    expect(result.pullRequests.filter((pr) => pr.reviewsUnknown).map((pr) => pr.id)).toEqual([100]);
    expect(result.pullRequests.find((pr) => pr.id === 101)?.reviewers).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('bounds REST fallback when GitHub rejects every batch and preserves unknown rows', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('pulls?state=open'))
        return answer(url.endsWith('&page=1') ? fullPage : [listed(1)]);
      return url.endsWith('/graphql') ? answer({}, 403) : answer([]);
    });
    const result = await getGitHubOpenPullRequests(
      projects,
      { token: 'token', projectRepos: { Contoso: ['contoso/site'] } },
      people
    );
    expect(result.pullRequests.filter((pr) => pr.reviewsUnknown).map((pr) => pr.id)).toEqual([1]);
    expect(fetchMock).toHaveBeenCalledTimes(107);
  });
});
