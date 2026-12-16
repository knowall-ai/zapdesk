import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { onBehalfSender, sendAgentReply } from './email';

/**
 * A reply from someone in MAIL_SEND_ON_BEHALF goes through their own mailbox,
 * From the support mailbox, so Exchange can tell who wrote it (and, say, hold
 * an AI agent's replies for approval). Everyone else still sends as support.
 */
describe('sending on behalf of the support mailbox', () => {
  let url: string;
  let sent: Record<string, unknown>;

  beforeEach(() => {
    for (const [k, v] of Object.entries({
      MAIL_FROM: 'support@example.test',
      MAIL_CLIENT_ID: 'id',
      MAIL_CLIENT_SECRET: 'secret',
      MAIL_TENANT_ID: 'tenant',
      MAIL_SEND_ON_BEHALF: ' Agent@Example.test , other@example.test',
    })) {
      vi.stubEnv(k, v);
    }
    url = '';
    sent = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.includes('/oauth2/v2.0/token')) {
          return Response.json({ access_token: 'token', expires_in: 3600 });
        }
        if (u.includes('/sendMail')) {
          url = u;
          sent = JSON.parse(String(init?.body));
          return new Response(null, { status: 202 });
        }
        return new Response('{}', { status: 200 });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('lists only the configured authors, ignoring case and spaces', () => {
    expect(onBehalfSender('agent@example.test')).toBe('agent@example.test');
    expect(onBehalfSender('AGENT@example.test')).toBe('agent@example.test');
    expect(onBehalfSender('someone@example.test')).toBeUndefined();
    expect(onBehalfSender(undefined)).toBeUndefined();
    vi.stubEnv('MAIL_SEND_ON_BEHALF', '');
    expect(onBehalfSender('agent@example.test')).toBeUndefined();
  });

  it("sends through the author's mailbox with the support address as From", async () => {
    await sendAgentReply(
      7400,
      'Printer jam',
      'customer@example.test',
      'Agent',
      '<p>Try this</p>',
      undefined,
      undefined,
      undefined,
      undefined,
      onBehalfSender('agent@example.test')
    );
    expect(url).toContain('/users/agent%40example.test/sendMail');
    const from = (sent.message as { from: { emailAddress: { address: string } } }).from;
    expect(from.emailAddress.address).toBe('support@example.test');
  });

  it('blind-copies the polled mailbox as a receipt, only when sent on behalf', async () => {
    vi.stubEnv('MAIL_POLL_MAILBOX', 'support@example.test');
    const bccOf = () =>
      (
        (sent.message as { bccRecipients?: { emailAddress: { address: string } }[] })
          .bccRecipients ?? []
      ).map((r) => r.emailAddress.address);

    await sendAgentReply(
      7403,
      'Printer jam',
      'customer@example.test',
      'Agent',
      '<p>Hi</p>',
      undefined,
      undefined,
      undefined,
      undefined,
      'agent@example.test'
    );
    expect(bccOf()).toContain('support@example.test');

    await sendAgentReply(7404, 'Printer jam', 'customer@example.test', 'Agent', '<p>Hi</p>');
    expect(bccOf()).not.toContain('support@example.test');
  });

  it('sends as the support mailbox for everyone else', async () => {
    await sendAgentReply(7401, 'Printer jam', 'customer@example.test', 'Agent', '<p>Hi</p>');
    expect(url).toContain('/users/support%40example.test/sendMail');
  });

  it('does not fall back to the support mailbox when the on-behalf send fails', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.includes('/oauth2/v2.0/token')) {
          return Response.json({ access_token: 'token', expires_in: 3600 });
        }
        if (u.includes('/sendMail')) {
          calls.push(u);
          return new Response('{"error":{"code":"ErrorSendAsDenied"}}', { status: 403 });
        }
        return new Response('{}', { status: 200 });
      })
    );
    await sendAgentReply(
      7402,
      'Printer jam',
      'customer@example.test',
      'Agent',
      '<p>Hi</p>',
      undefined,
      undefined,
      undefined,
      undefined,
      'agent@example.test'
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('/users/agent%40example.test/sendMail');
  });
});
