// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    data: { hasDevOpsToken: true, user: { id: 'u' } },
    status: 'authenticated',
  }),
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

import ProjectsPage from './page';

const project = (name: string) => ({
  id: name.toLowerCase(),
  name,
  devOpsOrg: 'contoso',
  devOpsProject: name,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
});

function answerWith(counts: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = url.startsWith('/api/devops/projects')
        ? { projects: [project('Contoso'), project('Fabrikam'), project('Northwind')] }
        : counts;
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
}

beforeEach(() =>
  answerWith({
    counts: { Contoso: 3, Northwind: 500 },
    failedProjects: ['Fabrikam', 'contoso-labs/*'],
    truncatedProjects: ['Northwind'],
  })
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (name: string) => screen.getByRole('link', { name }).closest('tr') as HTMLElement;

describe('Projects page pull request counts', () => {
  it('shows 0+ rather than 0 for a project whose list was cut off', async () => {
    answerWith({ counts: {}, failedProjects: [], truncatedProjects: ['Northwind'] });
    render(<ProjectsPage />);

    const count = await screen.findByRole('link', { name: '0+' });
    expect(row('Northwind').contains(count)).toBe(true);
  });

  it('asks only for counts, and links each to its pull requests', async () => {
    render(<ProjectsPage />);

    const count = await screen.findByRole('link', { name: '3' });
    expect(count.getAttribute('href')).toBe('/pull-requests?view=all&project=Contoso');
    expect(row('Contoso').contains(count)).toBe(true);
    const calls = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls;
    expect(calls.map(([url]) => url)).toContain('/api/devops/pull-requests?counts=1');
  });

  it('shows ? for a project it could not read, N+ when cut off, and names other failures', async () => {
    render(<ProjectsPage />);

    await screen.findByRole('link', { name: '500+' });
    expect(
      within(row('Fabrikam')).getByTitle("Could not read this project's pull requests")
    ).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('contoso-labs/*');
    expect(screen.getByRole('status').textContent).not.toContain('Fabrikam');
  });
});
