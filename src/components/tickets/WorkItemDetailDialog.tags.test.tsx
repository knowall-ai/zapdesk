// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { WorkItem } from '@/types';

/**
 * #833: the dialog switches between work items without unmounting. A tag save
 * still running on one item must not carry its tags onto the next item's
 * queued changes.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('@/hooks/useDevOpsApi', () => ({
  useDevOpsApi: () => ({ fetchDevOps: vi.fn(), hasOrganization: false }),
}));
// One object, as the real hook keeps its callbacks stable across renders.
const actions = vi.hoisted(() => ({
  assigneeSearch: '',
  availableStates: [],
  resetAll: () => {},
  resetStates: () => {},
  cancelPendingStateChange: () => {},
  cancelPendingTypeChange: () => {},
  setIsStateDropdownOpen: () => {},
  availableTypes: [],
  filteredMembers: [],
  isAssigneeDropdownOpen: false,
  isPriorityDropdownOpen: false,
  isTypeDropdownOpen: false,
  setAssigneeSearch: () => {},
  setIsAssigneeDropdownOpen: () => {},
  setIsPriorityDropdownOpen: () => {},
  setIsTypeDropdownOpen: () => {},
}));
vi.mock('@/hooks/useWorkItemActions', () => ({ useWorkItemActions: () => actions }));
// The tests are about the sidebar's tags; the rest of the dialog is stubbed.
vi.mock('./TicketDialogShell', () => ({
  default: ({ sidebar }: { sidebar?: ReactNode }) => <div>{sidebar}</div>,
}));
vi.mock('./WorkItemDetailContent', () => ({ default: () => null }));
vi.mock('./ApprovalField', () => ({ default: () => null }));
vi.mock('./EffortHoursField', () => ({ default: () => null }));

import WorkItemDetailDialog from './WorkItemDetailDialog';

afterEach(cleanup);

function item(id: number, title: string, tags: string[]): WorkItem {
  return {
    id,
    title,
    description: '',
    state: 'Active',
    workItemType: 'Task',
    areaPath: 'Contoso Ltd',
    project: 'Contoso Ltd',
    createdAt: new Date('2026-01-05T10:00:00Z'),
    updatedAt: new Date('2026-01-05T10:00:00Z'),
    completedWork: 0,
    remainingWork: 0,
    originalEstimate: 0,
    devOpsUrl: '',
    tags,
  };
}

describe('WorkItemDetailDialog: tag saves across work items (#833)', () => {
  it("saves a removal on the next item from that item's own tags", async () => {
    const saves: Array<() => void> = [];
    const onTagsChange = vi.fn(
      (_id: number, _tags: string[]) =>
        new Promise<void>((resolve) => {
          saves.push(resolve);
        })
    );
    const a = item(101, 'Invoice totals are wrong', ['ticket', 'billing', 'urgent']);
    const b = item(202, 'Export fails for ABC Inc', ['ticket', 'urgent', 'support']);
    const { rerender } = render(
      <WorkItemDetailDialog workItem={a} isOpen onClose={vi.fn()} onTagsChange={onTagsChange} />
    );

    // A's save is still running when the dialog moves on to B.
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag billing' }));
    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(1));
    expect(onTagsChange).toHaveBeenNthCalledWith(1, 101, ['ticket', 'urgent']);

    rerender(
      <WorkItemDetailDialog workItem={b} isOpen onClose={vi.fn()} onTagsChange={onTagsChange} />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag urgent' }));

    await waitFor(() => expect(onTagsChange).toHaveBeenCalledTimes(2));
    expect(onTagsChange).toHaveBeenNthCalledWith(2, 202, ['ticket', 'support']);

    await act(async () => saves.forEach((finish) => finish()));
    expect(onTagsChange).toHaveBeenCalledTimes(2);
  });
});
