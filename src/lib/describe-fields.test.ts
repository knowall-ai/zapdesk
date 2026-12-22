import { describe, it, expect, vi, afterEach } from 'vitest';
import { describeFields } from './describe-fields';
import { resolveAllowedValues } from './devops-fields';

/**
 * Severity is constrained by a work item type rule, not a picklist, and the
 * type's field endpoint only returns its values when asked to expand them.
 * Without the expand the required-fields dialog got no values and drew a
 * free-text box (#801). DevOps is the global fetch, mocked: it answers with
 * values only when the request asks for them, as the real API does.
 */

const SEVERITIES = ['1 - Critical', '2 - High', '3 - Medium', '4 - Low'];
const SEVERITY = 'Microsoft.VSTS.Common.Severity';

const context = {
  organization: 'Contoso',
  project: 'ABC Inc',
  workItemType: 'Bug',
  authHeaders: { Authorization: 'Bearer token' },
};

function stubDevOps(typeFieldValues: string[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/_apis/wit/workitemtypes/')) {
      const expanded = url.includes('$expand=allowedValues');
      return Response.json({
        referenceName: SEVERITY,
        name: 'Severity',
        ...(expanded ? { allowedValues: typeFieldValues } : {}),
      });
    }
    if (url.includes('/_apis/wit/fields/')) {
      // The organisation-wide definition: a plain string, not a picklist.
      return Response.json({
        referenceName: SEVERITY,
        name: 'Severity',
        type: 'string',
        isPicklist: false,
      });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveAllowedValues', () => {
  it('asks the work item type field endpoint to expand allowed values', async () => {
    const fetchMock = stubDevOps(SEVERITIES);
    const values = await resolveAllowedValues(
      { referenceName: SEVERITY, name: 'Severity' },
      context.organization,
      context.project,
      context.workItemType,
      context.authHeaders
    );
    expect(values).toEqual(SEVERITIES);
    const typeCall = fetchMock.mock.calls
      .map(([input]) => String(input))
      .find((url) => url.includes('/_apis/wit/workitemtypes/'));
    expect(typeCall).toContain('/workitemtypes/Bug/fields/Microsoft.VSTS.Common.Severity?');
    expect(typeCall).toContain('$expand=allowedValues');
  });

  it('uses values already on the field without asking DevOps', async () => {
    const fetchMock = stubDevOps([]);
    const values = await resolveAllowedValues(
      { referenceName: 'Custom.Impact', name: 'Impact', allowedValues: ['High', 'Low'] },
      context.organization,
      context.project,
      context.workItemType,
      context.authHeaders
    );
    expect(values).toEqual(['High', 'Low']);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('describeFields', () => {
  it('describes Severity with its allowed values, so the dialog draws a dropdown', async () => {
    stubDevOps(SEVERITIES);
    const [field] = await describeFields([SEVERITY], context);
    expect(field).toMatchObject({
      referenceName: SEVERITY,
      name: 'Severity',
      allowedValues: SEVERITIES,
    });
  });

  it('leaves allowed values out when the field has none, so it stays a text box', async () => {
    stubDevOps([]);
    const [field] = await describeFields([SEVERITY], context);
    expect(field.allowedValues).toBeUndefined();
    expect(field.name).toBe('Severity');
  });
});
