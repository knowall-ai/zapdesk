import { describe, it, expect } from 'vitest';
import { buildKanbanUrl, readBoardSettings, type BoardSettings } from './kanban-url';

const board: BoardSettings = {
  groupBy: 'project',
  sprint: false,
  project: null,
  column: null,
  showUnassigned: false,
  closedWindow: 'recent',
  person: null,
};

/** The settings a built URL reads back as. */
const roundTrip = (settings: BoardSettings) =>
  readBoardSettings(new URL(buildKanbanUrl(settings), 'https://zapdesk.example.com').searchParams);

describe('buildKanbanUrl and readBoardSettings', () => {
  it('keeps the ordinary board at a bare /kanban', () => {
    expect(buildKanbanUrl(board)).toBe('/kanban');
    expect(roundTrip(board)).toEqual(board);
  });

  it('round-trips every setting at once, a person included (#751)', () => {
    const settings: BoardSettings = {
      groupBy: 'person',
      sprint: true,
      project: 'Contoso Ltd',
      column: 'Active',
      showUnassigned: true,
      closedWindow: 'all',
      person: 'Sam Taylor',
    };
    expect(roundTrip(settings)).toEqual(settings);
  });

  it('writes person= next to groupBy=person', () => {
    const url = buildKanbanUrl({ ...board, groupBy: 'person', person: 'Alex Morgan' });
    const params = new URL(url, 'https://zapdesk.example.com').searchParams;
    expect(params.get('groupBy')).toBe('person');
    expect(params.get('person')).toBe('Alex Morgan');
  });

  it('removes person= when the person is cleared', () => {
    expect(buildKanbanUrl({ ...board, groupBy: 'person', person: null })).toBe(
      '/kanban?groupBy=person'
    );
  });

  it('drops person= on the Project view, so the switch to Project sticks', () => {
    expect(buildKanbanUrl({ ...board, groupBy: 'project', person: 'Alex Morgan' })).toBe('/kanban');
  });

  it('reads person= without groupBy as the Person view', () => {
    expect(readBoardSettings(new URLSearchParams('person=alex'))).toEqual({
      ...board,
      groupBy: 'person',
      person: 'alex',
    });
  });

  it('ignores a blank person= and an unknown groupBy', () => {
    expect(readBoardSettings(new URLSearchParams('person=%20&groupBy=nonsense'))).toEqual(board);
  });
});
