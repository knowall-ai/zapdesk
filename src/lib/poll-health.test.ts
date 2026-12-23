import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  STALE_AFTER_MS,
  pollHadServerFailures,
  pollHealth,
  recordPollFailure,
  recordPollSuccess,
  resetPollHealth,
  startPollHealthClock,
} from './poll-health';

const pollMailbox = vi.fn();
vi.mock('@/lib/email-poll', () => ({
  pollMailbox: (mailbox: string) => pollMailbox(mailbox),
  pollMailboxFromEnv: () => process.env.MAIL_POLL_MAILBOX || null,
}));

const { GET, POST } = await import('@/app/api/email/poll/route');

const t0 = new Date('2026-12-18T09:00:00Z');
const later = (ms: number) => new Date(t0.getTime() + ms);

describe('pollHealth', () => {
  beforeEach(() => resetPollHealth(t0));

  it('is disabled when inbound email is not configured', () => {
    expect(pollHealth(false, later(STALE_AFTER_MS * 10)).state).toBe('disabled');
  });

  it('gives a fresh start time to be polled, then goes stale', () => {
    expect(pollHealth(true, later(STALE_AFTER_MS - 1)).state).toBe('ok');
    const health = pollHealth(true, later(STALE_AFTER_MS));
    expect(health).toEqual({
      state: 'stale',
      lastCheckedAt: null,
      lastSuccessAt: null,
      failingSince: null,
    });
  });

  it('is ok after a recent successful poll', () => {
    recordPollSuccess(later(STALE_AFTER_MS * 2));
    const health = pollHealth(true, later(STALE_AFTER_MS * 2 + 60_000));
    expect(health.state).toBe('ok');
    expect(health.lastSuccessAt).toBe(later(STALE_AFTER_MS * 2).toISOString());
  });

  it('reports failing, from the first failure, when polls run but fail', () => {
    recordPollSuccess(t0);
    recordPollFailure(later(60_000));
    recordPollFailure(later(120_000));
    const health = pollHealth(true, later(STALE_AFTER_MS + 120_000));
    expect(health.state).toBe('failing');
    expect(health.failingSince).toBe(later(60_000).toISOString());
    expect(health.lastCheckedAt).toBe(later(120_000).toISOString());
  });

  it('clears the failure once a poll works again', () => {
    recordPollFailure(later(60_000));
    recordPollSuccess(later(120_000));
    expect(pollHealth(true, later(180_000))).toMatchObject({ state: 'ok', failingSince: null });
  });
});

describe('/api/email/poll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    resetPollHealth(t0);
    vi.stubEnv('MAIL_POLL_MAILBOX', 'support@example.com');
    vi.stubEnv('EMAIL_WEBHOOK_SECRET', 'test-secret');
    pollMailbox.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const post = () =>
    POST(
      new Request('https://zapdesk.example.com/api/email/poll', {
        method: 'POST',
        headers: { 'x-webhook-secret': 'test-secret' },
      }) as never
    );

  it('answers 503 once nothing has checked the mailbox for 15 minutes', async () => {
    vi.setSystemTime(later(STALE_AFTER_MS + 1000));
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.health.state).toBe('stale');
    expect(body.mailbox).toBe('s***@example.com');
  });

  it('answers 200 after a successful poll', async () => {
    pollMailbox.mockResolvedValue({ fetched: 0, results: [] });
    vi.setSystemTime(later(STALE_AFTER_MS + 1000));
    expect((await post()).status).toBe(200);
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).health.state).toBe('ok');
  });

  it('answers 503 when polls keep failing, without the error text', async () => {
    pollMailbox.mockRejectedValue(new Error('Graph 401 for support@example.com'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.setSystemTime(later(STALE_AFTER_MS + 1000));
    expect((await post()).status).toBe(500);
    const res = await GET();
    expect(res.status).toBe(503);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('"failing"');
    expect(text).not.toContain('Graph 401');
  });

  it('answers 503 when the poll returns but its messages fail on our side (#819)', async () => {
    pollMailbox.mockResolvedValue({
      fetched: 2,
      results: [
        { result: { success: false, status: 502, error: 'Azure DevOps unavailable: 401' } },
        { result: { success: false, status: 500, error: 'Failed to add comment to ticket: 401' } },
      ],
    });
    vi.setSystemTime(later(STALE_AFTER_MS + 1000));
    // The poll itself now answers 424 too, so the scheduler sees it (#880).
    expect((await post()).status).toBe(424);
    const res = await GET();
    expect(res.status).toBe(503);
    expect((await res.json()).health.state).toBe('failing');
  });

  it('stays 200 when the only failure is an unmapped sender', async () => {
    pollMailbox.mockResolvedValue({
      fetched: 2,
      results: [
        { result: { success: true, action: 'comment_added', ticketId: 1 } },
        { result: { success: false, status: 400, error: 'No project mapping found' } },
      ],
    });
    vi.setSystemTime(later(STALE_AFTER_MS + 1000));
    await post();
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).health.state).toBe('ok');
  });

  it('stays 200 where inbound email is not configured', async () => {
    vi.stubEnv('MAIL_POLL_MAILBOX', '');
    vi.setSystemTime(later(STALE_AFTER_MS * 4));
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).health.state).toBe('disabled');
  });
});

describe('pollHadServerFailures', () => {
  const poll = (...results: Array<{ success: boolean; status?: number }>) => ({
    results: results.map((result) => ({ result })),
  });

  it('is false for an empty poll and for successes', () => {
    expect(pollHadServerFailures(poll())).toBe(false);
    expect(pollHadServerFailures(poll({ success: true }))).toBe(false);
  });

  it("ignores a message's own 4xx problem", () => {
    expect(pollHadServerFailures(poll({ success: false, status: 400 }))).toBe(false);
  });

  it('is true for any 5xx failure, even alongside successes', () => {
    expect(pollHadServerFailures(poll({ success: true }, { success: false, status: 502 }))).toBe(
      true
    );
  });
});

describe('startPollHealthClock', () => {
  it('starts the grace period at app start, not at the first request', () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('zapdesk.pollHealth')];
    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0);
      startPollHealthClock();
      // First look comes 20 minutes later: already stale, not a fresh 15 minutes.
      expect(pollHealth(true, later(20 * 60 * 1000)).state).toBe('stale');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reset a clock that is already running', () => {
    resetPollHealth(t0);
    recordPollSuccess(t0);
    startPollHealthClock();
    expect(pollHealth(true, later(60_000)).lastSuccessAt).toBe(t0.toISOString());
  });
});
