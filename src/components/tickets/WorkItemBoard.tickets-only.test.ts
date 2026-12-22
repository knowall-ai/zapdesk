import { describe, it, expect } from 'vitest';
import { passesTicketsOnly } from './WorkItemBoard';
import type { WorkItem } from '@/types';

// "Tickets only" used to require the `ticket` tag, so a Ticket-type work item
// without the tag came back from the server (which accepts either) and was
// then hidden by the list.

const item = (workItemType: string, tags: string[]): WorkItem => ({
  id: 1,
  title: 'Printer on fire',
  description: '',
  state: 'Active',
  workItemType,
  areaPath: 'Contoso Ltd',
  project: 'Contoso Ltd',
  createdAt: new Date('2026-10-01T00:00:00Z'),
  updatedAt: new Date('2026-10-02T00:00:00Z'),
  completedWork: 0,
  remainingWork: 0,
  originalEstimate: 0,
  devOpsUrl: 'https://dev.azure.com/x/_workitems/edit/1',
  tags,
});

describe('passesTicketsOnly', () => {
  it('keeps a Ticket-type item without the ticket tag', () => {
    expect(passesTicketsOnly(item('Ticket', []), true)).toBe(true);
  });

  it('keeps an item tagged ticket, whatever its type', () => {
    expect(passesTicketsOnly(item('Bug', ['Ticket']), true)).toBe(true);
  });

  it('hides an untagged item of another type', () => {
    expect(passesTicketsOnly(item('Task', ['urgent']), true)).toBe(false);
  });

  it('keeps everything when the toggle is off', () => {
    expect(passesTicketsOnly(item('Task', []), false)).toBe(true);
  });
});
