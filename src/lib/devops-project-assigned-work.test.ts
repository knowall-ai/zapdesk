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
    const items = await service.getProjectWorkItemsAssignedTo(
      "Contoso's Portal",
      "o'neil@example.com"
    );

    expect(items.map((i) => i.id)).toEqual([7, 3]);
    expect(items[1]).toMatchObject({ title: 'Write tests', completedWork: 2.5 });
    expect(items[0].completedWork).toBe(0);
    expect(items[0].assignee?.displayName).toBe('Alex Morgan');

    const query = JSON.parse(calls[0].body!).query as string;
    // Quotes are escaped, so a name cannot break out of the WIQL literal
    expect(query).toContain("[System.TeamProject] = 'Contoso''s Portal'");
    expect(query).toContain("[System.AssignedTo] = 'o''neil@example.com'");
    expect(query).toContain("NOT IN ('Epic', 'Feature')");
    expect(calls[0].url).toContain('$top=200');
    expect(calls[1].url).toContain('ids=7,3');
  });

  it('returns nothing without a second call when the person has no work', async () => {
    const fetchMock = vi.fn(async () => answer({ workItems: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const service = new AzureDevOpsService('token', 'contoso');
    await expect(
      service.getProjectWorkItemsAssignedTo('Contoso', 'sam.taylor@example.com')
    ).resolves.toEqual([]);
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
    const items = await service.getProjectWorkItemsAssignedTo('Contoso', 'sam.taylor@example.com');

    expect(items.map((i) => i.id)).toEqual([7]);
    expect(calls[1]).toContain('errorPolicy=omit');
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
