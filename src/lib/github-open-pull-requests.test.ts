import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getGitHubOpenPullRequests,
  gitHubReviewers,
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

    expect(result).toEqual({ pullRequests: [], failedProjects: ['Fabrikam'] });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContainEqual(
      expect.stringContaining('hidden/repo')
    );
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
  });
});
