/**
 * The Kanban board's settings as they live in its address, so any board can be
 * linked to and survives a reload.
 */
import { closedWindowParam, parseClosedWindow, type ClosedWindow } from '@/lib/closed-window';

export type GroupBy = 'project' | 'person';

/** Every board setting that lives in the URL. */
export interface BoardSettings {
  groupBy: GroupBy;
  sprint: boolean;
  project: string | null;
  column: string | null;
  showUnassigned: boolean;
  closedWindow: ClosedWindow;
  /** One person's group only (#751); meaningful on the Person view alone. */
  person: string | null;
}

/** The query parameters a board address carries; `URLSearchParams` and Next's read-only one both fit. */
interface SearchParamsLike {
  get(name: string): string | null;
}

/**
 * Build a /kanban URL from the board's settings.
 *
 * Named rather than positional: there are seven settings now, three of them
 * boolean or string-union, and a positional call reads as
 * `(groupBy, false, null, null, true, 'all')` -- which says nothing about
 * which flag is which and swaps two of them without a type error.
 */
export function buildKanbanUrl(settings: BoardSettings): string {
  const params = new URLSearchParams();
  if (settings.groupBy !== 'project') params.set('groupBy', settings.groupBy);
  // Only on the Person view: switching to Project drops it, or `person=`
  // would put the board straight back on the Person view (#751).
  const person = settings.groupBy === 'person' ? settings.person?.trim() : '';
  if (person) params.set('person', person);
  if (settings.sprint) params.set('sprint', 'true');
  // Only in the URL when on, so the ordinary board keeps a clean link.
  if (settings.showUnassigned) params.set('unassigned', 'true');
  // One project's board (#7377), e.g. a support board.
  if (settings.project) params.set('project', settings.project);
  if (settings.column) params.set('column', settings.column);
  // Likewise only when it is not the default (#6713).
  const closed = closedWindowParam(settings.closedWindow);
  if (closed) params.set('closed', closed);
  const qs = params.toString();
  return `/kanban${qs ? `?${qs}` : ''}`;
}

/** The board settings a /kanban address asks for; `buildKanbanUrl` read backwards. */
export function readBoardSettings(params: SearchParamsLike): BoardSettings {
  const person = params.get('person')?.trim() || null;
  return {
    // `person=` alone is enough to mean the Person view (#751).
    groupBy: person || params.get('groupBy') === 'person' ? 'person' : 'project',
    sprint: params.get('sprint') === 'true',
    project: params.get('project'),
    column: params.get('column'),
    showUnassigned: params.get('unassigned') === 'true',
    closedWindow: parseClosedWindow(params.get('closed')),
    person,
  };
}
