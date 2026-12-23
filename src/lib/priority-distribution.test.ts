import { describe, it, expect } from 'vitest';
import { priorityDistribution } from './priority-distribution';
import type { TicketPriority, TicketStatus } from '@/types';

function t(status: TicketStatus, priority?: TicketPriority) {
  return { status, priority };
}

describe('priorityDistribution (#217)', () => {
  it('lists every priority, most urgent first, even when a count is zero', () => {
    const d = priorityDistribution([t('New', 'Low')]);
    expect(d.rows.map((r) => r.priority)).toEqual(['Urgent', 'High', 'Normal', 'Low']);
    expect(d.rows.map((r) => r.count)).toEqual([0, 0, 0, 1]);
  });

  it('counts only unsolved tickets, as the Open Tickets card does', () => {
    const d = priorityDistribution([
      t('New', 'Urgent'),
      t('Open', 'High'),
      t('In Progress', 'High'),
      t('Pending', 'Normal'),
      t('Resolved', 'Urgent'),
      t('Closed', 'Low'),
    ]);
    expect(d.total).toBe(4);
    expect(d.rows.map((r) => r.count)).toEqual([1, 2, 1, 0]);
  });

  it('keeps tickets with no priority apart rather than calling them Normal', () => {
    const d = priorityDistribution([t('New'), t('Open', 'Normal')]);
    expect(d.unset).toBe(1);
    expect(d.total).toBe(2);
    expect(d.rows.find((r) => r.priority === 'Normal')?.count).toBe(1);
  });

  it('gives each share as a whole percentage of all open tickets', () => {
    const d = priorityDistribution([
      t('New', 'Urgent'),
      t('New', 'High'),
      t('New', 'High'),
      t('New'),
    ]);
    expect(d.rows.map((r) => r.percent)).toEqual([25, 50, 0, 0]);
  });

  it('returns zeros, not NaN, when nothing is open', () => {
    const d = priorityDistribution([t('Closed', 'High')]);
    expect(d.total).toBe(0);
    expect(d.unset).toBe(0);
    expect(d.rows.every((r) => r.count === 0 && r.percent === 0)).toBe(true);
  });
});
