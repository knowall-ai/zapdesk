import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// GET /api/devops/tickets/[id]/state-requirements asks DevOps to dry-run the
// move (validateOnly) and offers the fields it would refuse as empty (#776):
// a Bug that requires Severity and Found By could not be closed from ZapDesk,
// because those are required on the type, not by a transition rule, and the
// rules themselves may not be readable. Only the network is mocked.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: async () => true }));

let itemFields: Record<string, unknown> = {};
let rulesReadable: boolean | 'throws' | 'html' = true;
let dryRun: { status: number; body: unknown } = { status: 200, body: {} };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const severityAndFoundBy = {
  message: 'TF401320: Rule Error for field Severity. Error code: Required, InvalidEmpty.',
  customProperties: {
    RuleValidationErrors: [
      {
        fieldReferenceName: 'Microsoft.VSTS.Common.Severity',
        fieldStatusFlags: 'required, hasValues, limitedToValues, invalidEmpty',
      },
      { fieldReferenceName: 'Custom.FoundBy', fieldStatusFlags: 'required, invalidEmpty' },
      // Refused for its value, not emptiness: nothing a dialog can fix
      { fieldReferenceName: 'System.State', fieldStatusFlags: 'invalidListValue' },
    ],
  },
};

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/_apis/wit/workitems/7')) {
    if (init?.method === 'PATCH') return json(dryRun.body, dryRun.status);
    return json({ fields: itemFields });
  }
  if (url.includes('/_apis/projects/Contoso')) return json({ id: 'p1' });
  if (url.includes('/_apis/projects/p1/properties')) {
    return json({ value: [{ name: 'System.ProcessTemplateType', value: 'proc1' }] });
  }
  if (url.endsWith('/workitemtypes?api-version=7.0')) {
    return json({ value: [{ name: 'Bug', referenceName: 'Contoso.Bug' }] });
  }
  if (url.includes('/rules?')) {
    if (rulesReadable === 'throws') throw new DOMException('timed out', 'TimeoutError');
    if (rulesReadable === 'html') return new Response('<html>Sign in</html>', { status: 200 });
    return rulesReadable ? json({ value: [] }) : new Response('Forbidden', { status: 403 });
  }
  if (url.includes('/_apis/wit/fields/Microsoft.VSTS.Common.Severity')) {
    return json({ name: 'Severity', type: 'string' });
  }
  if (url.includes('/_apis/wit/fields/Custom.FoundBy')) {
    return json({ name: 'Found By', type: 'string', isIdentity: true });
  }
  return new Response('{}', { status: 404 });
});

const lookup = async () => {
  const { GET } = await import('@/app/api/devops/tickets/[id]/state-requirements/route');
  const request = new NextRequest(
    'https://zapdesk.test/api/devops/tickets/7/state-requirements?to=Closed&project=Contoso',
    { headers: { 'x-devops-org': 'KnowAllTest' } }
  );
  const response = await GET(request, { params: Promise.resolve({ id: '7' }) });
  return (await response.json()) as {
    fields: { referenceName: string; name: string; optional?: boolean; isIdentity?: boolean }[];
    unavailable?: boolean;
  };
};

const patches = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');

describe('state requirements from a dry run (#776)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    vi.stubGlobal('fetch', fetchMock);
    itemFields = { 'System.State': 'Active', 'System.WorkItemType': 'Bug' };
    rulesReadable = true;
    dryRun = { status: 200, body: {} };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for Severity and Found By when DevOps would refuse closing without them', async () => {
    rulesReadable = false;
    dryRun = { status: 400, body: severityAndFoundBy };
    const { fields, unavailable } = await lookup();

    expect(unavailable).toBeUndefined();
    expect(fields.map((f) => [f.referenceName, f.name, f.optional, f.isIdentity])).toEqual([
      ['Microsoft.VSTS.Common.Severity', 'Severity', undefined, false],
      ['Custom.FoundBy', 'Found By', undefined, true],
    ]);
  });

  it.each(['throws', 'html'] as const)(
    'keeps the dry run answer when the rules lookup %s',
    async (failure) => {
      rulesReadable = failure;
      dryRun = { status: 400, body: severityAndFoundBy };
      const { fields, unavailable } = await lookup();
      expect(unavailable).toBeUndefined();
      expect(fields.map((f) => f.referenceName)).toEqual([
        'Microsoft.VSTS.Common.Severity',
        'Custom.FoundBy',
      ]);
    }
  );

  it('dry-runs only: validateOnly, with just the target state', async () => {
    dryRun = { status: 400, body: severityAndFoundBy };
    await lookup();

    expect(patches()).toHaveLength(1);
    const [url, init] = patches()[0] as [string, RequestInit];
    expect(url).toContain('validateOnly=true');
    expect(JSON.parse(String(init.body))).toEqual([
      { op: 'add', path: '/fields/System.State', value: 'Closed' },
    ]);
  });

  it('asks for type-required fields even when the rules are readable and say nothing', async () => {
    dryRun = { status: 400, body: severityAndFoundBy };
    const { fields } = await lookup();
    expect(fields.map((f) => f.referenceName)).toEqual([
      'Microsoft.VSTS.Common.Severity',
      'Custom.FoundBy',
    ]);
  });

  it('does not ask for a field the item already holds', async () => {
    itemFields = { ...itemFields, 'Microsoft.VSTS.Common.Severity': '2 - High' };
    dryRun = { status: 400, body: severityAndFoundBy };
    const { fields } = await lookup();
    expect(fields.map((f) => f.referenceName)).toEqual(['Custom.FoundBy']);
  });

  it('needs nothing when DevOps would accept the move, even with unreadable rules', async () => {
    rulesReadable = false;
    expect(await lookup()).toEqual({ fields: [] });
  });

  it('says it could not tell when neither the rules nor the dry run answer', async () => {
    rulesReadable = false;
    dryRun = { status: 500, body: { message: 'Server error' } };
    expect(await lookup()).toEqual({ fields: [], unavailable: true });
  });
});
