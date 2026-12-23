import type { WorkItem } from '@/types';

/**
 * Splitting a feature's work items for the epic timechain (#383).
 *
 * The timechain used to mix every child of a feature into one pile: the
 * Explorer grid, the item count and the work item table all treated a Risk or
 * a Question exactly like a Task. They are not delivery work -- a risk is a
 * thing that might go wrong, an issue a thing that has, a question a thing
 * someone is waiting on -- so in the pile they were easy to miss and they
 * inflated the count of work to do. They are now pulled out and shown in a
 * section of their own, one group per type.
 */

/**
 * The types that are raised against a feature rather than done for it, in the
 * order their groups are shown: what is going wrong first, then what might,
 * then what is unanswered. `Impediment` is Scrum's name for an issue.
 * DevOps type names are case-sensitive, so the match is too.
 */
export const RAISED_ITEM_TYPES = ['Issue', 'Impediment', 'Risk', 'Question'] as const;

/** Planning levels: containers for the work beside them, never shown as items. */
const CONTAINER_TYPES = new Set(['user story', 'feature', 'epic']);

/** Whether an item is a planning level (User Story, Feature, Epic). */
export function isContainerWorkItem(item: WorkItem): boolean {
  return CONTAINER_TYPES.has((item.workItemType || '').toLowerCase());
}

/** Whether an item is a Risk, Issue, Question or Impediment. */
export function isRaisedWorkItem(item: WorkItem): boolean {
  return (RAISED_ITEM_TYPES as readonly string[]).includes(item.workItemType);
}

export interface RaisedItemGroup {
  type: string;
  items: WorkItem[];
}

export interface FeatureWorkItemSplit {
  /** Delivery work (Task, Bug, Enhancement ...): what the Explorer shows. */
  delivery: WorkItem[];
  /** Risks, issues, questions and impediments, grouped by type; empty groups left out. */
  raised: RaisedItemGroup[];
}

/**
 * Split a feature's children into delivery work and raised items.
 *
 * Planning levels are dropped from both, as the Explorer already dropped them.
 * Order within each group is kept as it came, so the caller's sort still holds.
 */
export function splitFeatureWorkItems(items: WorkItem[]): FeatureWorkItemSplit {
  const delivery: WorkItem[] = [];
  const byType = new Map<string, WorkItem[]>();
  for (const item of items) {
    if (isContainerWorkItem(item)) continue;
    if (isRaisedWorkItem(item)) {
      const list = byType.get(item.workItemType) ?? [];
      list.push(item);
      byType.set(item.workItemType, list);
    } else {
      delivery.push(item);
    }
  }
  const raised = RAISED_ITEM_TYPES.filter((type) => byType.has(type)).map((type) => ({
    type,
    items: byType.get(type) as WorkItem[],
  }));
  return { delivery, raised };
}

/**
 * A feature's children for its Work Items table: everything but the raised
 * items, which have a section of their own. User Stories stay in: the table
 * hides only the ones whose tasks it lists, so a story with no tasks yet must
 * still reach it (#383).
 */
export function featureTableWorkItems(items: WorkItem[]): WorkItem[] {
  return items.filter((item) => !isRaisedWorkItem(item));
}

/** "1 risk", "3 issues": the plain-language count read out for a group. */
export function raisedGroupLabel(type: string, count: number): string {
  const noun = type.toLowerCase();
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}
