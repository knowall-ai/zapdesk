/**
 * Whether the mailbox poller is running (#807).
 *
 * Inbound email depends on a scheduler outside the app calling
 * `POST /api/email/poll`. When it stops, nothing else notices: on production it
 * stopped for a week and was found only when a customer's reply went missing.
 * Each poll records here when it ran and whether it worked, so the status can
 * be shown and alerted on.
 *
 * Kept in memory: the app runs as one instance, and after a restart the clock
 * starts from the restart, so a poller that never comes back still goes stale.
 * With several instances, each reports only the polls it served.
 */

/** No successful poll for this long means the poller has stopped or is failing. */
export const STALE_AFTER_MS = 15 * 60 * 1000;

export type PollState = 'disabled' | 'ok' | 'stale' | 'failing';

export interface PollHealth {
  state: PollState;
  /** When a poll last ran, whatever its outcome. */
  lastCheckedAt: string | null;
  /** When a poll last finished without an error. */
  lastSuccessAt: string | null;
  /** When the current run of failures started, while polls are failing. */
  failingSince: string | null;
}

interface PollRecord {
  startedAt: number;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  failingSince: number | null;
}

// On globalThis so every route bundle shares one record.
const KEY = Symbol.for('zapdesk.pollHealth');
const store = globalThis as unknown as { [KEY]?: PollRecord };

function record(): PollRecord {
  store[KEY] ??= {
    startedAt: Date.now(),
    lastCheckedAt: null,
    lastSuccessAt: null,
    failingSince: null,
  };
  return store[KEY];
}

/**
 * Start the clock at server start, from `src/instrumentation.ts`.
 *
 * Route modules load on their first request, so without this the grace
 * period would count from the first poll or status check rather than from
 * app start, and a poller that never ran would read `ok` for 15 minutes
 * after someone first looked.
 */
export function startPollHealthClock(): void {
  record();
}

export function recordPollSuccess(at: Date = new Date()): void {
  const r = record();
  r.lastCheckedAt = at.getTime();
  r.lastSuccessAt = at.getTime();
  r.failingSince = null;
}

/**
 * Whether a poll that returned should still count as failing (#819).
 *
 * The poll answers 200 whenever it reached the mailbox, even if every message
 * then failed. With an expired AZURE_DEVOPS_PAT that was every message, for
 * days, while the poll looked healthy. A message failing on ZapDesk's side
 * (status 500 or above: DevOps unavailable, a comment that could not be added,
 * attachments that could not be listed) makes the poll a failure.
 *
 * A 4xx is the message's own problem, such as a sender with no project
 * mapping. It stays unread and fails on every poll, so counting it would hold
 * the alert on for one stray email.
 */
export function pollHadServerFailures(summary: {
  results: Array<{ result: { success: boolean; status?: number } }>;
}): boolean {
  return summary.results.some(({ result }) => !result.success && (result.status ?? 500) >= 500);
}

export function recordPollFailure(at: Date = new Date()): void {
  const r = record();
  r.lastCheckedAt = at.getTime();
  r.failingSince ??= at.getTime();
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * The poller's state. `disabled` when inbound email isn't configured; `ok`
 * after a successful poll in the last `STALE_AFTER_MS`; otherwise `failing`
 * when the latest polls ran but failed, or `stale` when none ran. Counted from
 * the app's start until the first poll, so a fresh start has time to be polled.
 */
export function pollHealth(configured: boolean, now: Date = new Date()): PollHealth {
  const r = record();
  const facts = {
    lastCheckedAt: iso(r.lastCheckedAt),
    lastSuccessAt: iso(r.lastSuccessAt),
    failingSince: iso(r.failingSince),
  };
  if (!configured) return { state: 'disabled', ...facts };
  const since = r.lastSuccessAt ?? r.startedAt;
  if (now.getTime() - since < STALE_AFTER_MS) return { state: 'ok', ...facts };
  return { state: r.failingSince !== null ? 'failing' : 'stale', ...facts };
}

/** Forget every poll and restart the clock; for tests. */
export function resetPollHealth(at: Date = new Date()): void {
  store[KEY] = {
    startedAt: at.getTime(),
    lastCheckedAt: null,
    lastSuccessAt: null,
    failingSince: null,
  };
}
