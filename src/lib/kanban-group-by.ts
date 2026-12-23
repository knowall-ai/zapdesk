/** How the Kanban board groups its cards: one section per project or per person. */
export type KanbanGroupBy = 'project' | 'person';

/**
 * The grouping /kanban uses when the URL names none. Person, so the board
 * opens on individual workloads without switching views first (#799).
 */
export const DEFAULT_KANBAN_GROUP_BY: KanbanGroupBy = 'person';

/**
 * Read the `groupBy` URL parameter. An explicit `project` or `person` is
 * respected; a missing or unknown value falls back to the default, so a
 * mistyped link still opens a working board.
 */
export function parseKanbanGroupBy(value: string | null | undefined): KanbanGroupBy {
  return value === 'project' || value === 'person' ? value : DEFAULT_KANBAN_GROUP_BY;
}

/**
 * The `groupBy` value to put in a /kanban link, or null to leave it out. The
 * default is left out so the ordinary board keeps a clean link.
 */
export function kanbanGroupByParam(groupBy: KanbanGroupBy): string | null {
  return groupBy === DEFAULT_KANBAN_GROUP_BY ? null : groupBy;
}
