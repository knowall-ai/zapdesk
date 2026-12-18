// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, cleanup, within } from '@testing-library/react';
import { activityHref } from '@/lib/pull-request-filters';
import type { PullRequestActivity, OpenPullRequest } from '@/types';

const params = vi.hoisted(() => ({ value: new URLSearchParams() }));
const replace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  useSearchParams: () => params.value,
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { hasDevOpsToken: true, user: {} }, status: 'authenticated' }),
}));
vi.mock('@/components/layout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
// One object, as the real provider gives: a new one each render would refetch.
const organization = vi.hoisted(() => ({ selectedOrganization: { accountName: 'contoso' } }));
vi.mock('@/components/providers/OrganizationProvider', () => ({
  useOrganization: () => organization,
}));
vi.mock('@/components/providers/SourceProvider', () => ({
  useSourceFilter: () => ({ sourceFilter: 'both', sourceReady: true }),
}));

import PullRequestsPage from './page';

function pr(overrides: Partial<OpenPullRequest>): OpenPullRequest {
  return {
    id: 1,
    title: 'Add invoice export',
    project: 'Contoso',
    repository: 'portal',
    url: 'https://dev.azure.com/contoso/Contoso/_git/portal/pullrequest/1',
    source: 'devops',
    author: { id: 's', displayName: 'Sam Taylor', email: 'sam.taylor@example.com' },
    createdAt: new Date().toISOString(),
    isDraft: false,
    reviewers: [],
    mine: false,
    ...overrides,
  };
}

const pullRequests = [
  pr({
    id: 1,
    title: 'Add invoice export',
    attention: 'review',
    reviewers: [
      {
        person: { id: 'a', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' },
        state: 'requested',
      },
    ],
  }),
  pr({
    id: 7,
    title: 'Fix login',
    project: 'Fabrikam',
    repository: 'fabrikam/app',
    url: 'https://github.com/fabrikam/app/pull/7',
    source: 'github',
  }),
];

beforeEach(() => {
  params.value = new URLSearchParams();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ pullRequests, failedProjects: [], truncatedProjects: [] }), {
          status: 200,
        })
    )
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Pull requests page', () => {
  it('opens on what needs my attention, with counts on each tab', async () => {
    render(<PullRequestsPage />);

    const link = await screen.findByRole('link', { name: 'Add invoice export' });
    expect(link.getAttribute('href')).toBe(pullRequests[0].url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByText('Review requested')).toBeTruthy();
    expect(screen.queryByText('Fix login')).toBeNull();

    expect(within(screen.getByTestId('pr-tab-attention')).getByText('1')).toBeTruthy();
    expect(within(screen.getByTestId('pr-tab-mine')).getByText('0')).toBeTruthy();
    expect(within(screen.getByTestId('pr-tab-all')).getByText('2')).toBeTruthy();
  });

  it('says when reviews could not be read, so an empty list is not taken as certain', async () => {
    params.value = new URLSearchParams('view=all');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              pullRequests: [
                pr({ id: 9, title: 'Tidy styles', reviewsUnknown: true }),
                pr({
                  id: 10,
                  title: 'Add search',
                  reviewsUnknown: true,
                  reviewers: [
                    {
                      person: { id: 'a', displayName: 'Alex Morgan', email: '' },
                      state: 'requested',
                    },
                  ],
                }),
              ],
              failedProjects: [],
              truncatedProjects: [],
            }),
            { status: 200 }
          )
      )
    );
    render(<PullRequestsPage />);

    const note = await screen.findByText(/Reviews could not be read for 2 pull requests,/);
    expect(note.textContent).toContain('Needs my attention may be missing some');
    expect(screen.getByText('Unknown')).toBeTruthy();
  });

  it('shows one project from the link on the Projects page, opening in GitHub', async () => {
    params.value = new URLSearchParams('view=all&project=Fabrikam');
    render(<PullRequestsPage />);

    const link = await screen.findByRole('link', { name: 'Fix login' });
    expect(link.getAttribute('href')).toBe('https://github.com/fabrikam/app/pull/7');
    expect(screen.queryByText('Add invoice export')).toBeNull();
    expect(screen.getByLabelText('GitHub')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in GitHub' }).getAttribute('href')).toBe(
      'https://github.com/fabrikam/app/pull/7'
    );
  });
});

describe('Kanban activity links', () => {
  const since = '2026-10-16T10:30:00.000Z';
  const row: PullRequestActivity = {
    id: 42,
    title: 'Export invoices',
    repository: 'portal',
    project: 'A & B',
    url: 'https://example.test/pr/42',
    author: { id: 'sam', displayName: 'Sam T.', email: 'sam@example.test' },
    createdAt: since,
    activity: ['created', 'merged'],
    workItemIds: [],
  };

  it('keeps the board author alias, project and activity window and clears stale aliases', async () => {
    const href = activityHref(
      { since, org: 'contoso', sources: 'both', project: row.project, person: 'Sam Taylor' },
      [row],
      'merged'
    );
    params.value = new URL(href, 'https://example.test').searchParams;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          since,
          pullRequests: [
            row,
            { ...row, id: 43, title: 'Still open', activity: ['created'] },
            { ...row, id: 44, title: 'Another project', project: 'Other' },
            {
              ...row,
              id: 45,
              title: 'Another author',
              author: { id: 'alex', displayName: 'Alex Morgan' },
            },
          ],
        })
      )
    );
    render(<PullRequestsPage />);
    expect(await screen.findByRole('link', { name: row.title })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(
      '/api/devops/pr-activity?since=' + encodeURIComponent(since),
      expect.anything()
    );
    expect(screen.queryByText(/Still open|Another author|Another project/)).toBeNull();
    expect(screen.getByDisplayValue('Sam Taylor')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Person'), { target: { value: '' } });
    const cleared = new URL(replace.mock.lastCall![0], 'https://example.test');
    expect(Object.fromEntries(cleared.searchParams)).toEqual({
      view: 'all',
      project: row.project,
      activity: 'merged',
      org: 'contoso',
      sources: 'both',
      since,
    });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: '' } });
    const open = new URL(replace.mock.lastCall![0], 'https://example.test');
    expect(Object.fromEntries(open.searchParams)).toEqual({
      view: 'all',
      project: row.project,
      person: 'Sam Taylor',
      authorId: 'sam',
    });
  });

  it.each([
    ['other', 'both'],
    ['contoso', 'github'],
  ])('blocks a saved count outside its scope (%s, %s)', (org, sources) => {
    params.value = new URLSearchParams({ activity: 'merged', since, org, sources });
    render(<PullRequestsPage />);
    expect(screen.getByRole('alert').textContent).toContain('different organisation or source');
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('hides substitute results when the API rejects the saved window', async () => {
    params.value = new URLSearchParams({ activity: 'merged', since });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ since: '2026-11-16T10:30:00Z', pullRequests: [row] }))
    );
    render(<PullRequestsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('expired');
    expect(screen.queryByText(row.title)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open Kanban board' }).getAttribute('href')).toBe(
      '/kanban'
    );
  });

  it('starts the working-day window when activity is selected after a long idle period', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 9, 14, 9));
      render(<PullRequestsPage />);
      await screen.findByText('Add invoice export');
      vi.setSystemTime(new Date(2026, 9, 14, 17));
      fireEvent.change(screen.getByLabelText('State'), { target: { value: 'created' } });
      const activity = new URL(replace.mock.lastCall![0], 'https://example.test');
      expect(activity.searchParams.get('since')).toBe(new Date(2026, 9, 13, 17).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters open rows and tab counts by author', async () => {
    params.value = new URLSearchParams({ view: 'all', person: 'Alex Morgan' });
    render(<PullRequestsPage />);
    expect(await screen.findByText('No open pull requests match.')).toBeTruthy();
    expect(within(screen.getByTestId('pr-tab-attention')).getByText('0')).toBeTruthy();
    expect(within(screen.getByTestId('pr-tab-mine')).getByText('0')).toBeTruthy();
    expect(within(screen.getByTestId('pr-tab-all')).getByText('0')).toBeTruthy();
  });
});
