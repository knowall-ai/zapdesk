'use client';

import PriorityIndicator from '@/components/common/PriorityIndicator';
import type { PriorityDistribution } from '@/lib/priority-distribution';

interface PriorityDistributionChartProps {
  data: PriorityDistribution;
}

/**
 * Open tickets per priority (#217). Each row carries its count and share as
 * text, with the priority's icon, so the bar colour is never the only cue.
 */
export function PriorityDistributionChart({ data }: PriorityDistributionChartProps) {
  if (data.total === 0) {
    return (
      <div className="flex h-[160px] items-center justify-center">
        <p style={{ color: 'var(--text-muted)' }}>No open tickets</p>
      </div>
    );
  }

  return (
    <div>
      <ul className="space-y-3" aria-label="Open tickets by priority">
        {data.rows.map((row) => (
          <li key={row.priority}>
            <div className="mb-1 flex items-center justify-between text-sm">
              <span style={{ color: 'var(--text-secondary)' }}>
                <PriorityIndicator priority={row.priority} showLabel />
              </span>
              <span style={{ color: 'var(--text-primary)' }}>
                <span className="font-semibold">{row.count}</span>{' '}
                <span style={{ color: 'var(--text-muted)' }}>({row.percent}%)</span>
              </span>
            </div>
            {/* Decorative: the figures above say the same thing. */}
            <div
              aria-hidden="true"
              className="h-2 overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--surface-hover)' }}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${row.percent}%`,
                  backgroundColor: `var(--priority-${row.priority.toLowerCase()})`,
                }}
              />
            </div>
          </li>
        ))}
      </ul>
      {data.unset > 0 && (
        <p className="mt-3 text-xs" style={{ color: 'var(--text-muted)' }}>
          {data.unset} open {data.unset === 1 ? 'ticket has' : 'tickets have'} no priority set
        </p>
      )}
    </div>
  );
}
