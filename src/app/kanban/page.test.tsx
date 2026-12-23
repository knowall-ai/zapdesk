// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
// Signed in without a DevOps token: the board skips its fetch, which is all
// this layout check needs.
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: {} }, status: 'authenticated' }),
}));
vi.mock('@/components/layout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const organization = vi.hoisted(() => ({ selectedOrganization: { accountName: 'contoso' } }));
vi.mock('@/components/providers/OrganizationProvider', () => ({
  useOrganization: () => organization,
}));
vi.mock('@/components/providers/SourceProvider', () => ({
  useSourceFilter: () => ({ sourceFilter: 'both', sourceReady: true }),
}));

import KanbanPage from './page';

afterEach(cleanup);

describe('Kanban page height (#818)', () => {
  it('sizes the page from the window, not a percentage of <main>', async () => {
    render(<KanbanPage />);
    const page = await screen.findByTestId('kanban-page');

    // `h-full` collapsed to `auto` where <main>'s flexed height was not
    // treated as definite, leaving the board at its 16rem minimum with a blank
    // strip below. The window less the h-14 header is always definite.
    expect(page.className).toContain('h-[calc(100vh-3.5rem)]');
    expect(page.className).not.toMatch(/\bh-full\b/);
    // Still one scrollbar (#670): the page clips, and grows on a short window.
    expect(page.className).toContain('overflow-hidden');
    expect(page.className).toContain('min-h-fit');
  });

  it('lets the board take the rest of the height and scroll itself', async () => {
    render(<KanbanPage />);
    const page = await screen.findByTestId('kanban-page');
    const board = page.children[1] as HTMLElement;

    for (const cls of ['grow', 'basis-0', 'min-h-64', 'overflow-auto']) {
      expect(board.classList.contains(cls)).toBe(true);
    }
  });
});
