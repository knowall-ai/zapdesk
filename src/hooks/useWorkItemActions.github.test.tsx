// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

/**
 * A GitHub issue has no DevOps rules. Choosing a status for one asked the
 * DevOps state-requirements route anyway, with the issue's negative id, and
 * got a 400 for it.
 */

const get = vi.fn();
vi.mock('@/hooks/useDevOpsApi', () => ({
  useDevOpsApi: () => ({ get, selectedOrganization: { accountName: 'KnowAllTest' } }),
}));

import { useWorkItemActions } from './useWorkItemActions';

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue(new Response(JSON.stringify({ fields: [] })));
});

describe('useWorkItemActions: status of a GitHub issue', () => {
  it('changes the status without asking DevOps for its rules', async () => {
    const onStateChange = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useWorkItemActions({
        workItemId: -6786,
        project: 'Contoso Ltd',
        workItemType: 'Issue',
        states: [{ name: 'Closed', color: '808080', category: 'Completed' }],
        onStateChange,
      })
    );
    await act(() => result.current.handleStateSelect('Closed'));
    expect(onStateChange).toHaveBeenCalledWith('Closed');
    expect(get).not.toHaveBeenCalledWith(expect.stringContaining('/state-requirements'));
  });

  it('still asks for a DevOps work item', async () => {
    const onStateChange = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useWorkItemActions({
        workItemId: 42,
        project: 'Contoso Ltd',
        workItemType: 'Bug',
        onStateChange,
      })
    );
    await act(() => result.current.handleStateSelect('Closed'));
    expect(get).toHaveBeenCalledWith(expect.stringContaining('/42/state-requirements'));
    expect(onStateChange).toHaveBeenCalledWith('Closed');
  });
});
