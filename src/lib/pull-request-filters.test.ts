import { describe, it, expect } from 'vitest';
import {
  countPullRequestViews,
  filterPullRequests,
  openPullRequestCounts,
  parsePullRequestView,
} from './pull-request-filters';
import type { OpenPullRequest } from '@/types';

function pr(overrides: Partial<OpenPullRequest>): OpenPullRequest {
  return {
    id: 1,
    title: 'Add invoice export',
    project: 'Contoso',
    repository: 'contoso/portal',
    url: 'https://example.com/pr/1',
    source: 'devops',
    author: { id: 's', displayName: 'Sam Taylor', email: 'sam.taylor@example.com' },
    createdAt: '2026-12-01T10:00:00Z',
    isDraft: false,
    reviewers: [],
    mine: false,
    ...overrides,
  };
}

const all = [
  pr({ id: 1, createdAt: '2026-12-01T00:00:00Z', attention: 'approved', mine: true }),
  pr({ id: 2, createdAt: '2026-12-02T00:00:00Z', attention: 'review' }),
  pr({ id: 3, createdAt: '2026-12-03T00:00:00Z', attention: 'changes-requested', mine: true }),
  pr({ id: 4, createdAt: '2026-12-04T00:00:00Z', project: 'Fabrikam', title: 'Fix login' }),
  pr({ id: 5, createdAt: '2026-12-05T00:00:00Z', isDraft: true, mine: true }),
];
const none = { project: '', query: '', showDrafts: true };
const ids = (list: OpenPullRequest[]) => list.map((p) => p.id);

describe('parsePullRequestView', () => {
  it('defaults to what needs my attention', () => {
    expect(parsePullRequestView(null)).toBe('attention');
    expect(parsePullRequestView('nonsense')).toBe('attention');
    expect(parsePullRequestView('mine')).toBe('mine');
  });
});

describe('filterPullRequests', () => {
  it('lists reviews first, then changes asked for, then ready to merge', () => {
    expect(ids(filterPullRequests(all, { view: 'attention', ...none }))).toEqual([2, 3, 1]);
  });

  it('lists mine and all open newest first', () => {
    expect(ids(filterPullRequests(all, { view: 'mine', ...none }))).toEqual([5, 3, 1]);
    expect(ids(filterPullRequests(all, { view: 'all', ...none }))).toEqual([5, 4, 3, 2, 1]);
  });

  it('filters by project, text, #number and drafts', () => {
    expect(ids(filterPullRequests(all, { view: 'all', ...none, project: 'fabrikam' }))).toEqual([
      4,
    ]);
    expect(ids(filterPullRequests(all, { view: 'all', ...none, query: 'LOGIN' }))).toEqual([4]);
    expect(ids(filterPullRequests(all, { view: 'all', ...none, query: '#3' }))).toEqual([3]);
    expect(ids(filterPullRequests(all, { view: 'mine', ...none, showDrafts: false }))).toEqual([
      3, 1,
    ]);
  });
});

describe('countPullRequestViews', () => {
  it('counts each tab with the other filters applied', () => {
    expect(countPullRequestViews(all, none)).toEqual({ attention: 3, mine: 3, all: 5 });
    expect(countPullRequestViews(all, { ...none, showDrafts: false })).toEqual({
      attention: 3,
      mine: 2,
      all: 4,
    });
  });
});

describe('openPullRequestCounts', () => {
  it('counts per project, ignoring case', () => {
    const counts = openPullRequestCounts([...all, pr({ project: 'contoso' })]);
    expect(counts.get('contoso')).toBe(5);
    expect(counts.get('fabrikam')).toBe(1);
  });
});
