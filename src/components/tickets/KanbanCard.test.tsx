// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { DndContext } from '@dnd-kit/core';
import KanbanCard from './KanbanCard';
import type { Ticket } from '@/types';

/**
 * A GitHub card on a board with no pop-up is a link to GitHub, and its own
 * label hides what is inside it, so an unknown start must be described to it.
 */
afterEach(cleanup);

const gitHubTicket = (overrides: Partial<Ticket> = {}): Ticket =>
  ({
    id: -9001,
    title: 'Export fails on large files',
    devOpsState: 'Open',
    priority: 'Normal',
    tags: [],
    source: 'github',
    sourceRef: 'acme/portal#12',
    sourceUrl: 'https://github.com/acme/portal/issues/12',
    devOpsUrl: 'https://github.com/acme/portal/issues/12',
    ...overrides,
  }) as unknown as Ticket;

const describedBy = (element: HTMLElement) =>
  (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');

describe('KanbanCard', () => {
  it('describes an unknown start on the link to GitHub, keeping its name', () => {
    render(
      <DndContext>
        <KanbanCard item={gitHubTicket({ startUnknown: true })} readOnly />
      </DndContext>
    );

    const link = screen.getByRole('link', { name: 'Open acme/portal#12 on GitHub' });
    expect(describedBy(link)).toContain('may not have been started');
  });

  it('describes nothing when the start is known', () => {
    render(
      <DndContext>
        <KanbanCard item={gitHubTicket()} readOnly />
      </DndContext>
    );

    const link = screen.getByRole('link', { name: 'Open acme/portal#12 on GitHub' });
    expect(link.hasAttribute('aria-describedby')).toBe(false);
  });

  it('still opens the pop-up through a button when the board has one', () => {
    render(
      <DndContext>
        <KanbanCard item={gitHubTicket({ startUnknown: true })} readOnly onItemClick={vi.fn()} />
      </DndContext>
    );

    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('button').textContent).toContain('may not have been started');
  });
});
