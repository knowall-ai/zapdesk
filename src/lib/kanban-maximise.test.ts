import { describe, it, expect } from 'vitest';
import { resolveMaximisedGroup, showCardAssignee } from './kanban-maximise';

/** One Kanban group shown on its own, and the card label rule that goes with it (#814). */
describe('resolveMaximisedGroup', () => {
  const groups = ['Alex Morgan', 'Sam Taylor'];

  it('maximises a group the board has', () => {
    expect(resolveMaximisedGroup(groups, 'Sam Taylor')).toBe('Sam Taylor');
  });

  it('shows the grouped board when nothing is maximised', () => {
    expect(resolveMaximisedGroup(groups, null)).toBeNull();
    expect(resolveMaximisedGroup(groups, '')).toBeNull();
  });

  it('ignores a group the board does not have, such as a stale link', () => {
    expect(resolveMaximisedGroup(groups, 'Contoso')).toBeNull();
  });
});

describe('showCardAssignee', () => {
  it('leaves the assignee off cards in Person view, where the group names them', () => {
    expect(showCardAssignee('person')).toBe(false);
  });

  it('keeps the assignee on cards in Project view', () => {
    expect(showCardAssignee('project')).toBe(true);
  });
});
