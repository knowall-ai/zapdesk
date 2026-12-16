// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { Ticket } from '@/types';

/**
 * #789 review: an edit in progress on the Details tab survives a look at the
 * Timeline. The tab stays mounted, only hidden, so the Resolution editor (and
 * a picture still being read into it) is never torn down.
 */
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/tickets/7',
}));

vi.mock('@/hooks/useMentionableUsers', () => ({
  useMentionableUsers: () => ({ users: [], loading: false }),
}));

// The screen and its children read the selected organisation; one stub covers
// all of them without standing up the provider's own fetching.
vi.mock('@/components/providers/OrganizationProvider', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
  useOrganization: () => ({
    organizations: [],
    selectedOrganization: { name: 'KnowAll', id: 'org1' },
    setSelectedOrganization: () => {},
    isLoading: false,
    error: null,
    refetch: async () => {},
  }),
}));

import TicketDetail from './TicketDetail';

const ticket = (overrides: Partial<Ticket> = {}): Ticket =>
  ({
    id: 7,
    workItemId: 7,
    title: 'FW: question',
    description: '',
    status: 'open',
    devOpsState: 'Active',
    workItemType: 'Task',
    requester: {
      id: 'c1',
      displayName: 'Dana',
      email: 'dana@example.test',
      timezone: 'Europe/London',
      tags: [],
    },
    tags: ['ticket'],
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-02T00:00:00Z'),
    devOpsUrl: 'https://dev.azure.test/item/7',
    project: 'Internal',
    comments: [],
    ...overrides,
  }) as unknown as Ticket;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]', { status: 200 }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TicketDetail: Resolution editor across tabs', () => {
  it('keeps the same editor, and its draft, while Timeline is open', () => {
    render(
      <TicketDetail
        ticket={ticket({ workItemType: 'Bug' })}
        comments={[]}
        onResolutionChange={vi.fn().mockResolvedValue(undefined)}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'No resolution' }));
    const editor = screen.getByRole('textbox', { name: 'Resolution' });
    editor.innerHTML = '<p>Half-written fix</p>';
    fireEvent.input(editor);

    fireEvent.click(screen.getByRole('button', { name: /Timeline/ }));
    expect(screen.queryByRole('textbox', { name: 'Resolution' })).toBeNull();
    expect(editor.isConnected).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    const again = screen.getByRole('textbox', { name: 'Resolution' });
    expect(again).toBe(editor);
    expect(again.textContent).toBe('Half-written fix');
  });
});
