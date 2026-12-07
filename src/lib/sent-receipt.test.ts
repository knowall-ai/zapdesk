/**
 * A reply sent on behalf of the support mailbox is blind-copied back to the
 * polled mailbox. Exchange holds a moderated message whole, so that copy only
 * arrives once the reply has gone out, and ingest notes it on the ticket.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ingestEmail, sentReceiptTicket } from './email-ingest';

const seen: { url: string; init?: RequestInit }[] = [];

beforeEach(() => {
  vi.stubEnv('MAIL_FROM', 'support@example.test');
  vi.stubEnv('MAIL_POLL_MAILBOX', 'support@example.test');
  vi.stubEnv('MAIL_SEND_ON_BEHALF', 'agent@example.test');
  vi.stubEnv('AZURE_DEVOPS_PAT', 'pat');
  vi.stubEnv('AZURE_DEVOPS_ORG', 'Contoso');
  seen.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return Response.json({ fields: { 'System.Title': 'Printer jam' } });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const receipt = {
  from: 'Support <support@example.test>',
  sender: 'agent@example.test',
  subject: 'Re: Printer jam [ZapDesk #7400]',
  body: '<p>Try this</p>',
  bodyType: 'html' as const,
};

describe('sentReceiptTicket', () => {
  it('recognises a receipt: from support, sent by a listed author, about a ticket', () => {
    expect(sentReceiptTicket('support@example.test', receipt)).toBe(7400);
  });

  it('ignores mail sent as the support mailbox itself', () => {
    expect(
      sentReceiptTicket('support@example.test', { ...receipt, sender: 'support@example.test' })
    ).toBeNull();
    expect(sentReceiptTicket('support@example.test', { ...receipt, sender: undefined })).toBeNull();
  });

  it('ignores an author who is not listed, and a customer', () => {
    expect(
      sentReceiptTicket('support@example.test', { ...receipt, sender: 'someone@example.test' })
    ).toBeNull();
    expect(sentReceiptTicket('customer@example.test', receipt)).toBeNull();
  });

  it('ignores a receipt with no ticket reference', () => {
    expect(
      sentReceiptTicket('support@example.test', { ...receipt, subject: 'Re: Printer jam' })
    ).toBeNull();
  });
});

describe('ingesting a receipt', () => {
  it('adds an internal note to the ticket, not a customer reply', async () => {
    const result = await ingestEmail(receipt);
    expect(result).toEqual({ success: true, action: 'receipt_noted', ticketId: 7400 });
    const writes = seen.filter((s) => (s.init?.method ?? 'GET').toUpperCase() !== 'GET');
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain('/workitems/7400');
    const body = String(writes[0].init?.body);
    expect(body).toContain('[Internal Note]');
    expect(body).toContain('Email sent to the customer');
    expect(body).not.toContain('Try this');
  });

  it('names who can approve when configured', async () => {
    vi.stubEnv('MAIL_SEND_ON_BEHALF_APPROVER', 'Alex Morgan or Sam Taylor');
    await ingestEmail(receipt);
    const write = seen.find((s) => (s.init?.method ?? 'GET').toUpperCase() !== 'GET');
    expect(String(write?.init?.body)).toContain(
      'approved in Exchange (approvers: Alex Morgan or Sam Taylor)'
    );
  });

  it('still ignores ZapDesk mail sent as the support mailbox', async () => {
    const result = await ingestEmail({ ...receipt, sender: 'support@example.test' });
    expect(result).toMatchObject({ success: true, action: 'ignored' });
    expect(seen).toHaveLength(0);
  });
});
