import { describe, it, expect, vi, beforeEach } from 'vitest';

// Route-level coverage for the requester filter on
// GET /api/devops/monthly-checkpoint (#7385). DevOps is mocked at the service
// boundary; the real workItemToTicket is kept, so requesters are read the way
// the route reads them.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const getTickets = vi.fn();
const getProjects = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      organizationName = 'KnowAll';
      getTickets = getTickets;
      getProjects = getProjects;
    },
  };
});

/** A ticket raised by email, so the requester comes from its email-from tag. */
const ticketFrom = (id: number, requester: string) => ({
  id,
  fields: {
    'System.Title': `Ticket ${id}`,
    'System.State': 'New',
    'System.WorkItemType': 'Task',
    'System.TeamProject': 'Internal',
    'System.Tags': `ticket; email; email-from:${requester}`,
    'System.CreatedBy': { id: 'pat', displayName: 'Service', uniqueName: 'svc@example.test' },
    'System.CreatedDate': '2026-10-10T10:00:00Z',
    'System.ChangedDate': '2026-10-10T10:00:00Z',
  },
});

const get = async (query: string) => {
  const { GET } = await import('@/app/api/devops/monthly-checkpoint/route');
  const response = await GET(
    new Request(`https://zapdesk.test/api/devops/monthly-checkpoint?${query}`, {
      headers: { 'x-devops-org': 'KnowAll' },
    })
  );
  return { status: response.status, body: await response.json() };
};

const PERIOD = 'project=Internal&startDate=2026-10-01&endDate=2026-10-31';

describe('GET /api/devops/monthly-checkpoint — requester filter (#7385)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    getProjects.mockResolvedValue([]);
    getTickets.mockResolvedValue([
      ticketFrom(1, 'ann@example.test'),
      ticketFrom(2, 'ann@example.test'),
      ticketFrom(3, 'bo@example.test'),
    ]);
  });

  it('lists every requester in the project with their ticket count', async () => {
    const { status, body } = await get(PERIOD);
    expect(status).toBe(200);
    expect(body.tickets).toHaveLength(3);
    expect(body.requesters).toEqual([
      expect.objectContaining({ key: 'ann@example.test', ticketCount: 2 }),
      expect.objectContaining({ key: 'bo@example.test', ticketCount: 1 }),
    ]);
  });

  it("narrows the report to one requester's tickets but keeps the full list", async () => {
    const { status, body } = await get(`${PERIOD}&requester=ANN@example.test`);
    expect(status).toBe(200);
    expect(body.tickets.map((t: { id: number }) => t.id).sort()).toEqual([1, 2]);
    expect(body.requesters).toHaveLength(2);
  });

  it('rejects a requester the project has never had', async () => {
    const { status } = await get(`${PERIOD}&requester=nobody@example.test`);
    expect(status).toBe(400);
  });

  it('rejects an unknown query parameter instead of ignoring it', async () => {
    const { status, body } = await get(`${PERIOD}&custmer=ann@example.test`);
    expect(status).toBe(400);
    expect(body.error).toContain('custmer');
    expect(getTickets).not.toHaveBeenCalled();
  });
});

describe('GET /api/devops/monthly-checkpoint — SLA response threshold per project (#130)', () => {
  /** A ticket first updated `hours` after it was raised. */
  const answeredAfter = (id: number, hours: number) => {
    const ticket = ticketFrom(id, 'ann@example.test');
    ticket.fields['System.ChangedDate'] = new Date(
      Date.parse('2026-10-10T10:00:00Z') + hours * 60 * 60 * 1000
    ).toISOString();
    return ticket;
  };

  const project = (description: string) => ({
    id: 'p1',
    name: 'Internal',
    description,
    url: 'https://dev.azure.com/example/_apis/projects/p1',
    state: 'wellFormed',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    // One ticket answered in 6 hours, one in 10.
    getTickets.mockResolvedValue([answeredAfter(1, 6), answeredAfter(2, 10)]);
  });

  it('counts against 24 hours when the project sets no threshold', async () => {
    getProjects.mockResolvedValue([project('SLA: Gold')]);
    const { status, body } = await get(PERIOD);
    expect(status).toBe(200);
    expect(body.kpis.slaResponseHours).toBe(24);
    expect(body.kpis.slaCompliancePercent).toBe(100);
  });

  it("counts against the project's own threshold from its description", async () => {
    getProjects.mockResolvedValue([project('Contoso support\nSLA: Gold\nSLA Response: 8h')]);
    const { status, body } = await get(PERIOD);
    expect(status).toBe(200);
    expect(body.kpis.slaResponseHours).toBe(8);
    expect(body.kpis.slaCompliancePercent).toBe(50);
  });

  it('falls back to 24 hours when the threshold is invalid', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getProjects.mockResolvedValue([project('SLA Response: 0')]);
    const { body } = await get(PERIOD);
    expect(body.kpis.slaResponseHours).toBe(24);
    expect(body.kpis.slaCompliancePercent).toBe(100);
  });

  it('still reports, against 24 hours, when the project list cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getProjects.mockRejectedValue(new Error('Failed to fetch projects: Service Unavailable'));
    const { status, body } = await get(PERIOD);
    expect(status).toBe(200);
    expect(body.kpis.slaResponseHours).toBe(24);
  });

  it('still reports, against 24 hours, when the project list never answers (#873)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The route's own deadline, cut to a few milliseconds
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
    getProjects.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    );
    const { status, body } = await get(PERIOD);
    expect(status).toBe(200);
    expect(body.kpis.slaResponseHours).toBe(24);
    vi.restoreAllMocks();
  });
});
