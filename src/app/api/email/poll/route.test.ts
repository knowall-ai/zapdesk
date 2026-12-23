import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { pollHealth, resetPollHealth } from '@/lib/poll-health';

// POST /api/email/poll answers 424 when a message failed on ZapDesk's side, so
// the scheduler's run history and a Runs Failed alert see it (#880). 424, not
// 5xx, so retry policies don't re-run the poll over the next scheduled one.

const pollMailbox = vi.fn();
vi.mock('@/lib/email-poll', () => ({
  pollMailbox: (mailbox: string) => pollMailbox(mailbox),
  pollMailboxFromEnv: () => process.env.MAIL_POLL_MAILBOX || null,
}));

const post = async (secret = 'webhook-secret') => {
  const { POST } = await import('./route');
  return POST(
    new NextRequest('https://zapdesk.example.com/api/email/poll', {
      method: 'POST',
      headers: { 'x-webhook-secret': secret },
    })
  );
};

const summary = (results: Array<{ success: boolean; status?: number; error?: string }>) => ({
  mailbox: 'helpdesk@contoso.example.com',
  fetched: results.length,
  ingested: results.filter((r) => r.success).length,
  failed: results.filter((r) => !r.success).length,
  results: results.map((result, i) => ({
    messageId: `msg-${i}`,
    subject: `Printer offline ${i}`,
    result,
  })),
});

describe('POST /api/email/poll', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_WEBHOOK_SECRET', 'webhook-secret');
    vi.stubEnv('MAIL_POLL_MAILBOX', 'helpdesk@contoso.example.com');
    pollMailbox.mockReset();
    resetPollHealth();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answers 200 with the summary for a clean poll', async () => {
    const body = summary([{ success: true }]);
    pollMailbox.mockResolvedValue(body);
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(pollHealth(true).lastSuccessAt).not.toBeNull();
  });

  // A 4xx is the message's own problem (no project mapping); it would fail
  // every poll, so it must not turn the poll red.
  it('answers 200 when messages fail only with a 4xx', async () => {
    const body = summary([
      { success: true },
      { success: false, status: 404, error: 'No project mapping found for sender domain' },
    ]);
    pollMailbox.mockResolvedValue(body);
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(pollHealth(true).failingSince).toBeNull();
  });

  it('answers 424 with the summary when a message fails on ZapDesk side', async () => {
    const body = summary([
      { success: true },
      { success: false, status: 503, error: 'Azure DevOps unavailable' },
    ]);
    pollMailbox.mockResolvedValue(body);
    const response = await post();
    expect(response.status).toBe(424);
    expect(await response.json()).toEqual(body);
    const health = pollHealth(true);
    expect(health.failingSince).not.toBeNull();
    expect(health.lastSuccessAt).toBeNull();
  });

  it('treats a failure with no status as a server failure', async () => {
    pollMailbox.mockResolvedValue(summary([{ success: false, error: 'Unexpected error' }]));
    expect((await post()).status).toBe(424);
  });

  it('answers 401 for a wrong secret without polling', async () => {
    const response = await post('wrong');
    expect(response.status).toBe(401);
    expect(pollMailbox).not.toHaveBeenCalled();
  });

  it('answers 500 when the mailbox is not configured', async () => {
    vi.stubEnv('MAIL_POLL_MAILBOX', '');
    expect((await post()).status).toBe(500);
  });

  it('answers 500 when the poll itself throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pollMailbox.mockRejectedValue(new Error('Graph unavailable'));
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Graph unavailable' });
    expect(pollHealth(true).failingSince).not.toBeNull();
  });
});
