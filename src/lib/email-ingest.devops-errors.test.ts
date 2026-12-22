/**
 * Azure DevOps failures during email ingest say what they are (#819).
 *
 * An expired AZURE_DEVOPS_PAT failed every new email as "No project mapping
 * found" and every reply as a bare "Failed to add comment to ticket", which
 * sent the investigation to the project descriptions instead of the token.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email')>()),
  sendNewTicketNotification: vi.fn(async () => undefined),
  sendTicketConfirmation: vi.fn(async () => undefined),
  sendCustomerReplyNotification: vi.fn(async () => undefined),
}));

import { clearDomainMapCache, DevOpsApiError, getProjectDomainMap } from './devops';
import { describeError, ingestEmail } from './email-ingest';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const unauthorized = () =>
  json({ message: 'TF400813: The user is not authorized to access this resource.' }, 401);

const signInPage = () =>
  new Response('<html><body>Sign in</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });

const projects = () =>
  json({ value: [{ name: 'Contoso', description: 'Email: contoso.example' }] });

beforeEach(() => {
  process.env.AZURE_DEVOPS_PAT = 'test-pat';
  process.env.AZURE_DEVOPS_ORG = 'KnowAll';
  clearDomainMapCache();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearDomainMapCache();
});

describe('project domain map', () => {
  it('asks DevOps for a 401 instead of a sign-in redirect', async () => {
    const fetchMock = vi.fn(async () => projects());
    vi.stubGlobal('fetch', fetchMock);
    await getProjectDomainMap();
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-TFS-FedAuthRedirect']).toBe('Suppress');
    expect(init.redirect).toBe('manual');
  });

  it('throws on a refused PAT rather than returning an empty map', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => unauthorized())
    );
    const error = await getProjectDomainMap().catch((e) => e);
    expect(error).toBeInstanceOf(DevOpsApiError);
    expect(error.status).toBe(401);
  });

  it('throws on a sign-in page served as 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => signInPage())
    );
    await expect(getProjectDomainMap()).rejects.toThrow(/other than JSON/);
  });

  it('does not cache a failure, so the next email tries again', async () => {
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(projects());
    vi.stubGlobal('fetch', fetchMock);
    await expect(getProjectDomainMap()).rejects.toThrow();
    await expect(getProjectDomainMap()).resolves.toEqual({ 'contoso.example': 'Contoso' });
  });
});

describe('ingest results name the DevOps failure', () => {
  it('a new email reports DevOps unavailable, not a missing mapping', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => unauthorized())
    );
    const result = await ingestEmail({
      from: 'Alex Morgan <alex@contoso.example>',
      subject: 'Printer on fire',
      body: 'It is smoking.',
    });
    expect(result).toMatchObject({ success: false, status: 502 });
    if (result.success) throw new Error('expected a failure');
    expect(result.error).toMatch(/^Azure DevOps unavailable: .*401/);
    expect(result.error).not.toMatch(/mapping/i);
  });

  it('a new email from an unmapped domain still says so', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => projects())
    );
    const result = await ingestEmail({
      from: 'sam@fabrikam.example',
      subject: 'Hello',
      body: 'Hi',
    });
    expect(result).toMatchObject({
      success: false,
      status: 400,
      error: 'No project mapping found for sender domain',
    });
  });

  it('a reply that cannot be stored carries the reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => unauthorized())
    );
    const result = await ingestEmail({
      from: 'alex@contoso.example',
      subject: 'Re: [ZapDesk #4321] Printer on fire',
      body: 'Still smoking.',
    });
    expect(result).toMatchObject({ success: false, status: 500 });
    if (result.success) throw new Error('expected a failure');
    expect(result.error).toMatch(/^Failed to add comment to ticket: .*TF400813/);
    expect(result.error).not.toContain('test-pat');
  });

  it('sends the suppress header on the reply calls too', async () => {
    const fetchMock = vi.fn(async () => unauthorized());
    vi.stubGlobal('fetch', fetchMock);
    await ingestEmail({
      from: 'alex@contoso.example',
      subject: 'Re: [ZapDesk #4321] Printer on fire',
      body: 'Still smoking.',
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const call of fetchMock.mock.calls) {
      const init = (call as unknown[])[1] as RequestInit;
      expect((init.headers as Record<string, string>)['X-TFS-FedAuthRedirect']).toBe('Suppress');
    }
  });
});

describe('describeError', () => {
  it('keeps the reason to one capped line', () => {
    const text = describeError(new Error(`line one\nline two ${'x'.repeat(400)}`));
    expect(text).not.toContain('\n');
    expect(text.length).toBe(300);
    expect(text.endsWith('...')).toBe(true);
  });

  it('handles values that are not errors', () => {
    expect(describeError('plain')).toBe('plain');
    expect(describeError(new Error(''))).toBe('unknown error');
  });
});
