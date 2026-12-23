/**
 * The Kanban board's "last 24 working hours" summary: per project or per person, how
 * many pull requests were opened, pushed to and merged, and how many work
 * items were created, updated and closed — plus which cards to highlight.
 *
 * Pure functions, so the counting rules are tested without a board.
 */
import type { PullRequestActivity, StandupColumn } from '@/types';

export const ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The wider, quieter tier (#586): a card whose last activity is older than the
 * 24-working-hour window but inside the last 72 working hours is ringed amber,
 * so "moved this week" reads differently from "moved since yesterday".
 */
export const RECENT_ACTIVITY_WINDOW_MS = 72 * 60 * 60 * 1000;

/** The furthest back the API will accept a window start, to bound its fan-out. */
export const MAX_ACTIVITY_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where a 24-working-hour window ending at `now` starts, in local time.
 *
 * Weekend time doesn't count towards the 24 hours, though anything that
 * happened at the weekend still falls inside the window. So Monday 10:23 looks
 * back to Friday 10:23, and Saturday or Sunday covers the whole of Friday.
 * Bank holidays are not known about and count as working days.
 */
export function activityWindowStart(now: Date, windowMs = ACTIVITY_WINDOW_MS): Date {
  let remaining = windowMs;
  let cursor = now;
  while (remaining > 0) {
    // The day the time just before the cursor falls on; at midnight that's
    // the previous day, which is the one being walked back through.
    const justBefore = new Date(cursor.getTime() - 1);
    const dayStart = new Date(
      justBefore.getFullYear(),
      justBefore.getMonth(),
      justBefore.getDate()
    );
    const weekday = justBefore.getDay();
    if (weekday !== 0 && weekday !== 6) {
      const span = cursor.getTime() - dayStart.getTime();
      if (span >= remaining) return new Date(cursor.getTime() - remaining);
      remaining -= span;
    }
    cursor = dayStart;
  }
  return cursor;
}

export type ItemActivityKind = 'created' | 'updated' | 'closed';

/** Why a card is highlighted: its own activity, or a linked pull request's. */
export type HighlightReason = ItemActivityKind | 'pr';

export interface GroupActivitySummary {
  pullRequests: Record<'created' | 'updated' | 'merged', number>;
  items: Record<ItemActivityKind, number>;
  /** Work item id -> why it's highlighted. Only cards in this group. */
  highlights: Map<number, HighlightReason[]>;
  /**
   * Cards in this group with item activity in the 72-working-hour window but
   * nothing in the 24-hour one (#586). Never overlaps `highlights`, and is not
   * counted in `items`, which stay the 24-hour figures.
   */
  recent: Set<number>;
}

/**
 * What happened to a work item since `since`.
 *
 * `created` and `closed` can both hold for an item opened and finished inside
 * the window. `updated` is only for changes that were neither, so the three
 * numbers don't double-count a plain edit.
 *
 * "Closed" is read from the board: a card in a Completed-category column whose
 * last change is inside the window. Closing is a change, so this holds unless
 * the item was edited again after closing — rare, and then it still counts.
 */
export function itemActivity(
  item: { createdAt: string; updatedAt: string },
  inCompletedColumn: boolean,
  since: number
): ItemActivityKind[] {
  const kinds: ItemActivityKind[] = [];
  const created = Date.parse(item.createdAt) >= since;
  const changed = Date.parse(item.updatedAt) >= since;
  if (created) kinds.push('created');
  if (changed && inCompletedColumn) kinds.push('closed');
  if (changed && kinds.length === 0) kinds.push('updated');
  return kinds;
}

/**
 * The pull requests that belong to a board group.
 *
 * By person, an author matches on name, ignoring case, or on email address
 * (`groupEmails`: the addresses of the people on that group's cards), so a
 * name written differently in DevOps and GitHub still lands with its person
 * (#483). Unassigned gets none.
 */
export function pullRequestsForGroup(
  pullRequests: PullRequestActivity[],
  groupBy: 'project' | 'person',
  groupName: string,
  groupEmails: ReadonlySet<string> = new Set()
): PullRequestActivity[] {
  if (groupBy === 'project') {
    const name = groupName.toLowerCase();
    return pullRequests.filter((pr) => pr.project.toLowerCase() === name);
  }
  if (groupName === 'Unassigned') return [];
  const name = groupName.trim().toLowerCase();
  return pullRequests.filter((pr) => {
    // Only this, the person view, reads the author, so a pull request that
    // came without one took /kanban?groupBy=person down while the project
    // view stayed up (#792). Such a pull request belongs to nobody.
    const author = pr.author;
    if (!author) return false;
    const authorEmail = typeof author.email === 'string' ? author.email.trim().toLowerCase() : '';
    const authorName =
      typeof author.displayName === 'string' ? author.displayName.trim().toLowerCase() : '';
    return (!!authorName && authorName === name) || (!!authorEmail && groupEmails.has(authorEmail));
  });
}

const plural = (n: number) => `${n} work item${n === 1 ? '' : 's'}`;

/**
 * The Highlight toggle's tooltip, which doubles as the legend for the ring
 * colours: green (purple with a pull request) for the 24-hour window, amber for
 * older activity inside 72 working hours (#586).
 */
export function highlightToggleTooltip(highlighted: number, recent: number): string {
  const parts: string[] = [];
  if (highlighted > 0) parts.push(`${plural(highlighted)} with activity in this window`);
  if (recent > 0)
    parts.push(`${plural(recent)} in amber, with activity in the last 72 working hours`);
  return `Highlight ${parts.join(', and ')}`;
}

/** The email addresses of the people on a group's cards, in lower case. */
export function assigneeEmails(columns: StandupColumn[]): Set<string> {
  const emails = new Set<string>();
  for (const column of columns) {
    for (const item of column.items) {
      const email = item.assignee?.email;
      if (typeof email !== 'string') continue;
      const normalised = email.trim().toLowerCase();
      if (normalised) emails.add(normalised);
    }
  }
  return emails;
}

export function summariseGroupActivity(
  columns: StandupColumn[],
  pullRequests: PullRequestActivity[],
  since: number,
  /** Start of the 72-working-hour window, epoch ms; omit for no amber tier. */
  recentSince?: number
): GroupActivitySummary {
  const summary: GroupActivitySummary = {
    pullRequests: { created: 0, updated: 0, merged: 0 },
    items: { created: 0, updated: 0, closed: 0 },
    highlights: new Map(),
    recent: new Set(),
  };

  const cardIds = new Set<number>();
  // GitHub issue cards, by the `owner/repo#123` they carry as `sourceRef`.
  // A closing reference names that, not the negated global id a card is keyed
  // by, so the two sources need two lookups (#583).
  const cardsByRef = new Map<string, number>();
  for (const column of columns) {
    const inCompletedColumn = column.category === 'Completed';
    for (const item of column.items) {
      cardIds.add(item.id);
      if (item.sourceRef) cardsByRef.set(item.sourceRef.toLowerCase(), item.id);
      const kinds = itemActivity(item, inCompletedColumn, since);
      for (const kind of kinds) summary.items[kind]++;
      if (kinds.length > 0) summary.highlights.set(item.id, [...kinds]);
      else if (
        recentSince !== undefined &&
        // Every column, To Do and Active included. The amber tier used to skip
        // them because a card there wore no ring, so lighting it up would have
        // dimmed the board for nothing -- but the 24-hour tier above never had
        // that guard, which is how `Highlight (n)` came to count cards the
        // board marked in no way at all (#659). Those two columns now ring
        // like the rest, so one rule covers both tiers.
        itemActivity(item, inCompletedColumn, recentSince).length > 0
      ) {
        summary.recent.add(item.id);
      }
    }
  }

  const markHasPullRequest = (id: number) => {
    const reasons = summary.highlights.get(id) ?? [];
    if (!reasons.includes('pr')) reasons.push('pr');
    summary.highlights.set(id, reasons);
    // Pull request activity in the 24 hours outranks older activity of its own.
    summary.recent.delete(id);
  };

  for (const pr of pullRequests) {
    // Missing lists count as empty rather than throwing in a render (#792).
    for (const kind of pr.activity ?? []) summary.pullRequests[kind]++;
    // A pull request can link an item that isn't on this group's board (its
    // assignee or project differs); there's no card to light up for that one.
    for (const id of pr.workItemIds ?? []) {
      if (!cardIds.has(id)) continue;
      markHasPullRequest(id);
    }
    // The same, for a GitHub issue the pull request closes. Without this a
    // GitHub card never got the ring, however the pull request referenced it,
    // so a mixed board told two different stories about the same fact.
    for (const ref of pr.issueRefs ?? []) {
      const id = cardsByRef.get(ref);
      if (id === undefined) continue;
      markHasPullRequest(id);
    }
  }

  return summary;
}
