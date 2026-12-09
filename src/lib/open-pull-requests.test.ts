import { describe, it, expect } from 'vitest';
import { attentionFor, isMe, markForMe } from './open-pull-requests';
import type { OpenPullRequest, PullRequestReviewer, User } from '@/types';

const alex: User = { id: 'a', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' };
const sam: User = { id: 's', displayName: 'Sam Taylor', email: 'sam.taylor@example.com' };
const me = { email: 'Alex.Morgan@example.com', name: 'Alex Morgan' };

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

  it('matches by name only when the person has no address', () => {
    expect(isMe({ id: 'g', displayName: 'alex morgan', email: '' }, me)).toBe(true);
    // Same name, different address: someone else.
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

  it('does not call mine ready with no approval yet', () => {
    expect(
      attentionFor(pr({ author: alex, reviewers: [reviewer(sam, 'requested')] }), me)
    ).toBeUndefined();
  });
});

describe('markForMe', () => {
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
