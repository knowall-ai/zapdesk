// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { WorkItem } from '@/types';

// The comment box needs the organisation and session; these tests are about
// the fields above it.
vi.mock('./CommentSection', () => ({ default: () => null }));

import WorkItemDetailContent from './WorkItemDetailContent';

/**
 * A Bug keeps its text and pictures in Repro Steps, not Description. The full
 * view showed them; the pop-up opened from a board did not, so a Bug looked
 * empty there.
 */

afterEach(cleanup);

function bug(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 101,
    title: 'Dates are wrong on the files',
    description: '',
    state: 'Active',
    workItemType: 'Bug',
    areaPath: 'Contoso Ltd',
    project: 'Contoso Ltd',
    createdAt: new Date('2026-01-05T10:00:00Z'),
    updatedAt: new Date('2026-01-05T10:00:00Z'),
    completedWork: 0,
    remainingWork: 0,
    originalEstimate: 0,
    devOpsUrl: '',
    tags: [],
    ...overrides,
  };
}

describe('WorkItemDetailContent: Repro Steps and System Info', () => {
  it('shows a Bug’s Repro Steps, picture included', () => {
    render(
      <WorkItemDetailContent
        workItem={bug({
          reproSteps:
            '<div>See the earlier ticket<br><img src="https://dev.azure.com/example/_apis/wit/attachments/abc?fileName=image.png" alt="Screenshot"></div>',
        })}
        comments={[]}
      />
    );
    expect(screen.getByText('Repro Steps')).toBeTruthy();
    expect(screen.getByText('See the earlier ticket')).toBeTruthy();
    expect(screen.getByAltText('Screenshot')).toBeTruthy();
  });

  it('shows System Info when there is some', () => {
    render(
      <WorkItemDetailContent
        workItem={bug({ systemInfo: '<p>Edge on Windows 11</p>' })}
        comments={[]}
      />
    );
    expect(screen.getByText('System Info')).toBeTruthy();
    expect(screen.getByText('Edge on Windows 11')).toBeTruthy();
  });

  it('shows neither card when the fields are empty', () => {
    render(<WorkItemDetailContent workItem={bug()} comments={[]} />);
    expect(screen.queryByText('Repro Steps')).toBeNull();
    expect(screen.queryByText('System Info')).toBeNull();
  });
});
