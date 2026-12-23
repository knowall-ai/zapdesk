// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { WorkItem } from '@/types';

// The comment box and the required-fields check need the organisation; these
// tests are about the Mitigation card.
vi.mock('./CommentSection', () => ({ default: () => null }));
vi.mock('./MissingRequiredFields', () => ({ default: () => null }));

import WorkItemDetailContent from './WorkItemDetailContent';

/**
 * #791: the pop-up opened from a board shows and edits a Risk's Mitigation as
 * HTML too, so its pictures are shown and kept.
 */

afterEach(cleanup);

function risk(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 102,
    title: 'Supplier may miss the deadline',
    description: '',
    state: 'Active',
    workItemType: 'Risk',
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

const MITIGATION =
  '<p>Second supplier on standby</p><img alt="Plan" src="https://dev.azure.com/example/_apis/wit/attachments/abc?fileName=plan.png"><script>alert(1)</script>';

describe('WorkItemDetailContent: rich Mitigation', () => {
  it('shows the mitigation as sanitised HTML, picture included', () => {
    const { container } = render(
      <WorkItemDetailContent workItem={risk({ mitigation: MITIGATION })} comments={[]} />
    );
    expect(screen.getByText('Second supplier on standby')).toBeTruthy();
    expect(screen.getByAltText('Plan')).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
  });

  it('edits the HTML in the rich editor, keeping the picture', () => {
    render(
      <WorkItemDetailContent
        workItem={risk({ mitigation: MITIGATION })}
        comments={[]}
        onUpdate={vi.fn().mockResolvedValue(undefined)}
      />
    );
    fireEvent.click(screen.getByTitle('Edit mitigation'));
    const editor = screen.getByRole('textbox', { name: 'Mitigation' });
    expect(editor.textContent).toContain('Second supplier on standby');
    expect(editor.querySelector('img')).not.toBeNull();
  });
});
