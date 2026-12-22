import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * The create route passes the chosen priority, its field and whether the type
 * also has the built-in Priority through to the service (#242), so a label
 * such as Medium is written where DevOps shows it and where ZapDesk reads it.
 */

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const createTicketWithAssignee = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      organizationName = 'Contoso';
      createTicketWithAssignee = createTicketWithAssignee;
      getProjectProcessTemplate = vi.fn().mockResolvedValue('Agile');
    },
  };
});

vi.mock('@/lib/devops-auth', () => ({
  validateOrganizationAccess: async () => true,
}));

const post = async (body: unknown) => {
  const { POST } = await import('@/app/api/devops/tickets/route');
  return POST(
    new NextRequest('https://zapdesk.test/api/devops/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-devops-org': 'Contoso' },
      body: JSON.stringify(body),
    })
  );
};

const optionsSent = () =>
  createTicketWithAssignee.mock.calls[0]?.[3] as {
    priority?: unknown;
    priorityFieldRef?: string;
    hasPriority?: boolean;
    mirrorBuiltInPriority?: boolean;
  };

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({
    accessToken: 'token',
    user: { name: 'Alex Morgan', email: 'alex@example.com' },
  });
  createTicketWithAssignee.mockResolvedValue({
    id: 7,
    fields: {
      'System.Title': 'Medium priority ticket',
      'System.State': 'New',
      'System.WorkItemType': 'Task',
      'System.TeamProject': 'ABC Inc',
      'System.Tags': 'ticket',
      'System.CreatedDate': '2026-02-24T00:00:00Z',
      'System.ChangedDate': '2026-02-24T00:00:00Z',
    },
  });
});

describe('the priority a created ticket is given', () => {
  it('sends the selected label, its field, and asks for the built-in to match', async () => {
    await post({
      project: 'ABC Inc',
      title: 'Medium priority ticket',
      workItemType: 'Task',
      priority: 'Medium',
      priorityFieldRef: 'Custom.PriorityLevel',
      builtInPriority: true,
    });
    expect(optionsSent()).toMatchObject({
      priority: 'Medium',
      priorityFieldRef: 'Custom.PriorityLevel',
      hasPriority: true,
      mirrorBuiltInPriority: true,
    });
  });

  it.each([false, 'true', undefined])(
    'does not mirror when builtInPriority is %p',
    async (builtInPriority) => {
      await post({
        project: 'ABC Inc',
        title: 'Medium priority ticket',
        workItemType: 'Task',
        priority: 'Medium',
        priorityFieldRef: 'Custom.PriorityLevel',
        builtInPriority,
      });
      expect(optionsSent().mirrorBuiltInPriority).toBe(false);
    }
  );
});
