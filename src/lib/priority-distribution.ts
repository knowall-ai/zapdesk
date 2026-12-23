import type { Ticket, TicketPriority, TicketStatus } from '@/types';

/**
 * Open-ticket counts per priority for the reporting page (#217).
 *
 * "Open" means unsolved, the same statuses the stats route counts for the
 * Open Tickets card, so the two figures agree. Priorities arrive already
 * mapped from Microsoft.VSTS.Common.Priority (1 Urgent, 2 High, 3 Normal,
 * 4 Low); a ticket with no priority set is counted separately rather than
 * folded into Normal, so the chart does not overstate Normal.
 */

export const OPEN_STATUSES: readonly TicketStatus[] = ['New', 'Open', 'In Progress', 'Pending'];

/** Most to least urgent: the order the report lists them in. */
export const PRIORITY_ORDER: readonly TicketPriority[] = ['Urgent', 'High', 'Normal', 'Low'];

export interface PriorityDistributionRow {
  priority: TicketPriority;
  count: number;
  /** Whole-number share of the open tickets, 0 when there are none. */
  percent: number;
}

export interface PriorityDistribution {
  rows: PriorityDistributionRow[];
  /** Open tickets with no priority set. */
  unset: number;
  /** Every open ticket, including those with no priority. */
  total: number;
}

export function priorityDistribution(
  tickets: readonly Pick<Ticket, 'status' | 'priority'>[]
): PriorityDistribution {
  const counts = new Map<TicketPriority, number>(PRIORITY_ORDER.map((p) => [p, 0]));
  let unset = 0;
  let total = 0;

  for (const t of tickets) {
    if (!OPEN_STATUSES.includes(t.status)) continue;
    total++;
    if (t.priority && counts.has(t.priority)) {
      counts.set(t.priority, counts.get(t.priority)! + 1);
    } else {
      unset++;
    }
  }

  const rows = PRIORITY_ORDER.map((priority) => {
    const count = counts.get(priority)!;
    return { priority, count, percent: total > 0 ? Math.round((count / total) * 100) : 0 };
  });

  return { rows, unset, total };
}
