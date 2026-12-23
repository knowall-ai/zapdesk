import { describe, it, expect } from 'vitest';
import type { WorkItem } from '@/types';
import {
  RAISED_ITEM_TYPES,
  featureTableWorkItems,
  isRaisedWorkItem,
  raisedGroupLabel,
  splitFeatureWorkItems,
} from './timechain-groups';

function item(id: number, workItemType: string): WorkItem {
  return {
    id,
    title: `Contoso item ${id}`,
    state: 'New',
    workItemType,
    completedWork: 0,
    remainingWork: 0,
    originalEstimate: 0,
    devOpsUrl: `https://example.com/${id}`,
    tags: [],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  } as unknown as WorkItem;
}

describe('splitFeatureWorkItems (#383)', () => {
  it('keeps tasks, bugs and enhancements as delivery work', () => {
    const { delivery, raised } = splitFeatureWorkItems([
      item(1, 'Task'),
      item(2, 'Bug'),
      item(3, 'Enhancement'),
    ]);
    expect(delivery.map((i) => i.id)).toEqual([1, 2, 3]);
    expect(raised).toEqual([]);
  });

  it('pulls risks, issues, questions and impediments out of the delivery work', () => {
    const { delivery, raised } = splitFeatureWorkItems([
      item(1, 'Task'),
      item(2, 'Risk'),
      item(3, 'Question'),
      item(4, 'Issue'),
      item(5, 'Impediment'),
      item(6, 'Bug'),
    ]);
    expect(delivery.map((i) => i.id)).toEqual([1, 6]);
    expect(raised.flatMap((g) => g.items.map((i) => i.id)).sort()).toEqual([2, 3, 4, 5]);
  });

  it('groups by type in a fixed order, whatever order the items came in', () => {
    const { raised } = splitFeatureWorkItems([
      item(1, 'Question'),
      item(2, 'Risk'),
      item(3, 'Issue'),
      item(4, 'Risk'),
    ]);
    expect(raised.map((g) => g.type)).toEqual(['Issue', 'Risk', 'Question']);
    expect(raised.find((g) => g.type === 'Risk')?.items.map((i) => i.id)).toEqual([2, 4]);
  });

  it('leaves out empty groups', () => {
    const { raised } = splitFeatureWorkItems([item(1, 'Risk')]);
    expect(raised).toHaveLength(1);
    expect(raised[0].type).toBe('Risk');
  });

  it('drops planning levels from both lists', () => {
    const { delivery, raised } = splitFeatureWorkItems([
      item(1, 'User Story'),
      item(2, 'Feature'),
      item(3, 'Epic'),
      item(4, 'Task'),
    ]);
    expect(delivery.map((i) => i.id)).toEqual([4]);
    expect(raised).toEqual([]);
  });

  it('handles a feature with no children', () => {
    expect(splitFeatureWorkItems([])).toEqual({ delivery: [], raised: [] });
  });
});

describe('featureTableWorkItems (#383)', () => {
  it('keeps a User Story with no tasks yet, and drops only raised items', () => {
    const items = [
      item(1, 'User Story'),
      item(2, 'Issue'),
      item(3, 'Impediment'),
      item(4, 'Risk'),
      item(5, 'Question'),
      item(6, 'Bug'),
    ];
    expect(featureTableWorkItems(items).map((i) => i.id)).toEqual([1, 6]);
  });
});

describe('isRaisedWorkItem', () => {
  it.each([...RAISED_ITEM_TYPES])('accepts %s', (type) => {
    expect(isRaisedWorkItem(item(1, type))).toBe(true);
  });

  // DevOps type names are case-sensitive; so is every other type check here.
  it('is case-sensitive', () => {
    expect(isRaisedWorkItem(item(1, 'risk'))).toBe(false);
  });
});

describe('raisedGroupLabel', () => {
  it('counts in plain language, singular and plural', () => {
    expect(raisedGroupLabel('Risk', 1)).toBe('1 risk');
    expect(raisedGroupLabel('Issue', 3)).toBe('3 issues');
    expect(raisedGroupLabel('Question', 0)).toBe('0 questions');
  });
});
