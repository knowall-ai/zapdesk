import type { TicketStatus, WorkItemState } from '@/types';
import type { WorkItemStateDef } from './state-categories';

/**
 * The GitHub process template (#567).
 *
 * ZapDesk reads statuses out of Azure DevOps **process templates**: Agile,
 * Scrum, Basic, CMMI, KnowAll. Each defines its own states, and each state
 * belongs to a category, which is what `state-categories.ts` resolves against.
 *
 * GitHub has no process. An issue is `open` or `closed`, with a
 * `state_reason`, plus whatever labels the repository happens to use. So a
 * GitHub issue could only ever be shown in the first or the last column, never
 * In Progress, Pending or Resolved -- and a status could not be written back
 * to it at all.
 *
 * This module is the missing definition: the states a GitHub issue can be in,
 * their categories, and the mapping to and from ZapDesk's six statuses in both
 * directions. The states are named after the statuses, because unlike a
 * development process this one exists to describe a support desk.
 */

/**
 * A state of this template. ZapDesk's six statuses, plus To Do: an issue
 * somebody owns but has not started. It is a board state rather than a status
 * of its own, as an Azure DevOps To Do is, and `gitHubTicketStatus` gives the
 * status it counts as.
 */
export type GitHubStateName = TicketStatus | 'To Do';

/** The template's name, as the projects and admin pages show it. */
export const GITHUB_PROCESS_NAME = 'GitHub';

/**
 * The labels that carry the statuses GitHub's own state cannot express.
 *
 * `open` covers New, To Do, Open, In Progress and Pending; `closed` covers Resolved
 * and Closed. The difference within each is held in a label. `blocked` is
 * accepted beside `status: pending` because it is what repositories already
 * use for the same thing.
 */
export const GITHUB_STATUS_LABELS: Readonly<Record<string, GitHubStateName>> = {
  'status: new': 'New',
  'status: to do': 'To Do',
  'status: todo': 'To Do',
  'status: open': 'Open',
  'status: in progress': 'In Progress',
  'status: in-progress': 'In Progress',
  'status: pending': 'Pending',
  blocked: 'Pending',
  'status: resolved': 'Resolved',
};

/**
 * The label written for a status, or undefined when the GitHub state says it
 * on its own.
 *
 * Closed needs none, because `state: closed` with no `status: resolved` is it.
 * New and To Do do need one: without a label the state is worked out from the
 * assignee and the open pull requests, so choosing New or To Do on an issue
 * that has a pull request would otherwise be undone on the next load.
 */
export const GITHUB_LABEL_FOR_STATUS: Readonly<Partial<Record<GitHubStateName, string>>> = {
  New: 'status: new',
  'To Do': 'status: to do',
  Open: 'status: open',
  'In Progress': 'status: in progress',
  Pending: 'status: pending',
  Resolved: 'status: resolved',
};

/** Every label this template manages, so a write can clear the others. */
export const GITHUB_MANAGED_LABELS: readonly string[] = Object.keys(GITHUB_STATUS_LABELS);

/**
 * The template's states and their categories, in workflow order.
 *
 * Shaped like a DevOps work item type's state list so the shared machinery --
 * Kanban columns, SLA, the status filters -- can treat a GitHub board the same
 * way it treats any other.
 */
export const GITHUB_STATES: readonly WorkItemStateDef[] = [
  { name: 'New', category: 'Proposed' },
  { name: 'To Do', category: 'Proposed' },
  { name: 'Open', category: 'InProgress' },
  { name: 'In Progress', category: 'InProgress' },
  { name: 'Pending', category: 'InProgress' },
  { name: 'Resolved', category: 'Resolved' },
  { name: 'Closed', category: 'Completed' },
];

/**
 * The same states in the shape the state dropdown wants.
 *
 * Offered instead of the project's DevOps states when the item is a GitHub
 * issue: a board whose process calls its states Committed and Doing would
 * otherwise put those in front of somebody looking at an issue that can only
 * take these, and the write would be refused after they had chosen.
 */
export const GITHUB_WORK_ITEM_STATES: readonly WorkItemState[] = [
  { name: 'New', color: 'b2b2b2', category: 'Proposed' },
  { name: 'To Do', color: 'b2b2b2', category: 'Proposed' },
  { name: 'Open', color: '007acc', category: 'InProgress' },
  { name: 'In Progress', color: '007acc', category: 'InProgress' },
  { name: 'Pending', color: 'f5a623', category: 'InProgress' },
  { name: 'Resolved', color: '8b5cf6', category: 'Resolved' },
  { name: 'Closed', color: '6b7280', category: 'Completed' },
];

const CATEGORY_OF = new Map(GITHUB_STATES.map((state) => [state.name, state.category]));

/** The category of one of this template's states, or Proposed for anything else. */
export function gitHubStateCategory(state: string): string {
  return CATEGORY_OF.get(state) ?? 'Proposed';
}

/**
 * The ZapDesk status a state of this template counts as. To Do is New, as it
 * is for an Azure DevOps work item: both are Proposed, not in progress.
 */
export function gitHubTicketStatus(state: GitHubStateName): TicketStatus {
  return state === 'To Do' ? 'New' : state;
}

const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

/** The status a label names, if it names one. */
function statusFromLabel(label: string): GitHubStateName | undefined {
  return GITHUB_STATUS_LABELS[normalize(label)];
}

/**
 * The order statuses are preferred in when an issue carries more than one
 * status label.
 *
 * Labels accumulate -- somebody adds `status: in progress` and forgets to take
 * off `status: open`. The furthest along wins, since that is the one somebody
 * set most recently in every ordinary sequence of events.
 */
const OPEN_PRECEDENCE: readonly GitHubStateName[] = [
  'Pending',
  'In Progress',
  'Open',
  'To Do',
  'New',
];

export interface GitHubIssueState {
  state: string;
  stateReason?: string | null;
  labels?: readonly string[] | null;
  hasAssignee?: boolean;
  /**
   * Whether an open pull request, draft or not, says it closes the issue.
   * Undefined when that could not be checked, which is not the same as no.
   */
  hasOpenPullRequest?: boolean;
}

/** The state somebody chose, held in a status label, if there is one. */
function labelledState(issue: GitHubIssueState): GitHubStateName | undefined {
  const labels = (issue.labels ?? []).map(statusFromLabel);
  return OPEN_PRECEDENCE.find((state) => labels.includes(state));
}

/**
 * True for an issue shown as Open only because its pull requests could not be
 * checked: it is assigned, nobody set a status, and whether it was started is
 * unknown.
 */
export function gitHubStartUnknown(issue: GitHubIssueState): boolean {
  return (
    issue.state.toLowerCase() !== 'closed' &&
    issue.hasAssignee === true &&
    issue.hasOpenPullRequest === undefined &&
    labelledState(issue) === undefined
  );
}

/**
 * GitHub -> ZapDesk. The state an issue is in.
 *
 * A closed issue is Resolved only when it is labelled so; otherwise it is
 * Closed, whether it was completed or dropped as not planned. An open issue
 * takes its state from its status label, which is what somebody chose, and so
 * always wins. With no such label:
 *
 *  - unassigned is New: raised, not yet triaged;
 *  - assigned with an open pull request is Open: somebody started it;
 *  - assigned without one is To Do. Being given an issue is not starting it.
 *
 * An assigned issue whose pull requests could not be checked stays Open, as
 * every assigned issue once was, and `gitHubStartUnknown` marks it. Moving it
 * to To Do on a failed read would hide work in progress.
 */
export function gitHubStatusFor(issue: GitHubIssueState): GitHubStateName {
  if (issue.state.toLowerCase() === 'closed') {
    const resolved = (issue.labels ?? []).some((label) => statusFromLabel(label) === 'Resolved');
    return resolved ? 'Resolved' : 'Closed';
  }

  const chosen = labelledState(issue);
  if (chosen) return chosen;
  if (!issue.hasAssignee) return 'New';
  return issue.hasOpenPullRequest === false ? 'To Do' : 'Open';
}

/** The change to make on GitHub to put an issue into `status`. */
export interface GitHubStatusWrite {
  /** `open` reopens a closed issue; every status but Resolved and Closed is open. */
  state: 'open' | 'closed';
  /** Only set when closing, since GitHub rejects it on an open issue. */
  stateReason?: 'completed' | 'not_planned';
  /** The status label to put on, if this status has one. */
  addLabel?: string;
  /** The template's other labels, which must come off so two cannot disagree. */
  removeLabels: string[];
}

/**
 * ZapDesk -> GitHub. What to write for a status.
 *
 * Anything that is not Resolved or Closed is an open issue, so setting one of
 * those on a closed issue reopens it -- which is what moving a card out of the
 * last column means.
 */
export function gitHubWriteForStatus(status: GitHubStateName): GitHubStatusWrite {
  const closed = status === 'Resolved' || status === 'Closed';
  const addLabel = GITHUB_LABEL_FOR_STATUS[status];

  return {
    state: closed ? 'closed' : 'open',
    ...(closed ? { stateReason: 'completed' as const } : {}),
    ...(addLabel ? { addLabel } : {}),
    removeLabels: GITHUB_MANAGED_LABELS.filter(
      (label) => !addLabel || normalize(label) !== normalize(addLabel)
    ),
  };
}

/** The label changes a status change makes on an issue. */
export interface GitHubLabelChanges {
  /** The status label to add, unless the issue already has it. */
  add?: string;
  /** ZapDesk's status labels to take off, spelled as the issue has them. */
  remove: string[];
}

/**
 * The labels to add and remove for a status change, given the issue's labels.
 *
 * A patch, not a whole new set (#765): only ZapDesk's own status labels are
 * ever named, so the labels a repository uses for its own purposes -- `bug`,
 * `ticket`, a component name -- are never written back from an old copy.
 */
export function gitHubLabelChanges(
  current: readonly string[],
  status: GitHubStateName
): GitHubLabelChanges {
  const { addLabel, removeLabels } = gitHubWriteForStatus(status);
  const removed = new Set(removeLabels.map(normalize));
  const remove = current.filter((label) => removed.has(normalize(label)));
  const has = addLabel && current.some((label) => normalize(label) === normalize(addLabel));

  return { ...(addLabel && !has ? { add: addLabel } : {}), remove };
}
