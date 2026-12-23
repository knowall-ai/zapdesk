import { describe, it, expect, vi, afterEach } from 'vitest';
import { AzureDevOpsService } from './devops';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const devOpsItem = (id: number, title: string, completedWork?: number) => ({
  id,
  fields: {
    'System.Title': title,
    'System.State': 'Active',
    'System.WorkItemType': 'Task',
    'System.TeamProject': "Contoso's Portal",
    'System.CreatedDate': '2026-12-01T10:00:00Z',
    'System.ChangedDate': '2026-12-02T10:00:00Z',
    'System.AssignedTo': {
      id: 'u1',
      displayName: 'Alex Morgan',
      uniqueName: 'alex.morgan@example.com',
    },
    ...(completedWork !== undefined
      ? { 'Microsoft.VSTS.Scheduling.CompletedWork': completedWork }
      : {}),
  },
});

describe('AzureDevOpsService.getProjectWorkItemsAssignedTo (#282)', () => {
  it("queries one person's non-epic work in one project and keeps the query's order", async () => {
    const calls: { url: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: init?.body as string | undefined });
        if (url.includes('/_apis/wit/wiql')) return answer({ workItems: [{ id: 7 }, { id: 3 }] });
        // The batch endpoint answers in its own order
        return answer({ value: [devOpsItem(3, 'Write tests', 2.5), devOpsItem(7, 'Fix login')] });
      })
    );

    const service = new AzureDevOpsService('token', 'contoso');
    const { workItems: items, truncated } = await service.getProjectWorkItemsAssignedTo(
      "Contoso's Portal",
      "o'neil@example.com"
    );
    expect(truncated).toBe(false);

    expect(items.map((i) => i.id)).toEqual([7, 3]);
    expect(items[1]).toMatchObject({ title: 'Write tests', completedWork: 2.5 });
    expect(items[0].completedWork).toBe(0);
    expect(items[0].assignee?.displayName).toBe('Alex Morgan');

    const query = JSON.parse(calls[0].body!).query as string;
    // Quotes are escaped, so a name cannot break out of the WIQL literal
    expect(query).toContain("[System.TeamProject] = 'Contoso''s Portal'");
    expect(query).toContain("[System.AssignedTo] = 'o''neil@example.com'");
    expect(query).toContain("NOT IN ('Epic', 'Feature')");
    expect(calls[0].url).toContain('$top=2001');
    expect(calls[1].url).toContain('ids=7,3');
  });

  it('returns nothing without a second call when the person has no work', async () => {
    const fetchMock = vi.fn(async () => answer({ workItems: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const service = new AzureDevOpsService('token', 'contoso');
    await expect(
      service.getProjectWorkItemsAssignedTo('Contoso', 'sam.taylor@example.com')
    ).resolves.toEqual({ workItems: [], truncated: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips an item deleted or unreadable since the query instead of failing the list', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.includes('/_apis/wit/wiql')) return answer({ workItems: [{ id: 7 }, { id: 9 }] });
        // errorPolicy=omit answers null for the item it could not read
        return answer({ value: [devOpsItem(7, 'Fix login'), null] });
      })
    );

    const service = new AzureDevOpsService('token', 'contoso');
    const { workItems: items } = await service.getProjectWorkItemsAssignedTo(
      'Contoso',
      'sam.taylor@example.com'
    );

    expect(items.map((i) => i.id)).toEqual([7]);
    expect(calls[1]).toContain('errorPolicy=omit');
  });

  it('reads details in batches of 200 so totals cover every item, in query order', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => 1000 - i);
    const batchCalls: number[][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/_apis/wit/wiql'))
          return answer({ workItems: ids.map((id) => ({ id })) });
        const batch = new URL(url).searchParams.get('ids')!.split(',').map(Number);
        batchCalls.push(batch);
        // Each batch answers in reverse, to check the query's order is restored
        return answer({ value: [...batch].reverse().map((id) => devOpsItem(id, `Task ${id}`, 1)) });
      })
    );

    const service = new AzureDevOpsService('token', 'contoso');
    const { workItems, truncated } = await service.getProjectWorkItemsAssignedTo(
      'Contoso',
      'sam.taylor@example.com'
    );

    expect(batchCalls.map((b) => b.length)).toEqual([200, 200, 50]);
    expect(workItems.map((i) => i.id)).toEqual(ids);
    expect(truncated).toBe(false);
  });

  it('flags the list as truncated when more items match than the limit', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.includes('/_apis/wit/wiql')) {
          return answer({ workItems: [{ id: 1 }, { id: 2 }, { id: 3 }] });
        }
        return answer({ value: [devOpsItem(1, 'One'), devOpsItem(2, 'Two')] });
      })
    );

    const service = new AzureDevOpsService('token', 'contoso');
    const result = await service.getProjectWorkItemsAssignedTo(
      'Contoso',
      'sam.taylor@example.com',
      2
    );

    expect(calls[0]).toContain('$top=3');
    expect(calls[1]).toContain('ids=1,2&');
    expect(result.truncated).toBe(true);
    expect(result.workItems.map((i) => i.id)).toEqual([1, 2]);
  });

  it('throws when the query fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer({ message: 'nope' }, 500))
    );
    const service = new AzureDevOpsService('token', 'contoso');
    await expect(
      service.getProjectWorkItemsAssignedTo('Contoso', 'sam.taylor@example.com')
    ).rejects.toThrow('Failed to query work items');
  });
});

describe('AzureDevOpsService.getTeamMembers strict option (#282)', () => {
  const teams = () => answer({ value: [{ id: 't1' }, { id: 't2' }] });
  const team1 = () =>
    answer({
      value: [
        {
          identity: {
            id: 'u1',
            displayName: 'Alex Morgan',
            uniqueName: 'alex.morgan@example.com',
          },
        },
      ],
    });
  // Team t1 answers; team t2 fails with the given status
  const stubTeams = (failStatus: number) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/teams?')) return teams();
        if (url.includes('/teams/t1/')) return team1();
        return answer({ message: 'failed' }, failStatus);
      })
    );

  it('keeps the lenient default: a failed members request leaves that team out', async () => {
    stubTeams(429);
    const service = new AzureDevOpsService('token', 'contoso');
    const members = await service.getTeamMembers('Contoso');
    expect(members.map((m) => m.id)).toEqual(['u1']);
  });

  it('returns no one by default when the teams request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer({ message: 'denied' }, 403))
    );
    const service = new AzureDevOpsService('token', 'contoso');
    await expect(service.getTeamMembers('Contoso')).resolves.toEqual([]);
  });

  it('throws when strict and the teams request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer({ message: 'denied' }, 403))
    );
    const service = new AzureDevOpsService('token', 'contoso');
    await expect(service.getTeamMembers('Contoso', { strict: true })).rejects.toThrow(
      'Failed to fetch teams: 403'
    );
  });

  it("throws when strict and one team's members request fails", async () => {
    stubTeams(503);
    const service = new AzureDevOpsService('token', 'contoso');
    await expect(service.getTeamMembers('Contoso', { strict: true })).rejects.toThrow(
      'Failed to fetch members of team t2: 503'
    );
  });
});
