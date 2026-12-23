/**
 * Pure metric helpers behind `/api/devops/team`.
 *
 * These were private to the route handler, which made them reachable only
 * through an authenticated request against live Azure DevOps — so the
 * thresholds that decide whether someone is "Behind" had no test at all
 * (#177). Nothing here touches the network or the session; the route still
 * owns fetching and shaping, and calls into this module for the arithmetic.
 */

import type { TeamMember, TeamMemberStatus, Ticket, TicketComment } from '@/types';

/** Days without an update after which an open ticket is deemed to need attention. */
const STALE_TICKET_DAYS = 3;

/**
 * Read a non-negative integer from the environment, falling back when it is
 * unset or not one.
 *
 * The whole string must be an integer. `parseInt` stops at the first
 * non-digit, so `"2abc"` used to yield 2 and `"1.5"` yielded 1 -- a typo
 * silently became a threshold nobody chose.
 *
 * Negatives are rejected outright. Ticket counts are never below zero, so a
 * negative threshold makes every `>` comparison true and reports the entire
 * team as "Needs Attention".
 *
 * There is deliberately no upper cap: an implausibly large threshold is a
 * legitimate way to switch an escalation band off, and is visible in the
 * config rather than silent.
 */
export function getIntEnv(envName: string, defaultValue: number): number {
  const raw = process.env[envName]?.trim();
  if (!raw) return defaultValue;
  if (!/^\d+$/.test(raw)) {
    console.warn(
      `[Team] ${envName} must be a non-negative integer (got "${raw}") -- using ${defaultValue}.`
    );
    return defaultValue;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : defaultValue;
}

/** Workload thresholds, all overridable per deployment. */
export interface TeamThresholds {
  needsAttentionPending: number;
  needsAttentionAssigned: number;
  behindPending: number;
  behindAssigned: number;
}

/**
 * Current thresholds, read from the environment on each call.
 *
 * Deliberately not captured once at module load: that pinned the values to
 * whenever the module happened to be first imported, so changing one meant
 * restarting the server, and left tests no way to vary them.
 */
export function teamThresholds(): TeamThresholds {
  return {
    needsAttentionPending: getIntEnv('TEAM_THRESHOLD_NEEDS_ATTENTION_PENDING', 5),
    needsAttentionAssigned: getIntEnv('TEAM_THRESHOLD_NEEDS_ATTENTION_ASSIGNED', 15),
    behindPending: getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2),
    behindAssigned: getIntEnv('TEAM_THRESHOLD_BEHIND_ASSIGNED', 10),
  };
}

/**
 * Where a member sits against the workload thresholds.
 *
 * Each band is an `>` comparison, so a member exactly on a threshold is still
 * in the calmer band.
 */
export function calculateMemberStatus(
  member: Pick<TeamMember, 'pendingTickets' | 'ticketsAssigned'>,
  thresholds: TeamThresholds = teamThresholds()
): TeamMemberStatus {
  if (
    member.pendingTickets > thresholds.needsAttentionPending ||
    member.ticketsAssigned > thresholds.needsAttentionAssigned
  ) {
    return 'Needs Attention';
  }
  if (
    member.pendingTickets > thresholds.behindPending ||
    member.ticketsAssigned > thresholds.behindAssigned
  ) {
    return 'Behind';
  }
  return 'On Track';
}

/**
 * Rough response time, banded by how much work someone is carrying.
 *
 * An estimate from workload, not a measurement. Only used as the fallback
 * when none of a member's tickets could be measured (#179): their comments
 * could not be read, or lay beyond the per-request sample.
 */
export function estimateResponseTimeFromWorkload(
  member: Pick<TeamMember, 'ticketsAssigned'>
): string {
  if (member.ticketsAssigned > 10) return '> 4 hours';
  if (member.ticketsAssigned > 5) return '2-4 hours';
  return '< 2 hours';
}

/**
 * How many tickets per request may have their comments read to measure
 * response time (#179). Each read is a few DevOps calls, so this is what keeps
 * the Team page's load bounded; the most recently created tickets go first.
 * `0` turns measurement off and every member falls back to the estimate.
 */
export function responseTimeSampleLimit(): number {
  return getIntEnv('TEAM_RESPONSE_TIME_SAMPLE', 50);
}

/** Comment reads in flight at once while measuring response times. */
const RESPONSE_TIME_CONCURRENCY = 10;

/**
 * When a ticket first got a response (#179).
 *
 * A first response is the earliest comment that is
 *  - public: not an `[Internal Note]`, which the customer never sees;
 *  - by someone other than the requester: the customer chasing their own
 *    ticket is not a response. Compared on email (case-insensitive), or on
 *    identity id when either side has no email;
 *  - made at or after the ticket was created.
 *
 * A first-response date recorded on the work item itself
 * (`Ticket.firstResponseAt`, read from `Custom.FirstResponseDate` and the
 * like) wins over the comments, since someone chose to record it.
 *
 * Returns `undefined` when no comment qualifies: the ticket has had no reply.
 */
export function findFirstResponseAt(
  ticket: Pick<Ticket, 'createdAt' | 'requester' | 'firstResponseAt'>,
  comments: readonly TicketComment[]
): Date | undefined {
  if (ticket.firstResponseAt) return ticket.firstResponseAt;

  const requesterEmail = ticket.requester?.email?.trim().toLowerCase() ?? '';
  const requesterId = ticket.requester?.id ?? '';
  const isRequester = (author: TicketComment['author']): boolean => {
    const authorEmail = author?.email?.trim().toLowerCase() ?? '';
    if (authorEmail && requesterEmail) return authorEmail === requesterEmail;
    return !!requesterId && author?.id === requesterId;
  };

  let first: Date | undefined;
  for (const comment of comments) {
    if (comment.isInternal) continue;
    if (isRequester(comment.author)) continue;
    const at = comment.createdAt;
    if (isNaN(at.getTime()) || at < ticket.createdAt) continue;
    if (!first || at < first) first = at;
  }
  return first;
}

/** One member's response-time sample (#179). */
export interface ResponseTimeTally {
  /** Creation-to-first-response durations of the tickets that have had one. */
  timesMs: number[];
  /** Tickets read in full that have had no response yet. */
  awaiting: number;
  /** Tickets not measured: outside the sample, or their comments could not be read in full. */
  unmeasured: number;
}

/**
 * Measure first-response times for `tickets`, tallied by `keyOf` (the
 * assignee, for the Team page). Tickets without a key are skipped.
 *
 * Tickets with a recorded first-response date need no read. Of the rest, only
 * the `limit` most recently created are read, `RESPONSE_TIME_CONCURRENCY` at a
 * time; any beyond the limit, and any whose read fails or returns only part of
 * the comments (the earliest reply could be on a page not fetched), count as
 * unmeasured rather than as "no reply".
 */
export async function collectResponseTimes(
  tickets: readonly Ticket[],
  keyOf: (ticket: Ticket) => string | undefined,
  readComments: (ticket: Ticket) => Promise<{ comments: TicketComment[]; complete: boolean }>,
  limit: number = responseTimeSampleLimit()
): Promise<Map<string, ResponseTimeTally>> {
  const tallies = new Map<string, ResponseTimeTally>();
  const tallyFor = (key: string): ResponseTimeTally => {
    let tally = tallies.get(key);
    if (!tally) {
      tally = { timesMs: [], awaiting: 0, unmeasured: 0 };
      tallies.set(key, tally);
    }
    return tally;
  };
  const record = (ticket: Ticket, key: string, respondedAt: Date | undefined) => {
    const tally = tallyFor(key);
    if (respondedAt) tally.timesMs.push(respondedAt.getTime() - ticket.createdAt.getTime());
    else tally.awaiting++;
  };

  const toRead: { ticket: Ticket; key: string }[] = [];
  for (const ticket of tickets) {
    const key = keyOf(ticket);
    if (!key) continue;
    if (ticket.firstResponseAt) record(ticket, key, ticket.firstResponseAt);
    else toRead.push({ ticket, key });
  }

  toRead.sort((a, b) => b.ticket.createdAt.getTime() - a.ticket.createdAt.getTime());
  const sampled = toRead.slice(0, Math.max(0, limit));
  for (const { key } of toRead.slice(sampled.length)) tallyFor(key).unmeasured++;

  for (let i = 0; i < sampled.length; i += RESPONSE_TIME_CONCURRENCY) {
    await Promise.all(
      sampled.slice(i, i + RESPONSE_TIME_CONCURRENCY).map(async ({ ticket, key }) => {
        try {
          const { comments, complete } = await readComments(ticket);
          const respondedAt = findFirstResponseAt(ticket, comments);
          // A partial read can still prove a reply happened, but not that it
          // was the first one, nor that there was none.
          if (complete) record(ticket, key, respondedAt);
          else tallyFor(key).unmeasured++;
        } catch {
          tallyFor(key).unmeasured++;
        }
      })
    );
  }

  return tallies;
}

/**
 * Mean first-response time of a member's tickets, for the Team page (#179).
 *
 * - Some tickets measured: their mean, as `"< 1m"`, `"45m"`, `"3h"`, `"2d"` or
 *   `"1w"`. Tickets with no reply yet are left out of the mean and counted in
 *   `awaitingFirstResponse` instead.
 * - None measured, but some could not be: the workload estimate, flagged
 *   `estimated`.
 * - Otherwise `"-"`: nothing to average (no tickets, or none replied to yet).
 */
export function summariseResponseTimes(
  tally: ResponseTimeTally | undefined,
  member: Pick<TeamMember, 'ticketsAssigned'>
): {
  avgResponseTime: string;
  avgResponseMinutes?: number;
  respondedTickets: number;
  awaitingFirstResponse: number;
  estimated: boolean;
} {
  const times = tally?.timesMs ?? [];
  const awaiting = tally?.awaiting ?? 0;
  if (times.length > 0) {
    const avgMinutes = times.reduce((sum, t) => sum + t, 0) / times.length / (1000 * 60);
    return {
      avgResponseTime: formatResponseMinutes(avgMinutes),
      avgResponseMinutes: Math.round(avgMinutes),
      respondedTickets: times.length,
      awaitingFirstResponse: awaiting,
      estimated: false,
    };
  }
  if ((tally?.unmeasured ?? 0) > 0) {
    return {
      avgResponseTime: estimateResponseTimeFromWorkload(member),
      respondedTickets: 0,
      awaitingFirstResponse: awaiting,
      estimated: true,
    };
  }
  return {
    avgResponseTime: '-',
    respondedTickets: 0,
    awaitingFirstResponse: awaiting,
    estimated: false,
  };
}

/** Minutes in the largest unit that fits; replies are often within the hour. */
export function formatResponseMinutes(minutes: number): string {
  const hours = minutes / 60;
  const days = hours / 24;
  if (days >= 7) return `${Math.round(days / 7)}w`;
  if (days >= 1) return `${Math.round(days)}d`;
  if (hours >= 1) return `${Math.round(hours)}h`;
  if (minutes >= 1) return `${Math.round(minutes)}m`;
  return '< 1m';
}

/**
 * Mean of the given resolution durations, rendered at the coarsest unit that
 * still says something useful.
 *
 * Returns `-` for no data, which is distinct from a genuine zero.
 */
export function calculateAvgResolutionTime(
  resolutionTimesMs: readonly number[] | undefined
): string {
  if (!resolutionTimesMs || resolutionTimesMs.length === 0) return '-';

  const avgMs = resolutionTimesMs.reduce((sum, t) => sum + t, 0) / resolutionTimesMs.length;
  const avgHours = avgMs / (1000 * 60 * 60);
  const avgDays = avgHours / 24;

  if (avgDays >= 7) return `${Math.round(avgDays / 7)}w`;
  if (avgDays >= 1) return `${Math.round(avgDays)}d`;
  if (avgHours >= 1) return `${Math.round(avgHours)}h`;
  return '< 1h';
}

/**
 * Count of tickets the team should look at: unassigned new work, and anything
 * still open that has not moved in `STALE_TICKET_DAYS`.
 *
 * @param now Injectable clock, so the staleness boundary is testable.
 */
export function calculateNeedsAttention(
  tickets: readonly Ticket[],
  now: Date = new Date()
): number {
  const staleBefore = new Date(now);
  staleBefore.setDate(staleBefore.getDate() - STALE_TICKET_DAYS);

  return tickets.filter((t) => {
    if (!t.assignee && (t.status === 'New' || t.status === 'Open')) return true;
    return (
      t.updatedAt < staleBefore &&
      (t.status === 'Open' || t.status === 'In Progress' || t.status === 'Pending')
    );
  }).length;
}

/**
 * True when `email` sits in `internalDomain`.
 *
 * The domain is taken from the signed-in user, which is how the team list
 * stays to colleagues rather than every customer who has ever been assigned a
 * ticket. Comparison is exact: a subdomain is a different organisation, and
 * suffix matching would let `evil-example.test` in.
 */
export function isInternalUser(email: string, internalDomain: string): boolean {
  if (!email || !internalDomain) return false;

  // Exactly one `@`, with something either side. Splitting on the first `@`
  // and trusting the remainder let `@example.test` through with an empty local
  // part, and read `user@example.test@evil.example` as belonging to example.test.
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;

  const memberDomain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (!memberDomain) return false;

  return memberDomain === internalDomain.trim().toLowerCase();
}
