import { describe, it, expect } from 'vitest';
import {
  GITHUB_MANAGED_LABELS,
  GITHUB_STATES,
  gitHubLabelChanges,
  gitHubStartUnknown,
  gitHubStateCategory,
  gitHubStatusFor,
  gitHubTicketStatus,
  gitHubWriteForStatus,
  type GitHubStateName,
} from './github-process';
import type { TicketStatus } from '@/types';

/**
 * The GitHub process template (#567).
 *
 * GitHub has no process: an issue is open or closed. Everything between --
 * triaged, being worked on, waiting on the customer -- has to be carried in
 * labels, and read back out of them.
 */

describe('gitHubStatusFor', () => {
  it('calls an open, unassigned, unlabelled issue New', () => {
    expect(gitHubStatusFor({ state: 'open' })).toBe('New');
  });

  it('calls an assigned issue To Do until somebody starts it', () => {
    expect(gitHubStatusFor({ state: 'open', hasAssignee: true, hasOpenPullRequest: false })).toBe(
      'To Do'
    );
  });

  it('calls an assigned issue Open once it has an open pull request', () => {
    expect(gitHubStatusFor({ state: 'open', hasAssignee: true, hasOpenPullRequest: true })).toBe(
      'Open'
    );
  });

  it('keeps an unassigned issue New, pull request or not', () => {
    expect(gitHubStatusFor({ state: 'open', hasOpenPullRequest: true })).toBe('New');
  });

  it('leaves an assigned issue Open when its pull requests could not be checked', () => {
    const unknown = { state: 'open', hasAssignee: true };
    expect(gitHubStatusFor(unknown)).toBe('Open');
    expect(gitHubStartUnknown(unknown)).toBe(true);
    // Nothing is unknown once the pull requests were read, or somebody chose.
    expect(gitHubStartUnknown({ ...unknown, hasOpenPullRequest: false })).toBe(false);
    expect(gitHubStartUnknown({ ...unknown, labels: ['status: open'] })).toBe(false);
    expect(gitHubStartUnknown({ state: 'open' })).toBe(false);
    expect(gitHubStartUnknown({ ...unknown, state: 'closed' })).toBe(false);
  });

  it('lets a status somebody set beat the pull request, either way', () => {
    const assigned = { state: 'open', hasAssignee: true };
    const started = { ...assigned, hasOpenPullRequest: true };
    const idle = { ...assigned, hasOpenPullRequest: false };
    expect(gitHubStatusFor({ ...started, labels: ['status: to do'] })).toBe('To Do');
    expect(gitHubStatusFor({ ...started, labels: ['status: new'] })).toBe('New');
    expect(gitHubStatusFor({ ...idle, labels: ['status: open'] })).toBe('Open');
    expect(gitHubStatusFor({ ...idle, labels: ['status: in progress'] })).toBe('In Progress');
    expect(gitHubStatusFor({ ...idle, labels: ['blocked'] })).toBe('Pending');
  });

  it('reads In Progress and Pending out of the labels', () => {
    expect(gitHubStatusFor({ state: 'open', labels: ['status: in progress'] })).toBe('In Progress');
    expect(gitHubStatusFor({ state: 'open', labels: ['status: pending'] })).toBe('Pending');
  });

  it('accepts the blocked label repositories already use for Pending', () => {
    expect(gitHubStatusFor({ state: 'open', labels: ['blocked'] })).toBe('Pending');
  });

  it('ignores the casing and spacing a label was typed with', () => {
    expect(gitHubStatusFor({ state: 'open', labels: ['Status:  In  Progress'] })).toBe(
      'In Progress'
    );
    expect(gitHubStatusFor({ state: 'open', labels: ['status: in-progress'] })).toBe('In Progress');
  });

  it('lets a label beat the assignee', () => {
    // Assigning somebody does not undo "waiting on the customer".
    expect(gitHubStatusFor({ state: 'open', labels: ['status: pending'], hasAssignee: true })).toBe(
      'Pending'
    );
  });

  it('takes the furthest along when stale labels are left behind', () => {
    // Labels accumulate: somebody adds the new one and forgets the old.
    expect(
      gitHubStatusFor({ state: 'open', labels: ['status: open', 'status: in progress'] })
    ).toBe('In Progress');
    expect(
      gitHubStatusFor({ state: 'open', labels: ['status: in progress', 'status: pending'] })
    ).toBe('Pending');
  });

  it('ignores labels that are not this template’s', () => {
    expect(gitHubStatusFor({ state: 'open', labels: ['bug', 'ticket', 'good first issue'] })).toBe(
      'New'
    );
  });

  it('calls a closed issue Closed, however it was closed', () => {
    expect(gitHubStatusFor({ state: 'closed', stateReason: 'completed' })).toBe('Closed');
    expect(gitHubStatusFor({ state: 'closed', stateReason: 'not_planned' })).toBe('Closed');
    expect(gitHubStatusFor({ state: 'CLOSED' })).toBe('Closed');
  });

  it('calls a closed issue Resolved only when it is labelled so', () => {
    expect(gitHubStatusFor({ state: 'closed', labels: ['status: resolved'] })).toBe('Resolved');
  });

  it('does not let an open issue read as Resolved', () => {
    // The label alone is not enough: Resolved means the issue is closed.
    expect(gitHubStatusFor({ state: 'open', labels: ['status: resolved'] })).toBe('New');
  });
});

describe('gitHubWriteForStatus', () => {
  it('closes for Resolved and Closed, and opens for everything else', () => {
    expect(gitHubWriteForStatus('Closed').state).toBe('closed');
    expect(gitHubWriteForStatus('Resolved').state).toBe('closed');
    for (const status of ['New', 'Open', 'In Progress', 'Pending'] as TicketStatus[]) {
      expect(gitHubWriteForStatus(status).state).toBe('open');
    }
  });

  it('sets a close reason only when closing', () => {
    // GitHub rejects state_reason on an issue being opened.
    expect(gitHubWriteForStatus('Closed').stateReason).toBe('completed');
    expect(gitHubWriteForStatus('In Progress').stateReason).toBeUndefined();
  });

  it('writes the label the status needs, and no label where the state says it', () => {
    expect(gitHubWriteForStatus('Pending').addLabel).toBe('status: pending');
    expect(gitHubWriteForStatus('Resolved').addLabel).toBe('status: resolved');
    // Worked out from the assignee and pull requests unless they are labelled.
    expect(gitHubWriteForStatus('New').addLabel).toBe('status: new');
    expect(gitHubWriteForStatus('To Do').addLabel).toBe('status: to do');
    // Closed is simply closed.
    expect(gitHubWriteForStatus('Closed').addLabel).toBeUndefined();
  });

  it('takes off the other status labels, so two cannot disagree', () => {
    const write = gitHubWriteForStatus('In Progress');

    expect(write.removeLabels).toContain('status: open');
    expect(write.removeLabels).toContain('status: pending');
    expect(write.removeLabels).not.toContain('status: in progress');
  });
});

describe('gitHubLabelChanges', () => {
  it('never names the repository’s own labels', () => {
    expect(gitHubLabelChanges(['bug', 'ticket'], 'Pending')).toEqual({
      add: 'status: pending',
      remove: [],
    });
  });

  it('swaps the previous status label rather than stacking another on', () => {
    expect(gitHubLabelChanges(['ticket', 'status: open'], 'In Progress')).toEqual({
      add: 'status: in progress',
      remove: ['status: open'],
    });
  });

  it('removes every status label for a status that needs none', () => {
    expect(gitHubLabelChanges(['ticket', 'status: in progress', 'blocked'], 'Closed')).toEqual({
      remove: ['status: in progress', 'blocked'],
    });
  });

  it('does not add a label the issue already carries, and keeps its spelling', () => {
    expect(gitHubLabelChanges(['Status: Pending', 'Status: Open'], 'Pending')).toEqual({
      remove: ['Status: Open'],
    });
  });
});

describe('the template itself', () => {
  it('round-trips every status it can write', () => {
    // Everything ZapDesk can set must read back as what was set, or a status
    // change would appear to do nothing -- or something else.
    for (const status of [
      'New',
      'To Do',
      'Open',
      'In Progress',
      'Pending',
      'Resolved',
      'Closed',
    ] as GitHubStateName[]) {
      const write = gitHubWriteForStatus(status);
      const { add } = gitHubLabelChanges(['ticket'], status);
      const labels = add ? ['ticket', add] : ['ticket'];

      // Whoever is assigned and whatever pull requests there are.
      for (const hasAssignee of [true, false]) {
        for (const hasOpenPullRequest of [true, false, undefined]) {
          expect(
            gitHubStatusFor({
              state: write.state,
              stateReason: write.stateReason,
              labels,
              hasAssignee,
              hasOpenPullRequest,
            })
          ).toBe(status);
        }
      }
    }
  });

  it('gives every state a category the Kanban columns understand', () => {
    expect(GITHUB_STATES.map((s) => s.name)).toEqual([
      'New',
      'To Do',
      'Open',
      'In Progress',
      'Pending',
      'Resolved',
      'Closed',
    ]);
    expect(gitHubStateCategory('New')).toBe('Proposed');
    expect(gitHubStateCategory('To Do')).toBe('Proposed');
    expect(gitHubStateCategory('Pending')).toBe('InProgress');
    expect(gitHubStateCategory('Resolved')).toBe('Resolved');
    expect(gitHubStateCategory('Closed')).toBe('Completed');
  });

  it('counts To Do as New, as an Azure DevOps To Do is, and the rest as themselves', () => {
    expect(gitHubTicketStatus('To Do')).toBe('New');
    expect(gitHubTicketStatus('Pending')).toBe('Pending');
  });

  it('treats a state it does not know as Proposed rather than guessing', () => {
    expect(gitHubStateCategory('Whatever')).toBe('Proposed');
  });

  it('manages only its own labels', () => {
    expect(GITHUB_MANAGED_LABELS).not.toContain('bug');
    expect(GITHUB_MANAGED_LABELS).toContain('blocked');
  });
});
