// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ProjectTeamCard, { formatHours } from './ProjectTeamCard';

const members = [
  { id: 'u1', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' },
  { id: 'u2', displayName: 'Sam Taylor', email: 'sam.taylor@example.com' },
];

const workItem = (id: number, title: string, completedWork: number) => ({
  id,
  title,
  state: 'Active',
  workItemType: 'Task',
  completedWork,
});

function answer(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: string) => {
    const match = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!match) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify(routes[match]), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('formatHours', () => {
  it('shows whole hours bare and others to one decimal', () => {
    expect(formatHours(3)).toBe('3h');
    expect(formatHours(2.25)).toBe('2.3h');
    expect(formatHours(0)).toBe('0h');
  });
});

describe('ProjectTeamCard (#282)', () => {
  it("lists the project's team, and a click shows that member's tasks and hours in this project", async () => {
    const fetchMock = answer({
      '/api/devops/projects/ABC%20Inc/team': { members },
      '/api/devops/projects/ABC%20Inc/assigned-work': {
        workItems: [workItem(11, 'Fix login', 3), workItem(12, 'Write docs', 1.5)],
      },
    });
    render(<ProjectTeamCard org="contoso" project="ABC Inc" />);

    const alex = await screen.findByRole('button', { name: /Alex Morgan/ });
    expect(screen.getByText('Team (2)')).toBeTruthy();
    expect(alex.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(alex);
    expect(await screen.findByText('Fix login')).toBeTruthy();
    expect(alex.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/2 items, 4\.5h logged/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Fix login/ }).getAttribute('href')).toBe(
      '/tickets/11'
    );

    const workCall = fetchMock.mock.calls.find(([url]) => url.includes('assigned-work'));
    expect(workCall?.[0]).toBe(
      '/api/devops/projects/ABC%20Inc/assigned-work?assignee=alex.morgan%40example.com'
    );
    expect((workCall as unknown as [string, RequestInit])[1].headers).toEqual({
      'x-devops-org': 'contoso',
    });

    // Closing and reopening uses what was already loaded
    fireEvent.click(alex);
    expect(screen.queryByText('Fix login')).toBeNull();
    fireEvent.click(alex);
    expect(screen.getByText('Fix login')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('assigned-work'))).toHaveLength(1);
  });

  it('says so when a member has nothing assigned in the project', async () => {
    answer({
      '/api/devops/projects/ABC%20Inc/team': { members },
      '/api/devops/projects/ABC%20Inc/assigned-work': { workItems: [] },
    });
    render(<ProjectTeamCard org="contoso" project="ABC Inc" />);

    fireEvent.click(await screen.findByRole('button', { name: /Sam Taylor/ }));
    expect(await screen.findByText('Nothing assigned to Sam Taylor in this project')).toBeTruthy();
  });

  it('says the hours cover only the most recent items when the list was truncated', async () => {
    answer({
      '/api/devops/projects/ABC%20Inc/team': { members },
      '/api/devops/projects/ABC%20Inc/assigned-work': {
        workItems: [workItem(11, 'Fix login', 3), workItem(12, 'Write docs', 1.5)],
        truncated: true,
      },
    });
    render(<ProjectTeamCard org="contoso" project="ABC Inc" />);

    fireEvent.click(await screen.findByRole('button', { name: /Alex Morgan/ }));
    expect(await screen.findByText('4.5h logged on the most recent 2 items only')).toBeTruthy();
    expect(screen.queryByText(/^2 items, /)).toBeNull();
  });

  it('shows an error rather than an empty team when the team cannot be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answer({});
    render(<ProjectTeamCard org="contoso" project="ABC Inc" />);
    expect(await screen.findByText('Could not load the team')).toBeTruthy();
  });
});
