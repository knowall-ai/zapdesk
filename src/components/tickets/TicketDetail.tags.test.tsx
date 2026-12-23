// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import type { Ticket } from '@/types';

/**
 * #828: a tag typed in the Tags field of the full ticket page was only saved
 * on Enter. Typed and then left -- a click elsewhere, or navigating away -- it
 * was dropped without a word and never reached DevOps. #747 fixed the same in
 * the work item detail panel.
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
    selectedOrganization: { name: 'Contoso', id: 'org1' },
    setSelectedOrganization: () => {},
    isLoading: false,
    error: null,
    refetch: async () => {},
  }),
}));

import TicketDetail from './TicketDetail';

const ticket = {
  id: 7,
  workItemId: 7,
  title: 'Invoice totals are wrong',
  description: '',
  status: 'open',
  devOpsState: 'Active',
  workItemType: 'Task',
  requester: {
    id: 'c1',
    displayName: 'Alex Morgan',
    email: 'alex.morgan@example.com',
    timezone: 'Europe/London',
    tags: [],
  },
  tags: ['ticket', 'billing'],
  createdAt: new Date('2026-10-01T00:00:00Z'),
  updatedAt: new Date('2026-10-02T00:00:00Z'),
  devOpsUrl: 'https://dev.azure.test/item/7',
  project: 'Contoso Ltd',
  comments: [],
} as unknown as Ticket;

function renderPage(onTagsChange: (tags: string[]) => Promise<void>) {
  render(<TicketDetail ticket={ticket} comments={[]} onTagsChange={onTagsChange} />);
  fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
  return screen.getByPlaceholderText('New tag...');
}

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

describe('TicketDetail: adding a tag (#828)', () => {
  it('saves the typed tag when the field loses focus', async () => {
    const onTagsChange = vi.fn().mockResolvedValue(undefined);
    const input = renderPage(onTagsChange);

    fireEvent.change(input, { target: { value: 'urgent' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(1));
    expect(onTagsChange).toHaveBeenCalledWith(['ticket', 'billing', 'urgent']);
    await waitFor(() => expect(screen.queryByPlaceholderText('New tag...')).toBeNull());
  });

  it('still saves on Enter, once, even when a blur follows', async () => {
    let finish: () => void = () => {};
    const onTagsChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const input = renderPage(onTagsChange);

    fireEvent.change(input, { target: { value: 'urgent' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    await act(async () => finish());

    expect(onTagsChange).toHaveBeenCalledTimes(1);
    expect(onTagsChange).toHaveBeenCalledWith(['ticket', 'billing', 'urgent']);
  });

  it('discards the tag on Escape, without the key reaching the page', () => {
    const onTagsChange = vi.fn().mockResolvedValue(undefined);
    const onDocumentEscape = vi.fn();
    document.addEventListener('keydown', onDocumentEscape);
    try {
      const input = renderPage(onTagsChange);

      fireEvent.change(input, { target: { value: 'urgent' } });
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.blur(input);

      expect(onTagsChange).not.toHaveBeenCalled();
      expect(onDocumentEscape).not.toHaveBeenCalled();
      expect(screen.queryByPlaceholderText('New tag...')).toBeNull();
    } finally {
      document.removeEventListener('keydown', onDocumentEscape);
    }
  });

  it('closes an empty field on blur without saving', () => {
    const onTagsChange = vi.fn().mockResolvedValue(undefined);
    const input = renderPage(onTagsChange);

    fireEvent.blur(input);

    expect(onTagsChange).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('New tag...')).toBeNull();
  });

  it('keeps the typed text when the save fails, so it can be retried', async () => {
    const onTagsChange = vi.fn().mockRejectedValue(new Error('DevOps said no'));
    const input = renderPage(onTagsChange);

    fireEvent.change(input, { target: { value: 'urgent' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByPlaceholderText('New tag...') as HTMLInputElement).disabled).toBe(false)
    );
    expect((screen.getByPlaceholderText('New tag...') as HTMLInputElement).value).toBe('urgent');
  });
});

/**
 * A mouse press as a browser orders it: mouse-down moves focus to the button,
 * which blurs whatever had it, and the click comes on release.
 */
function pressDown(button: HTMLElement) {
  fireEvent.mouseDown(button);
  act(() => button.focus());
}
function release(button: HTMLElement) {
  fireEvent.mouseUp(button);
  fireEvent.click(button);
}

/**
 * #833: clicking a chip's remove button moves focus off a typed tag, so its
 * blur starts saving the tag first. The removal used to be dropped because a
 * save was running; now it waits and is applied to the tags that save left.
 */
describe('TicketDetail: removing a tag while a typed tag saves (#833)', () => {
  it('saves the typed tag, then the removal, on top of it', async () => {
    const saves: Array<() => void> = [];
    const onTagsChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          saves.push(resolve);
        })
    );
    const input = renderPage(onTagsChange);

    fireEvent.change(input, { target: { value: 'urgent' } });
    const remove = screen.getByRole('button', { name: 'Remove tag billing' });
    expect(document.activeElement).toBe(input);
    // Mouse-down on the chip's button moves focus off the field, so its blur
    // starts saving the typed tag before the click lands.
    pressDown(remove);
    expect((remove as HTMLButtonElement).disabled).toBe(false);
    release(remove);

    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(1));
    expect(onTagsChange).toHaveBeenNthCalledWith(1, ['ticket', 'billing', 'urgent']);

    await act(async () => saves[0]());
    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(2));
    expect(onTagsChange).toHaveBeenNthCalledWith(2, ['ticket', 'urgent']);

    await act(async () => saves[1]());
    await waitFor(() => expect(screen.queryByPlaceholderText('New tag...')).toBeNull());
  });

  it('still removes the tag when saving the typed tag fails', async () => {
    const onTagsChange = vi
      .fn()
      .mockRejectedValueOnce(new Error('DevOps said no'))
      .mockResolvedValue(undefined);
    const input = renderPage(onTagsChange);

    fireEvent.change(input, { target: { value: 'urgent' } });
    const remove = screen.getByRole('button', { name: 'Remove tag billing' });
    expect(document.activeElement).toBe(input);
    pressDown(remove);
    release(remove);

    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(2));
    expect(onTagsChange).toHaveBeenNthCalledWith(2, ['ticket']);
    expect((screen.getByPlaceholderText('New tag...') as HTMLInputElement).value).toBe('urgent');
  });

  it('saves a removal once when the remove button is clicked twice', async () => {
    let finish: () => void = () => {};
    const onTagsChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    renderPage(onTagsChange);

    const remove = screen.getByRole('button', { name: 'Remove tag billing' });
    fireEvent.click(remove);
    fireEvent.click(remove);
    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(1));
    await act(async () => finish());

    expect(onTagsChange).toHaveBeenCalledTimes(1);
    expect(onTagsChange).toHaveBeenCalledWith(['ticket']);
  });
});
