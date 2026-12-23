/**
 * The Kanban board's person grouping (`/kanban?groupBy=person`).
 */
import type { User } from '@/types';

/** The heading of the group for cards with no one to show them under. */
export const UNASSIGNED_GROUP = 'Unassigned';

/**
 * Which person group a card goes in: its assignee's display name, or
 * Unassigned when there is none.
 *
 * Checked as a string, not merely for truthiness: the groups are sorted with
 * `localeCompare`, and an assignee whose name came through as anything else
 * (a whole identity, a number) threw there and blanked the person view while
 * the project view, which never reads the name, stayed up (#792).
 */
export function personGroupName(assignee: Partial<User> | null | undefined): string {
  const name = assignee?.displayName;
  return typeof name === 'string' && name ? name : UNASSIGNED_GROUP;
}
