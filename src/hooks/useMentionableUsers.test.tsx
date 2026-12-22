// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup, waitFor } from '@testing-library/react';

/**
 * The organisation's people, behind @mentions and behind the Kanban board's
 * `?person=` links (#751). One request per organisation serves both hooks.
 *
 * The cache lives at module scope for the page's lifetime, so each test uses
 * an organisation of its own.
 */

let selectedOrganization: { accountName: string } | null = null;

vi.mock('@/components/providers/OrganizationProvider', () => ({
  useOrganization: () => ({ selectedOrganization }),
}));

const { useMentionableUsers, useOrganizationPeople } = await import('./useMentionableUsers');

const rosters: Record<string, { displayName: string; email: string }[]> = {
  OrgShared: [{ displayName: 'Sam Taylor', email: 'sam.taylor@example.com' }],
  OrgA: [{ displayName: 'Alex Morgan', email: 'alex.morgan@example.com' }],
  OrgLazy: [{ displayName: 'Sam Taylor', email: 'sam.taylor@example.com' }],
};

/** Organisations whose roster request never answers, to catch a stale list. */
const pending = new Set(['OrgB']);

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    const org = (init?.headers as Record<string, string>)['x-devops-org'];
    if (pending.has(org)) return new Promise<Response>(() => {});
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ users: rosters[org] ?? [] }),
    } as Response);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(cleanup);

describe('useOrganizationPeople (#751)', () => {
  it('gives names with emails, from the same single request as the mention names', async () => {
    selectedOrganization = { accountName: 'OrgShared' };
    const { result } = renderHook(() => ({
      people: useOrganizationPeople(),
      names: useMentionableUsers(),
    }));

    await waitFor(() => expect(result.current.people).toHaveLength(1));
    expect(result.current.people).toEqual([
      { name: 'Sam Taylor', emails: ['sam.taylor@example.com'] },
    ]);
    expect(result.current.names).toEqual(['Sam Taylor']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never gives the previous organisation's people after a switch", async () => {
    selectedOrganization = { accountName: 'OrgA' };
    const { result, rerender } = renderHook(() => ({
      people: useOrganizationPeople(),
      names: useMentionableUsers(),
    }));
    await waitFor(() => expect(result.current.names).toEqual(['Alex Morgan']));

    selectedOrganization = { accountName: 'OrgB' };
    rerender();

    expect(result.current.names).toEqual([]);
    expect(result.current.people).toEqual([]);
  });

  it('does not fetch until it is enabled', async () => {
    selectedOrganization = { accountName: 'OrgLazy' };
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useOrganizationPeople(enabled),
      { initialProps: { enabled: false } }
    );

    expect(result.current).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
