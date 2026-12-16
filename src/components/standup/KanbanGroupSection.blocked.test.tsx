// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import type { DragEndEvent } from '@dnd-kit/core';
import type { StandupColumn, StandupWorkItem } from '@/types';

/**
 * #780: on the Kanban page, when a drag cannot move an item, its edit form
 * opens, so the user can deal with what stopped the move without leaving the
 * board. A move that goes through, or one the user cancelled by closing the
 * required-fields dialog, opens nothing.
 */

const toastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (m: string) => toastError(m) } }));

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

/** The board's drop handler, captured from the drag context. */
let onDragEnd: ((event: DragEndEvent) => void | Promise<void>) | undefined;
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: { children: React.ReactNode; onDragEnd?: typeof onDragEnd }) => {
      onDragEnd = props.onDragEnd;
      return <actual.DndContext>{props.children}</actual.DndContext>;
    },
  };
});

import KanbanGroupSection from './KanbanGroupSection';

const bug: StandupWorkItem = {
  id: 7,
  title: 'Printer offline',
  state: 'New',
  stateCategory: 'Proposed',
  workItemType: 'Bug',
  updatedAt: '2026-12-01T00:00:00Z',
  createdAt: '2026-12-01T00:00:00Z',
  project: 'Contoso',
  devOpsUrl: 'https://dev.azure.com/example/Contoso/_workitems/edit/7',
  tags: [],
};

const columns: StandupColumn[] = [
  { name: 'New', category: 'Proposed', items: [bug] },
  { name: 'Active', category: 'InProgress', items: [] },
  { name: 'Closed', category: 'Completed', items: [] },
];

afterEach(() => {
  cleanup();
  toastError.mockReset();
  onDragEnd = undefined;
});

const drop = (id: number, column: string) =>
  act(async () => {
    await onDragEnd?.({ active: { id }, over: { id: column } } as unknown as DragEndEvent);
  });

function renderWith(onStateChange: () => Promise<void>, allowedClosed = true) {
  const onItemClick = vi.fn();
  render(
    <KanbanGroupSection
      groupName="Contoso"
      columns={columns}
      focusedColumn="New"
      allowedStatesByProjectType={{
        Contoso: { Bug: allowedClosed ? ['New', 'Active', 'Closed'] : ['New', 'Active'] },
      }}
      onStateChange={onStateChange}
      onItemClick={onItemClick}
    />
  );
  expect(onDragEnd).toBeDefined();
  return onItemClick;
}

describe('a blocked drag opens the item (#780)', () => {
  it('opens the item whose move DevOps refused', async () => {
    const onItemClick = renderWith(async () => {
      throw new Error('TF401320: Rule Error for field Severity.');
    });

    await drop(7, 'Closed');

    expect(toastError).toHaveBeenCalled();
    expect(onItemClick).toHaveBeenCalledTimes(1);
    expect(onItemClick).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
  });

  it('opens the item dropped on a column its type has no state for', async () => {
    const onStateChange = vi.fn(async () => {});
    const onItemClick = renderWith(onStateChange, false);

    await drop(7, 'Closed');

    expect(onStateChange).not.toHaveBeenCalled();
    expect(onItemClick).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
  });

  it('moves the item without opening it when the move goes through', async () => {
    const onStateChange = vi.fn(async () => {});
    const onItemClick = renderWith(onStateChange);

    await drop(7, 'Closed');

    expect(onStateChange).toHaveBeenCalledWith(7, 'Closed', 'Contoso');
    expect(onItemClick).not.toHaveBeenCalled();
  });

  it('does not open the item when the user closed the required-fields dialog', async () => {
    const { StateChangeCancelled } = await import('@/lib/state-change-cancelled');
    const onItemClick = renderWith(async () => {
      throw new StateChangeCancelled();
    });

    await drop(7, 'Closed');

    expect(toastError).not.toHaveBeenCalled();
    expect(onItemClick).not.toHaveBeenCalled();
  });
});
