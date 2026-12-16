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

const repo = (projectName: string, name: string) => ({
  project: projectName,
  repo: name,
  wholeOrg: name.endsWith('/*'),
  url: `https://github.com/${name.replace('/*', '')}`,
});

function answerWith(counts: unknown, repos: unknown = { repos: [], failed: [] }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = url.startsWith('/api/devops/projects')
        ? { projects: [project('Contoso'), project('Fabrikam'), project('Northwind')] }
        : url.startsWith('/api/github/project-repos')
          ? repos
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

describe('Projects page GitHub repositories', () => {
  it('shows each repository under its project with a GitHub mark and its own count', async () => {
    answerWith(
      {
        counts: { Contoso: 4 },
        repoCounts: {
          'contoso/contoso-labs/portal': 2,
          'contoso/contoso-labs/docs': 1,
        },
        failedProjects: [],
        truncatedProjects: [],
      },
      {
        repos: [repo('Contoso', 'contoso-labs/portal'), repo('Contoso', 'contoso-labs/*')],
        failed: [],
      }
    );
    render(<ProjectsPage />);

    const portal = await screen.findByRole('link', { name: 'contoso-labs/portal' });
    expect(portal.getAttribute('href')).toBe('https://github.com/contoso-labs/portal');
    const portalRow = portal.closest('tr') as HTMLElement;
    expect(within(portalRow).getByTitle('GitHub')).toBeTruthy();
    expect(within(portalRow).getByRole('link', { name: '2' }).getAttribute('href')).toBe(
      '/pull-requests?view=all&project=Contoso&repo=contoso-labs%2Fportal'
    );
    // The repository rows follow their project's row.
    expect(row('Contoso').nextElementSibling).toBe(portalRow);
    expect(within(row('Contoso')).getByTitle('Azure DevOps')).toBeTruthy();

    // owner/* counts the repositories not named on their own row.
    const all = screen.getByRole('link', { name: 'All contoso-labs repositories' }).closest('tr');
    // ...and links to just those, leaving out the repositories with rows.
    expect(
      within(all as HTMLElement)
        .getByRole('link', { name: '1' })
        .getAttribute('href')
    ).toBe(
      '/pull-requests?view=all&project=Contoso&repo=contoso-labs%2F*&except=contoso-labs%2Fportal'
    );
    expect(screen.getByText(/with 2 GitHub repositories/)).toBeTruthy();
  });

  it('names a GitHub connection whose repositories could not be read', async () => {
    answerWith(
      { counts: {}, repoCounts: {}, failedProjects: [], truncatedProjects: [] },
      { repos: [], failed: ['contoso-labs'] }
    );
    render(<ProjectsPage />);

    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('could not load repositories from contoso-labs');
  });
});

describe('Projects page when the GitHub repositories cannot load', () => {
  it('says so instead of quietly showing no repository rows', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/github/project-repos')) return new Response('{}', { status: 500 });
        const body = url.startsWith('/api/devops/projects')
          ? { projects: [project('Contoso')] }
          : { counts: {}, repoCounts: {}, failedProjects: [], truncatedProjects: [] };
        return new Response(JSON.stringify(body), { status: 200 });
      })
    );
    render(<ProjectsPage />);

    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('Could not load the GitHub repositories');
  });
});
