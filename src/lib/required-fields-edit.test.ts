import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  EDIT_RESERVED_FIELDS,
  describeMissingFields,
  parseAdditionalFields,
} from './required-field-values';

// #781: a process can require a field on the type itself (a Bug's Severity).
// DevOps checks every save against the whole item, so a Bug created without
// one refused every later change -- a resolution typed into the edit form
// among them -- and the edit form could not fill the field in. The
// missing-fields route asks DevOps which fields the item lacks (validateOnly),
// and the ticket route saves them. Only the network is mocked.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: async () => true }));

let itemReadable = true;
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
      // Not the edit form's to set
      { fieldReferenceName: 'System.AssignedTo', fieldStatusFlags: 'required, invalidEmpty' },
    ],
  },
};

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/_apis/wit/workitems/7')) {
    if (init?.method === 'PATCH') return json(dryRun.body, dryRun.status);
    if (!itemReadable) return new Response('Not found', { status: 404 });
    return json({ fields: { 'System.Title': 'Printer offline', 'System.WorkItemType': 'Bug' } });
  }
  if (url.includes('/_apis/wit/fields/Microsoft.VSTS.Common.Severity')) {
    return json({ name: 'Severity', type: 'string' });
  }
  if (url.includes('/_apis/wit/fields/Custom.FoundBy')) {
    return json({ name: 'Found By', type: 'string', isIdentity: true });
  }
  return new Response('{}', { status: 404 });
});

const check = async () => {
  const { GET } = await import('@/app/api/devops/tickets/[id]/missing-fields/route');
  const request = new NextRequest(
    'https://zapdesk.test/api/devops/tickets/7/missing-fields?project=Contoso',
    { headers: { 'x-devops-org': 'KnowAllTest' } }
  );
  const response = await GET(request, { params: Promise.resolve({ id: '7' }) });
  return {
    status: response.status,
    body: (await response.json()) as {
      fields: { referenceName: string; name: string; isIdentity?: boolean }[];
    },
  };
};

const patches = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');

describe('missing required fields of an existing item (#781)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    itemReadable = true;
    dryRun = { status: 200, body: {} };
  });
  afterEach(() => vi.unstubAllGlobals());

  it('names the fields DevOps refuses the item without, described for the form', async () => {
    dryRun = { status: 400, body: severityAndFoundBy };

    const { status, body } = await check();

    expect(status).toBe(200);
    expect(body.fields.map((f) => f.referenceName)).toEqual([
      'Microsoft.VSTS.Common.Severity',
      'Custom.FoundBy',
    ]);
    expect(body.fields[0].name).toBe('Severity');
    expect(body.fields[1].isIdentity).toBe(true);
  });

  it('asks DevOps without saving anything, and without changing the item', async () => {
    dryRun = { status: 400, body: severityAndFoundBy };

    await check();

    const [[url, init]] = patches();
    expect(String(url)).toContain('validateOnly=true');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual([
      { op: 'add', path: '/fields/System.Title', value: 'Printer offline' },
    ]);
  });

  it('answers nothing missing for an item DevOps would save as it is', async () => {
    const { body } = await check();
    expect(body.fields).toEqual([]);
  });

  it('answers nothing missing when the item cannot be read, rather than failing', async () => {
    itemReadable = false;
    const { status, body } = await check();
    expect(status).toBe(200);
    expect(body.fields).toEqual([]);
    expect(patches()).toHaveLength(0);
  });

  it('answers nothing missing for a refusal that is not about an empty field', async () => {
    dryRun = { status: 400, body: { message: 'TF401019: no permission' } };
    const { body } = await check();
    expect(body.fields).toEqual([]);
  });

  it('refuses an unknown query parameter, and an over-long project, before asking DevOps', async () => {
    const { GET } = await import('@/app/api/devops/tickets/[id]/missing-fields/route');
    const ask = (query: string) =>
      GET(
        new NextRequest(`https://zapdesk.test/api/devops/tickets/7/missing-fields?${query}`, {
          headers: { 'x-devops-org': 'KnowAllTest' },
        }),
        { params: Promise.resolve({ id: '7' }) }
      );

    expect((await ask('project=Contoso&to=Closed')).status).toBe(400);
    expect((await ask(`project=${'x'.repeat(65)}`)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires a signed-in user', async () => {
    getServerSession.mockResolvedValue(null);
    const { status } = await check();
    expect(status).toBe(401);
  });
});

describe('parseAdditionalFields (#781)', () => {
  it('keeps field values and drops blank ones', () => {
    expect(
      parseAdditionalFields(
        { 'Microsoft.VSTS.Common.Severity': '2 - High', 'Custom.FoundBy': '  ' },
        EDIT_RESERVED_FIELDS
      )
    ).toEqual({ fields: { 'Microsoft.VSTS.Common.Severity': '2 - High' } });
  });

  it('is empty when nothing was sent', () => {
    expect(parseAdditionalFields(undefined, EDIT_RESERVED_FIELDS)).toEqual({ fields: {} });
  });

  it.each([
    ['a list', ['x']],
    ['a string', 'Severity'],
    ['null', null],
  ])('refuses %s', (_label, raw) => {
    expect(parseAdditionalFields(raw, EDIT_RESERVED_FIELDS)).toHaveProperty('error');
  });

  it('refuses a name that is not a field reference', () => {
    expect(parseAdditionalFields({ '../x': 'y' }, EDIT_RESERVED_FIELDS)).toEqual({
      error: 'Not a work item field name: ../x',
    });
  });

  // The state route tells the customer when the state moves, and the ticket
  // route's title and priority keys send their own emails.
  it.each(['System.State', 'System.Title', 'Microsoft.VSTS.Common.Priority', 'System.Tags'])(
    'refuses %s, which the edit form may not set this way',
    (field) => {
      expect(parseAdditionalFields({ [field]: 'x' }, EDIT_RESERVED_FIELDS)).toEqual({
        error: `${field} cannot be set through this route`,
      });
    }
  );

  // DevOps takes field names in any case, so `system.tags` would set the tags
  // (and the Zendesk import tag) past the check (#712 review).
  it.each([
    'system.tags',
    'SYSTEM.TAGS',
    'System.tags',
    'system.state',
    'microsoft.vsts.common.priority',
  ])('refuses %s in any case', (field) => {
    expect(
      parseAdditionalFields({ [field]: 'ticket; zendesk-import' }, EDIT_RESERVED_FIELDS)
    ).toEqual({
      error: `${field} cannot be set through this route`,
    });
  });

  it('does not ask for a reserved field named in another case', async () => {
    expect(
      await describeMissingFields(['system.tags', 'Custom.Notes'], undefined, EDIT_RESERVED_FIELDS)
    ).toEqual([{ referenceName: 'Custom.Notes', name: 'Custom.Notes', type: 'string' }]);
  });

  it('refuses a value that is not a string, or too long', () => {
    expect(parseAdditionalFields({ 'Custom.Count': 3 }, EDIT_RESERVED_FIELDS)).toHaveProperty(
      'error'
    );
    expect(
      parseAdditionalFields({ 'Custom.Notes': 'x'.repeat(1025) }, EDIT_RESERVED_FIELDS)
    ).toEqual({ error: 'Custom.Notes is too long' });
  });
});

describe('PATCH /api/devops/tickets/[id], field names in any case (#712 review)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    getServerSession.mockResolvedValue({ accessToken: 'token' });
  });
  afterEach(() => vi.unstubAllGlobals());

  const patch = async (additionalFields: Record<string, string>) => {
    const { PATCH } = await import('@/app/api/devops/tickets/[id]/route');
    const response = await PATCH(
      new NextRequest('https://zapdesk.test/api/devops/tickets/7', {
        method: 'PATCH',
        headers: { 'x-devops-org': 'KnowAllTest', 'content-type': 'application/json' },
        body: JSON.stringify({ additionalFields }),
      }),
      { params: Promise.resolve({ id: '7' }) }
    );
    return { status: response.status, body: (await response.json()) as { error?: string } };
  };

  it('refuses the tags under a lower-case name, before asking DevOps', async () => {
    const { status, body } = await patch({ 'system.tags': 'ticket; zendesk-import' });
    expect(status).toBe(400);
    expect(body.error).toMatch(/cannot be set through this route/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks a field with its own key under a mixed-case name like that key', async () => {
    const { status, body } = await patch({ 'microsoft.vsts.scheduling.CompletedWork': '-1' });
    expect(status).toBe(400);
    expect(body.error).toMatch(/completedWork must be a number of hours/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
