// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ErrorBoundary from './ErrorBoundary';
import Avatar from './Avatar';
import StandupKanbanCard from '@/components/standup/StandupKanbanCard';
import type { StandupWorkItem, User } from '@/types';

/**
 * #792: /kanban?groupBy=person showed Next.js's client-side exception page
 * instead of the board. An avatar without a name threw while rendering, and
 * with no error boundary anywhere one bad card took the whole page with it.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Boom({ fail }: { fail: boolean }) {
  if (fail) throw new Error('bad card');
  return <p>Board</p>;
}

describe('ErrorBoundary', () => {
  it('shows its fallback instead of letting the error take the page', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <div>
        <p>Toolbar</p>
        <ErrorBoundary fallback={<p>Group could not be shown</p>} label="test">
          <Boom fail />
        </ErrorBoundary>
      </div>
    );

    expect(screen.getByText('Toolbar')).toBeTruthy();
    expect(screen.getByText('Group could not be shown')).toBeTruthy();
  });

  it('tries the children again when the reset key changes', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(
      <ErrorBoundary fallback={<p>Fallback</p>} resetKey={1}>
        <Boom fail />
      </ErrorBoundary>
    );
    expect(screen.getByText('Fallback')).toBeTruthy();

    rerender(
      <ErrorBoundary fallback={<p>Fallback</p>} resetKey={2}>
        <Boom fail={false} />
      </ErrorBoundary>
    );
    expect(screen.getByText('Board')).toBeTruthy();
  });
});

describe('Avatar without a name (#792)', () => {
  it('renders initials in place of a missing name', () => {
    const { container } = render(<Avatar name={undefined} />);
    expect(container.textContent).toBe('?');
  });

  it('falls back to initials when the picture fails, without a name to draw from', () => {
    const { container } = render(<Avatar name={undefined} image="https://example.com/a.png" />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.textContent).toBe('?');
  });

  it('a card whose assignee has no display name still renders', () => {
    const item: StandupWorkItem = {
      id: 7,
      title: 'Card with an odd assignee',
      state: 'Active',
      stateCategory: 'InProgress',
      workItemType: 'Task',
      assignee: { id: 'x', email: 'alex@example.com' } as unknown as User,
      updatedAt: '2026-10-16T09:00:00Z',
      createdAt: '2026-10-16T09:00:00Z',
      project: 'Contoso',
      devOpsUrl: '',
      tags: [],
      source: 'github',
    };
    render(<StandupKanbanCard item={item} />);
    expect(screen.getByText('Card with an odd assignee')).toBeTruthy();
  });
});
