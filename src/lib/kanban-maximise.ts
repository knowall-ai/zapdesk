/**
 * One Kanban group shown on its own, filling the board (#814).
 *
 * The maximised group lives in the URL (`?focus=<group name>`), so the view
 * survives a refresh and can be shared. A name the board does not have -- a
 * person who left, a project filtered out, a stale link -- maximises nothing,
 * rather than showing an empty board with no way to tell why.
 */
export const MAXIMISE_PARAM = 'focus';

/** The group to show on its own, or null for the grouped board. */
export function resolveMaximisedGroup(
  groupNames: readonly string[],
  param: string | null
): string | null {
  if (!param) return null;
  return groupNames.includes(param) ? param : null;
}

/**
 * Whether a card names its assignee. In Person view every card in a group
 * belongs to the person the group is named after, so the name on each card
 * repeats the group heading and takes a row of its own (#814). In Project
 * view the assignee is the one thing on the card that says whose it is.
 */
export function showCardAssignee(groupBy: 'project' | 'person'): boolean {
  return groupBy !== 'person';
}
