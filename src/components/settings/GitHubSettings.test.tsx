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
  fireEvent.click(await screen.findByRole('button', { name: 'Choose repositories' }));
}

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
