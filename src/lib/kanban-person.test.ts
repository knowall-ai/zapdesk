import { describe, it, expect } from 'vitest';
import { personGroupName, UNASSIGNED_GROUP } from './kanban-person';
import { assigneeEmails, pullRequestsForGroup, summariseGroupActivity } from './activity-summary';
import { activityHref } from './pull-request-filters';
import type { PullRequestActivity, StandupColumn, StandupWorkItem, User } from '@/types';

// /kanban?groupBy=person showed Next.js's client-side exception page instead
// of the board (#792). These are the data shapes the person view reads that
// the project view does not, each of which threw before.

function card(id: number, assignee?: unknown): StandupWorkItem {
  return {
    id,
    title: `Item ${id}`,
    state: 'Active',
    stateCategory: 'InProgress',
    workItemType: 'Task',
    assignee: assignee as User | undefined,
    updatedAt: '2026-10-16T09:00:00Z',
    createdAt: '2026-10-16T09:00:00Z',
    project: 'Contoso',
    devOpsUrl: '',
    tags: [],
  };
}

const columns = (items: StandupWorkItem[]): StandupColumn[] => [
  { name: 'Active', category: 'InProgress', items },
];

/** A pull request as it might arrive, fields missing or malformed. */
function looseRow(fields: Record<string, unknown>): PullRequestActivity {
  return {
    id: 1,
    title: 'Fix the thing',
    project: 'Contoso',
    repository: 'web',
    url: 'https://example.com/pr/1',
    createdAt: '2026-10-16T09:00:00Z',
    activity: ['created'],
    workItemIds: [],
    ...fields,
  } as unknown as PullRequestActivity;
}

describe('personGroupName (#792)', () => {
  it('uses the assignee display name', () => {
    expect(personGroupName({ id: '1', displayName: 'Alex Morgan', email: '' })).toBe('Alex Morgan');
  });

  it.each([
    ['no assignee', undefined],
    ['a null assignee', null],
    ['an assignee with no display name', { id: '1', email: 'alex@example.com' }],
    ['an empty display name', { id: '1', displayName: '', email: '' }],
    ['a display name that is not a string', { id: '1', displayName: 42, email: '' }],
    ['a whole identity as the display name', { id: '1', displayName: { name: 'x' }, email: '' }],
  ])('puts %s under Unassigned', (_label, assignee) => {
    expect(personGroupName(assignee as Partial<User> | null | undefined)).toBe(UNASSIGNED_GROUP);
  });

  it('gives names that sort with localeCompare, whatever the assignee holds', () => {
    const names = [card(1, { displayName: 42 }), card(2, 'Sam Taylor'), card(3)].map((c) =>
      personGroupName(c.assignee)
    );
    expect(() => names.sort((a, b) => a.localeCompare(b))).not.toThrow();
  });
});

describe('person-view activity with incomplete data (#792)', () => {
  it('skips a pull request with no author instead of throwing', () => {
    const rows = [
      looseRow({ id: 1, author: undefined }),
      looseRow({ id: 2, author: null }),
      looseRow({ id: 3, author: { id: 'a', displayName: 'Alex Morgan', email: '' } }),
    ];
    expect(pullRequestsForGroup(rows, 'person', 'Alex Morgan').map((p) => p.id)).toEqual([3]);
  });

  it('copes with an author whose name or email is missing or not a string', () => {
    const rows = [
      looseRow({ id: 1, author: { id: 'a' } }),
      looseRow({ id: 2, author: { id: 'b', displayName: 7, email: 7 } }),
      looseRow({ id: 3, author: { id: 'c', email: 'Alex@Example.com ' } }),
    ];
    expect(
      pullRequestsForGroup(rows, 'person', 'Alex Morgan', new Set(['alex@example.com'])).map(
        (p) => p.id
      )
    ).toEqual([3]);
  });

  it('reads no emails from assignees without a usable one', () => {
    const emails = assigneeEmails(
      columns([
        card(1),
        card(2, { displayName: 'Alex Morgan' }),
        card(3, { displayName: 'Sam Taylor', email: null }),
        card(4, { displayName: 'Sam Taylor', email: 12 }),
        card(5, { displayName: 'Sam Taylor', email: ' Sam@Example.com' }),
      ])
    );
    expect([...emails]).toEqual(['sam@example.com']);
  });

  it('summarises a pull request with no activity or work item list', () => {
    const summary = summariseGroupActivity(
      columns([card(1, { displayName: 'Alex Morgan' })]),
      [looseRow({ activity: undefined, workItemIds: undefined })],
      Date.parse('2026-10-15T12:00:00Z')
    );
    expect(summary.pullRequests).toEqual({ created: 0, updated: 0, merged: 0 });
  });

  it('builds the person link when a pull request has no author', () => {
    const href = activityHref(
      { org: 'contoso', sources: 'both', since: '2026-10-15T12:00:00Z', person: 'Alex Morgan' },
      [
        looseRow({ author: undefined }),
        looseRow({ author: { id: 'gh-1', displayName: 'alexm', email: '' } }),
      ],
      'created'
    );
    const params = new URL(href, 'https://example.com').searchParams;
    expect(params.get('person')).toBe('Alex Morgan');
    expect(params.getAll('authorId')).toEqual(['gh-1']);
  });
});
