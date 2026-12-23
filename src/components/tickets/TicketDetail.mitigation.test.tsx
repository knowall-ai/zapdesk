// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { Ticket } from '@/types';

/**
 * #791: a Risk's Mitigation was shown and edited as plain text, so a picture
 * added in Azure DevOps showed as raw markup and one pasted in ZapDesk was
 * lost. It is now rendered as sanitised HTML and edited with the Resolution's
 * rich editor (#789).
 */
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/tickets/7',
}));

vi.mock('@/hooks/useMentionableUsers', () => ({
  useMentionableUsers: () => ({ users: [], loading: false }),
}));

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

const risk = (overrides: Partial<Ticket> = {}): Ticket =>
  ({
    id: 7,
    workItemId: 7,
    title: 'Supplier may miss the deadline',
    description: '',
    status: 'open',
    devOpsState: 'Active',
    workItemType: 'Risk',
    requester: {
      id: 'c1',
      displayName: 'Alex Morgan',
      email: 'alex@example.test',
      timezone: 'Europe/London',
      tags: [],
    },
    tags: ['ticket'],
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-02T00:00:00Z'),
    devOpsUrl: 'https://dev.azure.test/item/7',
    project: 'Contoso',
    comments: [],
    ...overrides,
  }) as unknown as Ticket;

const MITIGATION =
  '<p>Second supplier on standby</p><img alt="Plan" src="https://dev.azure.com/KnowAllTest/_apis/wit/attachments/abc?fileName=plan.png"><script>alert(1)</script>';

function paste(target: HTMLElement, files: File[]) {
  fireEvent.paste(target, {
    clipboardData: { files, items: [], getData: () => '' },
  });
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

describe('TicketDetail: rich Mitigation', () => {
  it('shows the mitigation as sanitised HTML, picture included', () => {
    const { container } = render(
      <TicketDetail ticket={risk({ mitigation: MITIGATION })} comments={[]} />
    );
    expect(screen.getByText('Second supplier on standby')).toBeTruthy();
    expect(screen.getByAltText('Plan')).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('<p>');
  });

  it('edits the HTML itself, keeping the existing picture', () => {
    render(
      <TicketDetail
        ticket={risk({ mitigation: MITIGATION })}
        comments={[]}
        onMitigationChange={vi.fn().mockResolvedValue(undefined)}
      />
    );
    // The Mitigation card is the last one with an Edit button.
    const edits = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(edits[edits.length - 1]);
    const editor = screen.getByRole('textbox', { name: 'Mitigation' });
    expect(editor.textContent).toContain('Second supplier on standby');
    expect(editor.querySelector('img')).not.toBeNull();
  });

  it('saves a pasted picture as an inline image', async () => {
    const onMitigationChange = vi.fn().mockResolvedValue(undefined);
    render(<TicketDetail ticket={risk()} comments={[]} onMitigationChange={onMitigationChange} />);
    fireEvent.click(screen.getByRole('button', { name: /No mitigation/ }));
    const editor = screen.getByRole('textbox', { name: 'Mitigation' });

    paste(editor, [new File(['png'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(editor.querySelector('img')).not.toBeNull());
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);

    await waitFor(() => expect(onMitigationChange).toHaveBeenCalled());
    expect(onMitigationChange.mock.calls[0][0]).toMatch(/<img[^>]+src="data:image\/png;base64,/);
  });
});
