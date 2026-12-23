import { describe, it, expect, vi, afterEach } from 'vitest';
import { builtInPriorityForLabel } from './priority-level';
import { AzureDevOpsService, workItemToTicket } from './devops';

/**
 * A ticket created as Medium was shown as High (#242).
 *
 * The project's Task type has its own `Custom.PriorityLevel` field (Critical,
 * High, Medium, Low) as well as the built-in `Microsoft.VSTS.Common.Priority`.
 * The new-ticket dialog offers the label field, so Medium was written there,
 * and DevOps showed it -- but ZapDesk reads the built-in field, which nothing
 * set, so DevOps' default of 2 came back as High.
 */
describe('builtInPriorityForLabel', () => {
  it.each([
    ['Critical', 1],
    ['Urgent', 1],
    ['High', 2],
    ['Medium', 3],
    ['Normal', 3],
    ['Low', 4],
    [' medium ', 3],
    ['2', 2],
    ['1 - Critical', 1],
    [4, 4],
  ])('maps %p to %p', (label, expected) => {
    expect(builtInPriorityForLabel(label)).toBe(expected);
  });

  // An unknown label leaves the built-in field alone rather than guessing.
  it.each(['P0', 'Someday', '', '7', 0, 5, null, undefined])('gives nothing for %p', (label) => {
    expect(builtInPriorityForLabel(label)).toBeUndefined();
  });
});

describe('createTicketWithAssignee keeps the built-in Priority in step (#242)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Create a ticket and return the JSON patch document sent to DevOps. */
  async function patchSentFor(options: Record<string, unknown>) {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 1, fields: {} }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await new AzureDevOpsService('token', 'contoso').createTicketWithAssignee(
      'ABC Inc',
      'Printer is jamming',
      '',
      { workItemType: 'Task', hasPriority: true, ...options }
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    const doc = JSON.parse(init.body) as Array<{ path: string; value: unknown }>;
    return Object.fromEntries(doc.map((op) => [op.path, op.value]));
  }

  it('sends the chosen label and its matching number', async () => {
    const sent = await patchSentFor({
      priority: 'Medium',
      priorityFieldRef: 'Custom.PriorityLevel',
      mirrorBuiltInPriority: true,
    });
    expect(sent['/fields/Custom.PriorityLevel']).toBe('Medium');
    expect(sent['/fields/Microsoft.VSTS.Common.Priority']).toBe(3);
  });

  // The ticket ZapDesk builds from that work item shows what was picked.
  it('reads back as Normal, not High', () => {
    const ticket = workItemToTicket({
      id: 1,
      fields: {
        'System.Title': 'Printer is jamming',
        'System.State': 'New',
        'System.CreatedBy': {
          id: 'u1',
          displayName: 'Alex Morgan',
          uniqueName: 'alex@example.com',
        },
        'System.CreatedDate': '2026-02-24T00:00:00Z',
        'System.ChangedDate': '2026-02-24T00:00:00Z',
        'Custom.PriorityLevel': 'Medium',
        'Microsoft.VSTS.Common.Priority': builtInPriorityForLabel('Medium'),
      },
    } as unknown as Parameters<typeof workItemToTicket>[0]);
    expect(ticket.priority).toBe('Normal');
  });

  // A type without the built-in field would refuse the whole create.
  it('leaves the built-in field out when the type does not have it', async () => {
    const sent = await patchSentFor({
      priority: 'Medium',
      priorityFieldRef: 'Custom.PriorityLevel',
      mirrorBuiltInPriority: false,
    });
    expect(sent['/fields/Custom.PriorityLevel']).toBe('Medium');
    expect(sent).not.toHaveProperty('/fields/Microsoft.VSTS.Common.Priority');
  });

  it('writes the built-in field once, as chosen, when it is the one offered', async () => {
    const sent = await patchSentFor({
      priority: '4',
      priorityFieldRef: 'Microsoft.VSTS.Common.Priority',
      mirrorBuiltInPriority: true,
    });
    expect(sent['/fields/Microsoft.VSTS.Common.Priority']).toBe('4');
  });

  it('does not guess a number for a label it does not know', async () => {
    const sent = await patchSentFor({
      priority: 'Someday',
      priorityFieldRef: 'Custom.PriorityLevel',
      mirrorBuiltInPriority: true,
    });
    expect(sent).not.toHaveProperty('/fields/Microsoft.VSTS.Common.Priority');
  });

  it('sets no priority at all when none was chosen', async () => {
    const sent = await patchSentFor({
      priority: '',
      priorityFieldRef: 'Custom.PriorityLevel',
      mirrorBuiltInPriority: true,
    });
    expect(sent).not.toHaveProperty('/fields/Custom.PriorityLevel');
    expect(sent).not.toHaveProperty('/fields/Microsoft.VSTS.Common.Priority');
  });
});
