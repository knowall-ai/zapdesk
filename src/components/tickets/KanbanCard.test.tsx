// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import type { WorkItem } from '@/types';
import KanbanCard from './KanbanCard';

/**
 * The assignee badge on a Kanban card showed initials even when the assignee
 * had a profile photo (#745): the card gave Avatar only the name.
 */

function makeItem(assignee?: WorkItem['assignee']): WorkItem {
  return {
    id: 101,
    title: 'Update the Contoso onboarding guide',
    state: 'Active',
    priority: 2,
    workItemType: 'Task',
    assignee,
  } as unknown as WorkItem;
}

afterEach(cleanup);

describe('KanbanCard assignee avatar (#745)', () => {
  it('shows the assignee profile photo when one is known', () => {
    const { container } = render(
      <KanbanCard
        readOnly
        onItemClick={() => {}}
        item={makeItem({
          id: 'u1',
          displayName: 'Alex Morgan',
          email: 'alex@example.com',
          avatarUrl: '/api/devops/avatar/u1',
        })}
      />
    );
    const img = container.querySelector('img[alt="Alex Morgan"]');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/api/devops/avatar/u1');
  });

  it('falls back to initials when there is no photo', () => {
    const { container, getByText } = render(
      <KanbanCard
        readOnly
        onItemClick={() => {}}
        item={makeItem({ id: 'u2', displayName: 'Sam Taylor', email: 'sam@example.com' })}
      />
    );
    expect(container.querySelector('img[alt="Sam Taylor"]')).toBeNull();
    expect(getByText('ST')).toBeTruthy();
  });

  it('falls back to initials when the photo fails to load', () => {
    const { container, getByText } = render(
      <KanbanCard
        readOnly
        onItemClick={() => {}}
        item={makeItem({
          id: 'u1',
          displayName: 'Alex Morgan',
          email: 'alex@example.com',
          avatarUrl: '/api/devops/avatar/u1',
        })}
      />
    );
    const img = container.querySelector('img[alt="Alex Morgan"]');
    fireEvent.error(img!);
    expect(container.querySelector('img[alt="Alex Morgan"]')).toBeNull();
    expect(getByText('AM')).toBeTruthy();
  });
});
