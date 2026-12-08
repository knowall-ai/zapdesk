/**
 * One person's board (#751): `/kanban?person=<who>` keeps just that person's
 * group, the way `?project=` keeps one project (#7377).
 *
 * `<who>` is matched against the people on the board -- display name or
 * email, without regard to case -- and a part of a name is enough when only
 * one person has it. Anything else is left for the board to explain.
 */
import type { StandupData, StandupWorkItem } from '@/types';

/** The group a card belongs to on the Person view. */
export const UNASSIGNED_PERSON = 'Unassigned';

/** The Person-view group a card is in: its assignee's display name, or Unassigned. */
export function personNameOf(item: StandupWorkItem): string {
  return item.assignee?.displayName || UNASSIGNED_PERSON;
}

/** Someone with a group on the Person view. */
export interface BoardPerson {
  /** The group's name: the assignee's display name. */
  name: string;
  /** Their email addresses as the cards carry them, any case. */
  emails: Iterable<string>;
}

/** What `?person=` found on the board. */
export type PersonMatch =
  | { kind: 'match'; name: string }
  | { kind: 'none'; requested: string }
  | { kind: 'ambiguous'; requested: string; names: string[] };

/**
 * The person an address asks for, among the people on the board.
 *
 * A whole display name or email wins outright; otherwise a part of a display
 * name counts when exactly one person has it. Two or more people sharing the
 * part is not a match -- guessing would show the wrong person's work -- so the
 * board can say who matched instead. Null when no person is asked for.
 */
export function matchPerson(
  requested: string | null,
  people: readonly BoardPerson[]
): PersonMatch | null {
  const wanted = requested?.trim().toLowerCase();
  if (!wanted) return null;
  const typed = requested!.trim();

  const exact = people.find(
    (p) =>
      p.name.toLowerCase() === wanted ||
      Array.from(p.emails).some((email) => email.trim().toLowerCase() === wanted)
  );
  if (exact) return { kind: 'match', name: exact.name };

  const partial = people.filter((p) => p.name.toLowerCase().includes(wanted));
  if (partial.length === 1) return { kind: 'match', name: partial[0].name };
  if (partial.length > 1) {
    return {
      kind: 'ambiguous',
      requested: typed,
      names: partial.map((p) => p.name).sort((a, b) => a.localeCompare(b)),
    };
  }
  return { kind: 'none', requested: typed };
}

/** The board narrowed to one person's cards, with the tiles counted again from what remains. */
export function filterStandupByPerson(
  data: StandupData | null,
  person: string | null
): StandupData | null {
  if (!data || !person) return data;
  const projects = data.projects
    .map((p) => ({
      ...p,
      columns: p.columns.map((c) => ({
        ...c,
        items: c.items.filter((item) => personNameOf(item) === person),
      })),
    }))
    .filter((p) => p.columns.some((c) => c.items.length > 0));
  const columnCounts: Record<string, number> = {};
  for (const column of data.columns) columnCounts[column.name] = 0;
  for (const p of projects) {
    for (const column of p.columns) {
      columnCounts[column.name] = (columnCounts[column.name] ?? 0) + column.items.length;
    }
  }
  return { ...data, projects, summary: { columnCounts, projectCount: projects.length } };
}
