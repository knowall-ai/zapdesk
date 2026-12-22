import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  calculateAvgResolutionTime,
  calculateMemberStatus,
  calculateNeedsAttention,
  collectResponseTimes,
  estimateResponseTimeFromWorkload,
  findFirstResponseAt,
  formatResponseMinutes,
  getIntEnv,
  isInternalUser,
  summariseResponseTimes,
  teamThresholds,
} from './team-metrics';
import type { Ticket, TicketComment, TicketStatus } from '@/types';

const THRESHOLD_VARS = [
  'TEAM_THRESHOLD_NEEDS_ATTENTION_PENDING',
  'TEAM_THRESHOLD_NEEDS_ATTENTION_ASSIGNED',
  'TEAM_THRESHOLD_BEHIND_PENDING',
  'TEAM_THRESHOLD_BEHIND_ASSIGNED',
] as const;

const originals = new Map<string, string | undefined>();

beforeEach(() => {
  for (const v of THRESHOLD_VARS) {
    originals.set(v, process.env[v]);
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of THRESHOLD_VARS) {
    const was = originals.get(v);
    if (was === undefined) delete process.env[v];
    else process.env[v] = was;
  }
  vi.restoreAllMocks();
});

const hour = 1000 * 60 * 60;
const day = hour * 24;

describe('getIntEnv', () => {
  it('returns the default when unset', () => {
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(2);
  });

  it('reads a configured integer', () => {
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = '7';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(7);
  });

  it('treats blank and whitespace as unset', () => {
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = '   ';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(2);
  });

  // A NaN threshold makes every `>` comparison false, which would quietly
  // report the entire team as On Track however buried they are.
  it('falls back rather than yielding NaN for a malformed value', () => {
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = 'five';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(2);
  });

  it('accepts zero as a real value, not a missing one', () => {
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = '0';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(0);
  });

  // parseInt stops at the first non-digit, so these used to yield 2 and 1 --
  // a typo silently becoming a threshold nobody chose.
  it('rejects a value that is only partly a number', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of ['2abc', '1.5', '2 3', '0x10', '1e3', '+4']) {
      process.env.TEAM_THRESHOLD_BEHIND_PENDING = bad;
      expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2), bad).toBe(2);
    }
    expect(warn).toHaveBeenCalled();
  });

  // Ticket counts are never below zero, so a negative threshold makes every
  // comparison true and reports the whole team as Needs Attention.
  it('rejects a negative threshold', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = '-1';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(2);
  });

  it('tolerates surrounding whitespace on a valid value', () => {
    process.env.TEAM_THRESHOLD_BEHIND_PENDING = '  7  ';
    expect(getIntEnv('TEAM_THRESHOLD_BEHIND_PENDING', 2)).toBe(7);
  });
});

describe('teamThresholds', () => {
  it('uses the documented defaults', () => {
    expect(teamThresholds()).toEqual({
      needsAttentionPending: 5,
      needsAttentionAssigned: 15,
      behindPending: 2,
      behindAssigned: 10,
    });
  });

  // Read per call, not captured at import: otherwise changing one needs a
  // server restart, and tests cannot vary them at all.
  it('picks up a change without the module being reloaded', () => {
    expect(teamThresholds().behindAssigned).toBe(10);
    process.env.TEAM_THRESHOLD_BEHIND_ASSIGNED = '3';
    expect(teamThresholds().behindAssigned).toBe(3);
  });
});

describe('calculateMemberStatus', () => {
  const member = (pendingTickets: number, ticketsAssigned: number) => ({
    pendingTickets,
    ticketsAssigned,
  });

  it('is On Track for a light load', () => {
    expect(calculateMemberStatus(member(0, 0))).toBe('On Track');
    expect(calculateMemberStatus(member(2, 10))).toBe('On Track');
  });

  // Each band is a strict `>`, so sitting exactly on a threshold stays in the
  // calmer band. Worth pinning: an off-by-one here relabels the whole team.
  it('treats a value exactly on a threshold as the calmer band', () => {
    expect(calculateMemberStatus(member(2, 0))).toBe('On Track');
    expect(calculateMemberStatus(member(3, 0))).toBe('Behind');
    expect(calculateMemberStatus(member(0, 10))).toBe('On Track');
    expect(calculateMemberStatus(member(0, 11))).toBe('Behind');
    expect(calculateMemberStatus(member(5, 0))).toBe('Behind');
    expect(calculateMemberStatus(member(6, 0))).toBe('Needs Attention');
    expect(calculateMemberStatus(member(0, 15))).toBe('Behind');
    expect(calculateMemberStatus(member(0, 16))).toBe('Needs Attention');
  });

  it('escalates on either count alone', () => {
    expect(calculateMemberStatus(member(6, 0))).toBe('Needs Attention');
    expect(calculateMemberStatus(member(0, 16))).toBe('Needs Attention');
  });

  it('honours configured thresholds', () => {
    process.env.TEAM_THRESHOLD_BEHIND_ASSIGNED = '1';
    expect(calculateMemberStatus(member(0, 2))).toBe('Behind');
  });

  it('accepts thresholds passed in directly', () => {
    const strict = {
      needsAttentionPending: 1,
      needsAttentionAssigned: 2,
      behindPending: 0,
      behindAssigned: 1,
    };
    expect(calculateMemberStatus(member(0, 3), strict)).toBe('Needs Attention');
    expect(calculateMemberStatus(member(0, 0), strict)).toBe('On Track');
  });
});

describe('estimateResponseTimeFromWorkload', () => {
  it('bands by workload', () => {
    expect(estimateResponseTimeFromWorkload({ ticketsAssigned: 0 })).toBe('< 2 hours');
    expect(estimateResponseTimeFromWorkload({ ticketsAssigned: 5 })).toBe('< 2 hours');
    expect(estimateResponseTimeFromWorkload({ ticketsAssigned: 6 })).toBe('2-4 hours');
    expect(estimateResponseTimeFromWorkload({ ticketsAssigned: 10 })).toBe('2-4 hours');
    expect(estimateResponseTimeFromWorkload({ ticketsAssigned: 11 })).toBe('> 4 hours');
  });
});

// Response time (#179), all with fictional people and fixed clocks.
const created = new Date('2026-03-02T09:00:00Z');
const at = (minutesAfter: number) => new Date(created.getTime() + minutesAfter * 60 * 1000);
const alex = { id: 'id-alex', displayName: 'Alex Morgan', email: 'alex.morgan@example.com' };
const sam = { id: 'id-sam', displayName: 'Sam Taylor', email: 'sam.taylor@contoso.example.com' };

const comment = (
  author: TicketComment['author'],
  minutesAfter: number,
  isInternal = false
): TicketComment => ({
  id: minutesAfter,
  author,
  content: 'Fictional comment',
  createdAt: at(minutesAfter),
  isInternal,
});

const responseTicket = (over: Partial<Ticket> = {}): Ticket =>
  ({
    id: 1,
    workItemId: 1,
    project: 'Contoso',
    createdAt: created,
    requester: { id: 'id-sam', displayName: 'Sam Taylor', email: 'sam.taylor@contoso.example.com' },
    assignee: alex,
    ...over,
  }) as unknown as Ticket;

describe('findFirstResponseAt', () => {
  it('takes the earliest public comment by someone other than the requester', () => {
    const comments = [comment(alex, 90), comment(alex, 30), comment(sam, 5)];
    expect(findFirstResponseAt(responseTicket(), comments)).toEqual(at(30));
  });

  it('ignores the requester, matching email case-insensitively', () => {
    const shouting = { ...sam, email: 'SAM.TAYLOR@CONTOSO.EXAMPLE.COM' };
    expect(findFirstResponseAt(responseTicket(), [comment(shouting, 10)])).toBeUndefined();
  });

  it('falls back to identity id when an email is missing', () => {
    const samNoEmail = { ...sam, email: '' };
    expect(findFirstResponseAt(responseTicket(), [comment(samNoEmail, 10)])).toBeUndefined();
    const alexNoEmail = { ...alex, email: '' };
    expect(findFirstResponseAt(responseTicket(), [comment(alexNoEmail, 10)])).toEqual(at(10));
  });

  it('ignores internal notes, which the customer never sees', () => {
    const comments = [comment(alex, 10, true), comment(alex, 60)];
    expect(findFirstResponseAt(responseTicket(), comments)).toEqual(at(60));
  });

  it('ignores comments dated before the ticket was created', () => {
    expect(findFirstResponseAt(responseTicket(), [comment(alex, -5)])).toBeUndefined();
  });

  it('returns undefined when nobody has replied', () => {
    expect(findFirstResponseAt(responseTicket(), [])).toBeUndefined();
  });

  it('prefers a first-response date recorded on the work item', () => {
    const ticket = responseTicket({ firstResponseAt: at(15) });
    expect(findFirstResponseAt(ticket, [comment(alex, 5)])).toEqual(at(15));
  });
});

describe('collectResponseTimes', () => {
  const byAssignee = (t: Ticket) => t.assignee?.email;
  const minutes = (n: number) => n * 60 * 1000;

  it('tallies response times per member and counts tickets with no reply', async () => {
    const replied = responseTicket({ id: 1 });
    const silent = responseTicket({ id: 2 });
    const read = vi.fn(async (t: Ticket) => ({
      comments: t.id === 1 ? [comment(alex, 45)] : [comment(sam, 3)],
      complete: true,
    }));

    const tallies = await collectResponseTimes([replied, silent], byAssignee, read, 10);

    expect(tallies.get(alex.email)).toEqual({ timesMs: [minutes(45)], awaiting: 1, unmeasured: 0 });
  });

  it('uses a recorded first-response date without reading comments', async () => {
    const read = vi.fn();
    const tallies = await collectResponseTimes(
      [responseTicket({ firstResponseAt: at(20) })],
      byAssignee,
      read,
      10
    );
    expect(read).not.toHaveBeenCalled();
    expect(tallies.get(alex.email)?.timesMs).toEqual([minutes(20)]);
  });

  it('reads only the most recently created tickets, up to the limit', async () => {
    const older = responseTicket({ id: 1, createdAt: new Date('2026-01-05T09:00:00Z') });
    const newer = responseTicket({ id: 2 });
    const read = vi.fn(async () => ({ comments: [comment(alex, 10)], complete: true }));

    const tallies = await collectResponseTimes([older, newer], byAssignee, read, 1);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(newer);
    expect(tallies.get(alex.email)).toEqual({ timesMs: [minutes(10)], awaiting: 0, unmeasured: 1 });
  });

  it('counts failed and partial reads as unmeasured, not as no reply', async () => {
    const failing = responseTicket({ id: 1 });
    const partial = responseTicket({ id: 2 });
    const read = vi.fn(async (t: Ticket) => {
      if (t.id === 1) throw new Error('DevOps unavailable');
      return { comments: [comment(alex, 10)], complete: false };
    });

    const tallies = await collectResponseTimes([failing, partial], byAssignee, read, 10);

    expect(tallies.get(alex.email)).toEqual({ timesMs: [], awaiting: 0, unmeasured: 2 });
  });

  it('skips tickets without a key', async () => {
    const read = vi.fn();
    const tallies = await collectResponseTimes(
      [responseTicket({ assignee: undefined })],
      byAssignee,
      read,
      10
    );
    expect(read).not.toHaveBeenCalled();
    expect(tallies.size).toBe(0);
  });
});

describe('summariseResponseTimes', () => {
  const hours = (n: number) => n * hour;

  it('averages measured tickets and reports those awaiting a reply separately', () => {
    const summary = summariseResponseTimes(
      { timesMs: [hours(1), hours(3)], awaiting: 2, unmeasured: 1 },
      { ticketsAssigned: 20 }
    );
    expect(summary).toEqual({
      avgResponseTime: '2h',
      avgResponseMinutes: 120,
      respondedTickets: 2,
      awaitingFirstResponse: 2,
      estimated: false,
    });
  });

  it('falls back to the workload estimate when nothing could be measured', () => {
    const summary = summariseResponseTimes(
      { timesMs: [], awaiting: 0, unmeasured: 3 },
      { ticketsAssigned: 11 }
    );
    expect(summary.avgResponseTime).toBe('> 4 hours');
    expect(summary.estimated).toBe(true);
    expect(summary.avgResponseMinutes).toBeUndefined();
  });

  it('shows "-" when every ticket was read and none has a reply yet', () => {
    const summary = summariseResponseTimes(
      { timesMs: [], awaiting: 4, unmeasured: 0 },
      { ticketsAssigned: 4 }
    );
    expect(summary).toMatchObject({ avgResponseTime: '-', awaitingFirstResponse: 4 });
    expect(summary.estimated).toBe(false);
  });

  it('shows "-" for a member with no tickets', () => {
    expect(summariseResponseTimes(undefined, { ticketsAssigned: 0 }).avgResponseTime).toBe('-');
  });
});

describe('formatResponseMinutes', () => {
  it('renders at the largest unit that fits', () => {
    expect(formatResponseMinutes(0.5)).toBe('< 1m');
    expect(formatResponseMinutes(45)).toBe('45m');
    expect(formatResponseMinutes(150)).toBe('3h');
    expect(formatResponseMinutes(2 * 24 * 60)).toBe('2d');
    expect(formatResponseMinutes(14 * 24 * 60)).toBe('2w');
  });
});

describe('calculateAvgResolutionTime', () => {
  it('reports no data distinctly from zero', () => {
    expect(calculateAvgResolutionTime(undefined)).toBe('-');
    expect(calculateAvgResolutionTime([])).toBe('-');
    expect(calculateAvgResolutionTime([0])).toBe('< 1h');
  });

  it('renders at the coarsest useful unit', () => {
    expect(calculateAvgResolutionTime([30 * 60 * 1000])).toBe('< 1h');
    expect(calculateAvgResolutionTime([3 * hour])).toBe('3h');
    expect(calculateAvgResolutionTime([2 * day])).toBe('2d');
    expect(calculateAvgResolutionTime([14 * day])).toBe('2w');
  });

  it('averages rather than taking the first or last', () => {
    expect(calculateAvgResolutionTime([1 * hour, 5 * hour])).toBe('3h');
  });
});

describe('calculateNeedsAttention', () => {
  const now = new Date('2026-09-15T12:00:00Z');
  const daysAgo = (n: number) => new Date(now.getTime() - n * day);

  const ticket = (over: Partial<Ticket> & { status: TicketStatus }): Ticket =>
    ({
      id: '1',
      title: 't',
      status: over.status,
      createdAt: daysAgo(30),
      updatedAt: over.updatedAt ?? now,
      assignee: over.assignee,
    }) as unknown as Ticket;

  it('counts unassigned new and open work', () => {
    expect(calculateNeedsAttention([ticket({ status: 'New' })], now)).toBe(1);
    expect(calculateNeedsAttention([ticket({ status: 'Open' })], now)).toBe(1);
  });

  it('ignores unassigned work that is already resolved or closed', () => {
    expect(calculateNeedsAttention([ticket({ status: 'Resolved' })], now)).toBe(0);
    expect(calculateNeedsAttention([ticket({ status: 'Closed' })], now)).toBe(0);
  });

  it('ignores assigned work that is moving', () => {
    const assigned = { email: 'a@example.test' } as Ticket['assignee'];
    expect(
      calculateNeedsAttention([ticket({ status: 'In Progress', assignee: assigned })], now)
    ).toBe(0);
  });

  it('counts assigned work that has gone stale', () => {
    const assigned = { email: 'a@example.test' } as Ticket['assignee'];
    const stale = ticket({ status: 'In Progress', assignee: assigned, updatedAt: daysAgo(4) });
    expect(calculateNeedsAttention([stale], now)).toBe(1);
  });

  it('does not count a ticket that is exactly at the staleness boundary', () => {
    const assigned = { email: 'a@example.test' } as Ticket['assignee'];
    const boundary = ticket({ status: 'Open', assignee: assigned, updatedAt: daysAgo(3) });
    expect(calculateNeedsAttention([boundary], now)).toBe(0);
  });

  // An unassigned stale ticket satisfies both rules; it is one ticket needing
  // attention, not two.
  it('counts a ticket once even when it is both unassigned and stale', () => {
    const both = ticket({ status: 'Open', updatedAt: daysAgo(10) });
    expect(calculateNeedsAttention([both], now)).toBe(1);
  });

  it('is zero for an empty list', () => {
    expect(calculateNeedsAttention([], now)).toBe(0);
  });
});

describe('isInternalUser', () => {
  it('accepts a colleague on the same domain', () => {
    expect(isInternalUser('ben@example.test', 'example.test')).toBe(true);
  });

  it('is case-insensitive on both sides', () => {
    expect(isInternalUser('Ben@Example.TEST', 'example.test')).toBe(true);
    expect(isInternalUser('ben@example.test', 'Example.test')).toBe(true);
  });

  it('rejects an outside domain', () => {
    expect(isInternalUser('customer@example.com', 'example.test')).toBe(false);
  });

  // Exact match, not a suffix: otherwise anyone who registers a domain ending
  // in the internal one is treated as staff.
  it('rejects a lookalike domain that merely ends with the internal one', () => {
    expect(isInternalUser('attacker@evil-example.test', 'example.test')).toBe(false);
    expect(isInternalUser('attacker@mail.example.test', 'example.test')).toBe(false);
  });

  it('rejects missing or malformed input', () => {
    expect(isInternalUser('', 'example.test')).toBe(false);
    expect(isInternalUser('ben@example.test', '')).toBe(false);
    expect(isInternalUser('not-an-email', 'example.test')).toBe(false);
  });

  // Splitting on the first `@` and trusting the remainder let both of these
  // count as colleagues, putting malformed external records on the team list.
  it('rejects an address with no local part', () => {
    expect(isInternalUser('@example.test', 'example.test')).toBe(false);
  });

  it('rejects an address carrying a second @', () => {
    expect(isInternalUser('user@example.test@evil.example', 'example.test')).toBe(false);
    expect(isInternalUser('user@evil.example@example.test', 'example.test')).toBe(false);
  });

  it('rejects an address with no domain part', () => {
    expect(isInternalUser('ben@', 'example.test')).toBe(false);
  });

  it('tolerates surrounding whitespace', () => {
    expect(isInternalUser('ben@ example.test ', ' example.test ')).toBe(true);
  });
});
