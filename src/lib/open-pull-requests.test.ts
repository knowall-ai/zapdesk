import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OpenPullRequest, PullRequestReviewer, User } from '@/types';

const github = vi.hoisted(() => ({
  source: null as null | { failed: string[]; userMap: Record<string, string> },
  open: vi.fn(),
  people: vi.fn(),
}));
vi.mock('@/lib/github-source', () => ({
  gitHubSourceFor: async () => github.source,
  gitHubAvailable: () => true,
}));
vi.mock('@/lib/github-people', () => ({ gitHubPeopleFor: github.people }));
vi.mock('@/lib/github-open-pull-requests', () => ({ getGitHubOpenPullRequests: github.open }));

import {
  attentionFor,
  collectOpenPullRequests,
  countOpenPullRequests,
  isMe,
  markForMe,
} from './open-pull-requests';
import type { AzureDevOpsService } from './devops';

const alex: User = { id: 'a', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' };
const sam: User = { id: 's', displayName: 'Sam Taylor', email: 'sam.taylor@example.com' };
const me = { email: 'Alex.Morgan@example.com' };

function pr(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    id: 1,
    title: 'Add invoice export',
    project: 'Contoso',
    repository: 'contoso/portal',
    url: 'https://github.com/contoso/portal/pull/1',
    source: 'github',
    author: sam,
    createdAt: '2026-12-01T10:00:00Z',
    isDraft: false,
    reviewers: [],
    mine: false,
    ...overrides,
  };
}

const reviewer = (
  person: User,
  state: PullRequestReviewer['state'],
  extra: Partial<PullRequestReviewer> = {}
): PullRequestReviewer => ({ person, state, ...extra });

describe('isMe', () => {
  it('matches by email address, whatever the case', () => {
    expect(isMe(alex, me)).toBe(true);
    expect(isMe(sam, me)).toBe(false);
  });

  it('never matches by name alone: an unlinked GitHub account could be anyone', () => {
    expect(isMe({ id: 'g', displayName: 'Alex Morgan', email: '' }, me)).toBe(false);
    expect(isMe({ ...alex, email: 'other@example.com' }, me)).toBe(false);
  });

  it('never matches when nothing is known about who is signed in', () => {
    expect(isMe({ id: 'g', displayName: '', email: '' }, {})).toBe(false);
  });
});

describe('attentionFor', () => {
  it('asks me to review when I was requested and have not answered', () => {
    expect(attentionFor(pr({ reviewers: [reviewer(alex, 'requested')] }), me)).toBe('review');
  });

  it('does not ask once I have reviewed', () => {
    expect(attentionFor(pr({ reviewers: [reviewer(alex, 'approved')] }), me)).toBeUndefined();
  });

  it('does not ask me to review a draft, or for a team I may be in', () => {
    expect(
      attentionFor(pr({ isDraft: true, reviewers: [reviewer(alex, 'requested')] }), me)
    ).toBeUndefined();
    expect(
      attentionFor(
        pr({ reviewers: [reviewer({ ...alex, id: 'team' }, 'requested', { isGroup: true })] }),
        me
      )
    ).toBeUndefined();
  });

  it('tells me when a reviewer asked for changes on mine, draft or not', () => {
    expect(
      attentionFor(pr({ author: alex, reviewers: [reviewer(sam, 'changes-requested')] }), me)
    ).toBe('changes-requested');
    expect(
      attentionFor(pr({ author: alex, isDraft: true, reviewers: [reviewer(sam, 'waiting')] }), me)
    ).toBe('changes-requested');
  });

  it('says mine is ready to merge once approved and no required reviewer is outstanding', () => {
    expect(attentionFor(pr({ author: alex, reviewers: [reviewer(sam, 'approved')] }), me)).toBe(
      'approved'
    );
    const outstanding = pr({
      author: alex,
      reviewers: [
        reviewer(sam, 'approved'),
        reviewer({ id: 'r', displayName: 'Release team', email: '' }, 'requested', {
          required: true,
        }),
      ],
    });
    expect(attentionFor(outstanding, me)).toBeUndefined();
  });

  it('does not call mine approved when only part of its review history was read', () => {
    expect(
      attentionFor(
        pr({ author: alex, reviewsUnknown: true, reviewers: [reviewer(sam, 'approved')] }),
        me
      )
    ).toBeUndefined();
  });

  it('does not call mine ready with no approval yet', () => {
    expect(
      attentionFor(pr({ author: alex, reviewers: [reviewer(sam, 'requested')] }), me)
    ).toBeUndefined();
  });
});

describe('markForMe', () => {
  it('sends no email addresses to the browser, after matching on them', () => {
    const [marked] = markForMe([pr({ author: alex, reviewers: [reviewer(sam, 'approved')] })], me);
    expect(marked.mine).toBe(true);
    expect(marked.author.email).toBe('');
    expect(marked.reviewers[0].person.email).toBe('');
    expect(marked.author.displayName).toBe('Alex Morgan');
  });

  it('marks mine and why each needs me', () => {
    const [review, own] = markForMe(
      [
        pr({ id: 1, reviewers: [reviewer(alex, 'requested')] }),
        pr({ id: 2, author: alex, reviewers: [reviewer(sam, 'approved')] }),
      ],
      me
    );
    expect(review).toMatchObject({ mine: false, attention: 'review' });
    expect(own).toMatchObject({ mine: true, attention: 'approved' });
  });
});

describe('collecting', () => {
  const projects = [{ id: 'p1', name: 'Contoso' }];
  const devops = {
    getProjects: async () => projects,
    getOpenPullRequests: vi.fn(async () => ({
      pullRequests: [pr({ id: 1, source: 'devops', reviewers: [reviewer(alex, 'requested')] })],
      failedProjects: [],
      truncatedProjects: ['Contoso'],
    })),
    getOrganizationUsers: async () => [],
  } as unknown as AzureDevOpsService;

  beforeEach(() => {
    github.source = { failed: ['fabrikam/*'], userMap: {} };
    github.people.mockReset();
    github.people.mockResolvedValue({ devOpsUsers: [], linkedAccounts: {} });
    github.open.mockReset();
    github.open.mockResolvedValue({
      pullRequests: [pr({ id: 2, createdAt: '2026-12-05T00:00:00Z' })],
      failedProjects: [],
      truncatedProjects: [],
    });
  });

  it('merges both sources newest first, and names a GitHub connection it could not read', async () => {
    const result = await collectOpenPullRequests(devops, 'contoso', {}, me, null);
    expect(result.pullRequests.map((p) => p.id)).toEqual([2, 1]);
    expect(result.pullRequests[1].attention).toBe('review');
    expect(result.failedProjects).toEqual(['fabrikam/*']);
    expect(result.truncatedProjects).toEqual(['Contoso']);
    expect(github.open.mock.calls[0][3]).toEqual({ withReviews: true });
  });

  it('counts a project called "constructor" from zero', async () => {
    github.open.mockResolvedValue({
      pullRequests: [pr({ id: 2, project: 'constructor' })],
      failedProjects: [],
      truncatedProjects: [],
    });
    const result = await countOpenPullRequests(devops, 'contoso', {}, null);
    expect(result.counts.constructor).toBe(1);
  });

  it('counts per project without reading reviews or people', async () => {
    const result = await countOpenPullRequests(devops, 'contoso', {}, null);
    expect(result.counts).toEqual({ Contoso: 2 });
    // Only GitHub's are counted per repository: they have rows of their own.
    expect(result.repoCounts).toEqual({ 'contoso/contoso/portal': 1 });
    expect(github.open.mock.calls[0][3]).toEqual({ withReviews: false });
    expect(github.people).not.toHaveBeenCalled();
  });

  it('marks every project incomplete when GitHub fails outright, keeping DevOps', async () => {
    github.open.mockRejectedValue(new Error('GitHub down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await countOpenPullRequests(devops, 'contoso', {}, null);
    expect(result.counts).toEqual({ Contoso: 1 });
    expect(result.failedProjects).toEqual(['Contoso']);
  });
});
