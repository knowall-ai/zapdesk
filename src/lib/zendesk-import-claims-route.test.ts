import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// On a ticket tagged `zendesk-import` the description's import header names
// the requester ZapDesk shows (#712). Only the Zendesk import may write the tag
// or the header, so ZapDesk's own create, edit and state routes refuse them,
// while a ticket that already carries them stays editable (#712 review).
// DevOps is mocked at the service boundary.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: async () => true }));

vi.mock('@/lib/email', async () => {
  const actual = await vi.importActual<typeof import('./email')>('./email');
  return {
    ...actual,
    sendAssignmentNotification: async () => {},
    sendNewTicketNotification: async () => {},
    sendTicketUpdateNotification: async () => {},
    sendStatusChangeNotification: async () => {},
  };
});

const getWorkItem = vi.fn();
const updateTicketFields = vi.fn();
const updateTicketState = vi.fn();
const createTicketWithAssignee = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      organizationName = 'Contoso';
      getWorkItem = getWorkItem;
      updateTicketFields = updateTicketFields;
      updateTicketState = updateTicketState;
      createTicketWithAssignee = createTicketWithAssignee;
      getOriginalTitle = async () => null;
      getProjectProcessTemplate = async () => 'Agile';
    },
  };
});

const HEADER =
  '<p>Imported from Zendesk #101 &middot; requester Alex Morgan (alex@example.com) &middot; created 2025-11-17 10:46 UTC</p>';
const OTHER_HEADER =
  '<p>Imported from Zendesk #101 &middot; requester Sam Taylor (sam@example.com) &middot; created 2025-11-17 10:46 UTC</p>';
const UNKNOWN_HEADER =
  '<p>Imported from Zendesk #101 &middot; requester unknown &middot; created 2025-11-17 10:46 UTC</p>';
const COMMENT_HEADER =
  '<p>From Zendesk &middot; Sam Taylor &middot; 2025-11-17 10:46 UTC &middot; internal note</p>';
const IMPORTED_TAGS = 'ticket; zendesk-import; zendesk-101';

const workItem = (fields: Record<string, unknown> = {}) => ({
  id: 7,
  fields: {
    'System.Title': 'Printer offline',
    'System.State': 'Active',
    'System.WorkItemType': 'Task',
    'System.TeamProject': 'Internal',
    'System.Tags': 'ticket',
    'System.Description': '<p>The printer is offline.</p>',
    'System.CreatedBy': { id: 'u1', displayName: 'Dana', uniqueName: 'dana@example.test' },
    'System.CreatedDate': '2026-10-01T00:00:00Z',
    'System.ChangedDate': '2026-10-02T00:00:00Z',
    ...fields,
  },
});

const imported = () => workItem({ 'System.Tags': IMPORTED_TAGS, 'System.Description': HEADER });

const call = async (
  path: string,
  method: 'POST' | 'PATCH',
  body: unknown
): Promise<{ status: number; body: { error?: string } }> => {
  const request = new NextRequest(`https://zapdesk.test${path}`, {
    method,
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-devops-org': 'Contoso' },
  });
  const params = { params: Promise.resolve({ id: '7' }) };
  let response: Response;
  if (path === '/api/devops/tickets') {
    const { POST } = await import('@/app/api/devops/tickets/route');
    response = await POST(request);
  } else if (path.endsWith('/state')) {
    const { PATCH } = await import('@/app/api/devops/tickets/[id]/state/route');
    response = await PATCH(request, params);
  } else {
    const { PATCH } = await import('@/app/api/devops/tickets/[id]/route');
    response = await PATCH(request, params);
  }
  return { status: response.status, body: await response.json() };
};

const create = (body: unknown) => call('/api/devops/tickets', 'POST', body);
const edit = (body: unknown) =>
  call('/api/devops/tickets/7', 'PATCH', { project: 'Internal', ...(body as object) });
const move = (body: unknown) => call('/api/devops/tickets/7/state', 'PATCH', body);

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({
    accessToken: 'token',
    user: { name: 'Dana', email: 'dana@example.test' },
  });
  getWorkItem.mockResolvedValue(workItem());
  updateTicketFields.mockImplementation(async () => workItem());
  updateTicketState.mockImplementation(async () => workItem({ 'System.State': 'Resolved' }));
  createTicketWithAssignee.mockResolvedValue(workItem());
});

describe('POST /api/devops/tickets', () => {
  it('refuses the zendesk-import tag, in any case', async () => {
    const res = await create({ project: 'Internal', title: 'Printer', tags: ['Zendesk-Import'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/zendesk-import tag/);
    expect(createTicketWithAssignee).not.toHaveBeenCalled();
  });

  it('refuses a description that opens with the import header', async () => {
    const res = await create({ project: 'Internal', title: 'Printer', description: HEADER });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Zendesk import header/);
    expect(createTicketWithAssignee).not.toHaveBeenCalled();
  });

  it('still creates an ordinary ticket, and one that quotes the header later on', async () => {
    const res = await create({
      project: 'Internal',
      title: 'Printer',
      tags: ['printer'],
      description: `<p>The customer forwarded this:</p>${HEADER}`,
    });
    expect(res.status).toBe(200);
    expect(createTicketWithAssignee).toHaveBeenCalledTimes(1);
  });
});

describe('PATCH /api/devops/tickets/[id]', () => {
  it('refuses adding the zendesk-import tag to a ticket without it', async () => {
    const res = await edit({ tags: ['ticket', 'zendesk-import'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/zendesk-import tag/);
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('keeps an imported ticket editable when its tag list is sent back', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await edit({ tags: ['ticket', 'zendesk-import', 'zendesk-101', 'printer'] });
    expect(res.status).toBe(200);
    expect(updateTicketFields).toHaveBeenCalledTimes(1);
  });

  it('refuses a description that opens with the header on an ordinary ticket', async () => {
    const res = await edit({ description: HEADER });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Zendesk import header/);
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('refuses rewriting an imported ticket header to name somebody else', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await edit({ description: OTHER_HEADER });
    expect(res.status).toBe(400);
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('lets an imported ticket description be edited under the same header', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await edit({ description: `${HEADER}<p>Printer now replaced.</p>` });
    expect(res.status).toBe(200);
    expect(updateTicketFields).toHaveBeenCalledTimes(1);
  });

  it('lets an imported ticket take a description without the header, or other fields', async () => {
    getWorkItem.mockResolvedValue(imported());
    expect((await edit({ description: '<p>Rewritten.</p>' })).status).toBe(200);
    expect((await edit({ title: 'Printer replaced' })).status).toBe(200);
    expect(updateTicketFields).toHaveBeenCalledTimes(2);
  });

  it('refuses the header sent as a required description field', async () => {
    const res = await edit({ additionalFields: { 'System.Description': HEADER } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Zendesk import header/);
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('lets an imported ticket with no recorded requester keep its header', async () => {
    getWorkItem.mockResolvedValue(
      workItem({ 'System.Tags': IMPORTED_TAGS, 'System.Description': UNKNOWN_HEADER })
    );
    const res = await edit({ description: `${UNKNOWN_HEADER}<p>Printer now replaced.</p>` });
    expect(res.status).toBe(200);
    expect(updateTicketFields).toHaveBeenCalledTimes(1);
  });

  it('refuses naming a requester where the import recorded none, or adding that header', async () => {
    getWorkItem.mockResolvedValue(
      workItem({ 'System.Tags': IMPORTED_TAGS, 'System.Description': UNKNOWN_HEADER })
    );
    expect((await edit({ description: HEADER })).status).toBe(400);
    getWorkItem.mockResolvedValue(workItem());
    expect((await edit({ description: UNKNOWN_HEADER })).status).toBe(400);
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('refuses a comment header sent as System.History, in any case', async () => {
    getWorkItem.mockResolvedValue(imported());
    for (const field of ['System.History', 'system.history']) {
      const res = await edit({ additionalFields: { [field]: `${COMMENT_HEADER}<p>Forged</p>` } });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/comment cannot begin with a Zendesk import header/);
    }
    expect(updateTicketFields).not.toHaveBeenCalled();
  });

  it('still takes a plain comment as System.History', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await edit({ additionalFields: { 'System.History': '<p>Printer replaced.</p>' } });
    expect(res.status).toBe(200);
    expect(updateTicketFields).toHaveBeenCalledTimes(1);
  });
});

describe('PATCH /api/devops/tickets/[id]/state', () => {
  it('refuses the header sent as a required description field', async () => {
    const res = await move({
      state: 'Resolved',
      project: 'Internal',
      additionalFields: { 'System.Description': HEADER },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Zendesk import header/);
    expect(updateTicketState).not.toHaveBeenCalled();
  });

  it('refuses a comment header sent as System.History', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await move({
      state: 'Resolved',
      project: 'Internal',
      additionalFields: { 'System.History': `${COMMENT_HEADER}<p>Forged</p>` },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/comment cannot begin with a Zendesk import header/);
    expect(updateTicketState).not.toHaveBeenCalled();
  });

  it('still takes a plain comment as System.History', async () => {
    getWorkItem.mockResolvedValue(imported());
    const res = await move({
      state: 'Resolved',
      project: 'Internal',
      additionalFields: { 'System.History': '<p>Resolved by replacing the printer.</p>' },
    });
    expect(res.status).toBe(200);
    expect(updateTicketState).toHaveBeenCalledTimes(1);
  });
});
