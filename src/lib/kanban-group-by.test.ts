import { describe, it, expect } from 'vitest';
import { DEFAULT_KANBAN_GROUP_BY, kanbanGroupByParam, parseKanbanGroupBy } from './kanban-group-by';

describe('parseKanbanGroupBy (#799)', () => {
  it('defaults to person when the URL names no grouping', () => {
    expect(DEFAULT_KANBAN_GROUP_BY).toBe('person');
    expect(parseKanbanGroupBy(null)).toBe('person');
    expect(parseKanbanGroupBy(undefined)).toBe('person');
    expect(parseKanbanGroupBy('')).toBe('person');
  });

  it('respects an explicit project grouping', () => {
    expect(parseKanbanGroupBy('project')).toBe('project');
  });

  it('respects an explicit person grouping', () => {
    expect(parseKanbanGroupBy('person')).toBe('person');
  });

  it('falls back to the default for an unknown value', () => {
    expect(parseKanbanGroupBy('team')).toBe('person');
  });
});

describe('kanbanGroupByParam (#799)', () => {
  it('leaves the default out of the link', () => {
    expect(kanbanGroupByParam('person')).toBeNull();
  });

  it('keeps project in the link so it is not lost to the default', () => {
    expect(kanbanGroupByParam('project')).toBe('project');
  });

  it('round-trips both groupings through the URL', () => {
    for (const g of ['project', 'person'] as const) {
      expect(parseKanbanGroupBy(kanbanGroupByParam(g))).toBe(g);
    }
  });
});
