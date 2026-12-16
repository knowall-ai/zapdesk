// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import GitHubSettings from './GitHubSettings';

// Step 3 of the GitHub page: tick or untick every repository at once, set one
// project for every ticked repository, and close the list.

const repo = (fullName: string, projectId: string | null = null) => ({
  id: fullName.length,
  fullName,
  private: false,
  archived: false,
  openItems: 0,
  projectId,
});

const settings = {
  app: true,
  github: null,
  accounts: [],
  apps: [],
  installations: [
    {
      id: 12,
      account: 'contoso',
      accountType: 'Organization',
      repositorySelection: 'selected',
      repos: [
        repo('contoso/api'),
        repo('contoso/portal', 'p1'),
        repo('contoso/web'),
        // On a project this user cannot edit: left alone
        repo('contoso/finance', 'p3'),
      ],
    },
  ],
  projects: [
    { id: 'p1', name: 'Help Desk', canManage: true, installationId: 12 },
    { id: 'p2', name: 'Internal', canManage: true, installationId: null },
    { id: 'p3', name: 'Finance', canManage: false, installationId: 12 },
  ],
};

const checkbox = (name: string) =>
  screen.getByRole('checkbox', { name: `Show ${name}` }) as HTMLInputElement;

async function openRepositories() {
  render(<GitHubSettings org="acme" />);
  // Two repositories are already shown on projects, so the button changes them
  fireEvent.click(await screen.findByRole('button', { name: 'Change repositories' }));
}

describe('GitHubSettings organisation row (#760)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  const withRepos = (repos: ReturnType<typeof repo>[]) => ({
    ...settings,
    installations: [{ ...settings.installations[0], repos }],
  });

  it('offers to choose repositories when none are shown yet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(withRepos([repo('contoso/api'), repo('contoso/web')])))
    );
    render(<GitHubSettings org="acme" />);
    expect(await screen.findByRole('button', { name: 'Choose repositories' })).toBeTruthy();
    expect(screen.getByText('Connected, no repositories chosen')).toBeTruthy();
  });

  it('offers to change repositories once some are shown, with how many', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(settings))
    );
    render(<GitHubSettings org="acme" />);
    expect(await screen.findByRole('button', { name: 'Change repositories' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose repositories' })).toBeNull();
    expect(screen.getByText('Connected, 2 repositories shown')).toBeTruthy();
  });

  it('hides the button while that organisation’s list is open, and shows it again on close', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(settings))
    );
    await openRepositories();
    expect(screen.queryByRole('button', { name: 'Change repositories' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('button', { name: 'Change repositories' })).toBeTruthy();
  });
});

describe('GitHubSettings repository list', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(settings))
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('ticks every repository the user may change, under the connected project', async () => {
    await openRepositories();
    fireEvent.click(screen.getByRole('button', { name: 'Tick all' }));

    for (const name of ['contoso/api', 'contoso/portal', 'contoso/web']) {
      expect(checkbox(name).checked).toBe(true);
    }
    expect(
      (screen.getByRole('combobox', { name: 'Project for contoso/api' }) as HTMLSelectElement).value
    ).toBe('p1');
    expect(screen.getByRole('button', { name: /Save \(2 changes\)/ })).toBeTruthy();
  });

  it('unticks every repository except one on a project the user cannot edit', async () => {
    await openRepositories();
    fireEvent.click(screen.getByRole('button', { name: 'Untick all' }));

    expect(checkbox('contoso/portal').checked).toBe(false);
    expect(checkbox('contoso/finance').checked).toBe(true);
  });

  it('sets one project for every ticked repository', async () => {
    await openRepositories();
    fireEvent.click(screen.getByRole('button', { name: 'Tick all' }));
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Project for all ticked repositories' }),
      {
        target: { value: 'p2' },
      }
    );

    for (const name of ['contoso/api', 'contoso/portal', 'contoso/web']) {
      const select = screen.getByRole('combobox', { name: `Project for ${name}` });
      expect((select as HTMLSelectElement).value).toBe('p2');
    }
    // Not the user's to move
    expect(screen.queryByRole('combobox', { name: 'Project for contoso/finance' })).toBeNull();
  });

  it('closes the list, asking first when there are unsaved changes', async () => {
    await openRepositories();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show contoso/api' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Tick all' })).not.toBeNull();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('button', { name: 'Tick all' })).toBeNull();
    expect(within(document.body).getByText(/next to an organisation above/)).toBeTruthy();
  });
});

describe('GitHubSettings repository list with a search', () => {
  // Ten or more repositories, so the page offers a search
  const many = {
    ...settings,
    installations: [
      {
        ...settings.installations[0],
        repos: [
          ...['api-1', 'api-2', 'api-3', 'api-4', 'api-5'].map((name) => repo(`contoso/${name}`)),
          repo('contoso/api-6', 'p1'),
          ...['web-1', 'web-2', 'web-3'].map((name) => repo(`contoso/${name}`)),
          repo('contoso/web-4', 'p1'),
        ],
      },
    ],
  };

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(many))
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  async function search(text: string) {
    await openRepositories();
    fireEvent.change(screen.getByPlaceholderText('Search repositories'), {
      target: { value: text },
    });
  }

  it('ticks only the repositories the search matches', async () => {
    await search('api');
    fireEvent.click(screen.getByRole('button', { name: 'Tick all found' }));
    fireEvent.change(screen.getByPlaceholderText('Search repositories'), {
      target: { value: '' },
    });

    for (const name of ['api-1', 'api-2', 'api-3', 'api-4', 'api-5', 'api-6']) {
      expect(checkbox(`contoso/${name}`).checked).toBe(true);
    }
    for (const name of ['web-1', 'web-2', 'web-3']) {
      expect(checkbox(`contoso/${name}`).checked).toBe(false);
    }
    expect(checkbox('contoso/web-4').checked).toBe(true);
  });

  it('unticks only the repositories the search matches', async () => {
    await search('web');
    fireEvent.click(screen.getByRole('button', { name: 'Untick all found' }));
    fireEvent.change(screen.getByPlaceholderText('Search repositories'), {
      target: { value: '' },
    });

    expect(checkbox('contoso/web-4').checked).toBe(false);
    expect(checkbox('contoso/api-6').checked).toBe(true);
  });

  it('sets the project only for ticked repositories the search matches', async () => {
    await search('web');
    fireEvent.click(screen.getByRole('button', { name: 'Tick all found' }));
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Project for all ticked repositories' }),
      {
        target: { value: 'p2' },
      }
    );
    fireEvent.change(screen.getByPlaceholderText('Search repositories'), {
      target: { value: '' },
    });

    const projectOf = (name: string) =>
      (screen.getByRole('combobox', { name: `Project for contoso/${name}` }) as HTMLSelectElement)
        .value;
    expect(projectOf('web-1')).toBe('p2');
    expect(projectOf('web-4')).toBe('p2');
    // Outside the search: keeps its project
    expect(projectOf('api-6')).toBe('p1');
  });
});
