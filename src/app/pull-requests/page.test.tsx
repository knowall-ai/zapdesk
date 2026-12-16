// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import type { OpenPullRequest } from '@/types';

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

    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Needs my attention1',
      'Mine0',
      'All open2',
    ]);
    expect(within(tabs[0]).getByText('1')).toBeTruthy();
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
