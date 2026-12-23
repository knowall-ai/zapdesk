'use client';

import { SlidersHorizontal } from 'lucide-react';
import {
  DEFAULT_VIEW_IDS,
  FALLBACK_VIEW,
  isDefaultViewId,
  saveDefaultView,
  useDefaultView,
  type DefaultViewId,
} from '@/lib/default-view';
import { saveCommentOrder, useCommentOrder, type CommentOrder } from '@/lib/comment-order';

// The names the sidebar shows for each view. A Record, so adding a view to
// DEFAULT_VIEW_IDS fails the type check until it has a name here too.
const VIEW_NAMES: Record<DefaultViewId, string> = {
  'your-active': 'Your active tickets',
  unassigned: 'Unassigned tickets',
  'all-active': 'All open tickets',
  'recently-updated': 'Recently updated tickets',
  'created-today': 'Created today',
  pending: 'Pending tickets',
  'recently-solved': 'Recently solved tickets',
  closed: 'Closed tickets',
};

const selectClass = 'mt-1 w-full max-w-sm rounded-md px-3 py-2 text-sm';
const selectStyle = {
  backgroundColor: 'var(--surface)',
  border: '1px solid var(--border)',
  color: 'var(--text-primary)',
};

/**
 * Personal preferences (#126), gathered in one place. Each is the same choice
 * made elsewhere (the star next to a sidebar view, the order button on a
 * ticket's conversation) and kept where that choice is already kept, in this
 * browser, so changing it here or there shows in both.
 */
export default function PreferencesSettings() {
  const defaultView = useDefaultView();
  const commentOrder = useCommentOrder();

  return (
    <section
      aria-labelledby="preferences-heading"
      className="rounded-lg p-5"
      style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
    >
      <div className="mb-4 flex items-center gap-2">
        <SlidersHorizontal size={18} style={{ color: 'var(--color-brand)' }} />
        <h2
          id="preferences-heading"
          className="text-lg font-semibold"
          style={{ color: 'var(--text-primary)' }}
        >
          Preferences
        </h2>
      </div>
      <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
        Kept in this browser.
      </p>

      <div className="space-y-4">
        <label className="block text-sm" style={{ color: 'var(--text-secondary)' }}>
          Tickets page opens on
          <select
            className={selectClass}
            style={selectStyle}
            value={defaultView ?? ''}
            onChange={(e) =>
              saveDefaultView(isDefaultViewId(e.target.value) ? e.target.value : null)
            }
          >
            {/* No saved choice: the Tickets page opens on its usual view */}
            <option value="">Default ({VIEW_NAMES[FALLBACK_VIEW]})</option>
            {DEFAULT_VIEW_IDS.map((id) => (
              <option key={id} value={id}>
                {VIEW_NAMES[id]}
              </option>
            ))}
          </select>
        </label>

        <label className="block text-sm" style={{ color: 'var(--text-secondary)' }}>
          Ticket conversations
          <select
            className={selectClass}
            style={selectStyle}
            value={commentOrder}
            onChange={(e) => saveCommentOrder(e.target.value as CommentOrder)}
          >
            <option value="oldest">Oldest first</option>
            <option value="newest">Newest first</option>
          </select>
        </label>
      </div>
    </section>
  );
}
