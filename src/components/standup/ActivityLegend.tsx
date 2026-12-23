import { ACTIVITY_WINDOW_MS, RECENT_ACTIVITY_WINDOW_MS } from '@/lib/activity-summary';
import {
  ACTIVITY_HIGHLIGHT_COLOR,
  PR_ACTIVITY_COLORS,
  RECENT_HIGHLIGHT_COLOR,
} from '@/lib/activity-colors';

const HOUR_MS = 60 * 60 * 1000;

/**
 * The legend's rows, built from the same windows and colours the board
 * highlights with (#586), so the legend can't disagree with the cards. The
 * purple row matches highlightRingColor, which rings a card purple when pull
 * request activity is among its reasons.
 */
export const ACTIVITY_LEGEND_ENTRIES = [
  {
    key: 'activity',
    color: ACTIVITY_HIGHLIGHT_COLOR,
    label: `Green: activity in the last ${ACTIVITY_WINDOW_MS / HOUR_MS} working hours`,
  },
  {
    key: 'recent',
    color: RECENT_HIGHLIGHT_COLOR,
    label: `Amber: older activity, within ${RECENT_ACTIVITY_WINDOW_MS / HOUR_MS} working hours`,
  },
  {
    key: 'pr',
    color: PR_ACTIVITY_COLORS.merged,
    label: 'Purple: pull request activity',
  },
] as const;

interface ActivityLegendProps {
  className?: string;
}

/**
 * Says what the green, amber and purple rings round Kanban cards mean (#684). Each
 * swatch is drawn as the same ring the cards wear, and carries its meaning in
 * words, so colour is never the only signal.
 */
export default function ActivityLegend({ className = '' }: ActivityLegendProps) {
  return (
    <ul
      className={`flex flex-wrap items-center gap-3 ${className}`}
      aria-label="Card activity highlights"
      data-testid="activity-legend"
    >
      {ACTIVITY_LEGEND_ENTRIES.map((entry) => (
        <li key={entry.key} className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
          <span
            className="inline-block h-3 w-3 rounded-sm"
            style={{ boxShadow: `0 0 0 2px ${entry.color}` }}
            aria-hidden="true"
          />
          {entry.label}
        </li>
      ))}
    </ul>
  );
}
