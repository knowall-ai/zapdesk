import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  STALE_AFTER_MS,
  pollHealth,
  recordPollFailure,
  recordPollSuccess,
  resetPollHealth,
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
    pollMailbox.mockResolvedValue({ fetched: 0 });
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

  it('stays 200 where inbound email is not configured', async () => {
    vi.stubEnv('MAIL_POLL_MAILBOX', '');
    vi.setSystemTime(later(STALE_AFTER_MS * 4));
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).health.state).toBe('disabled');
  });
});
