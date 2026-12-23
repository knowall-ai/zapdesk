// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { PriorityDistributionChart } from './PriorityDistributionChart';
import { priorityDistribution } from '@/lib/priority-distribution';

afterEach(cleanup);

describe('PriorityDistributionChart (#217)', () => {
  it('says so when nothing is open', () => {
    render(<PriorityDistributionChart data={priorityDistribution([])} />);
    expect(screen.getByText('No open tickets')).toBeTruthy();
  });

  it('gives each priority its count and share as text, not colour alone', () => {
    const data = priorityDistribution([
      { status: 'New', priority: 'Urgent' },
      { status: 'Open', priority: 'High' },
      { status: 'Open', priority: 'High' },
      { status: 'Pending' },
    ]);
    render(<PriorityDistributionChart data={data} />);
    const items = within(screen.getByRole('list', { name: 'Open tickets by priority' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual(['Urgent1 (25%)', 'High2 (50%)', 'Normal0 (0%)', 'Low0 (0%)']);
    expect(screen.getByText('1 open ticket has no priority set')).toBeTruthy();
  });
});
