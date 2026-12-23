// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import ActivityLegend from './ActivityLegend';
import { ACTIVITY_WINDOW_MS, RECENT_ACTIVITY_WINDOW_MS } from '@/lib/activity-summary';
import {
  ACTIVITY_HIGHLIGHT_COLOR,
  PR_ACTIVITY_COLORS,
  RECENT_HIGHLIGHT_COLOR,
} from '@/lib/activity-colors';

/**
 * The legend explains the card rings (#684). Its hours come from the same
 * windows the highlighting uses, so these tests derive the expected numbers
 * from those constants rather than repeating them.
 */
afterEach(cleanup);

const hours = (ms: number) => ms / (60 * 60 * 1000);

describe('ActivityLegend', () => {
  it('names the green tier with the 24-hour window', () => {
    render(<ActivityLegend />);
    expect(
      screen.getByText(`Green: activity in the last ${hours(ACTIVITY_WINDOW_MS)} working hours`)
    ).toBeDefined();
  });

  it('names the amber tier with the 72-hour window', () => {
    render(<ActivityLegend />);
    expect(
      screen.getByText(
        `Amber: older activity, within ${hours(RECENT_ACTIVITY_WINDOW_MS)} working hours`
      )
    ).toBeDefined();
  });

  it('names the purple ring cards get for pull request activity', () => {
    render(<ActivityLegend />);
    expect(screen.getByText('Purple: pull request activity')).toBeDefined();
  });

  it('draws each swatch in the colour the cards are ringed with, green first', () => {
    render(<ActivityLegend />);
    const items = within(screen.getByTestId('activity-legend')).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    const swatches = items.map((li) => (li.querySelector('span') as HTMLElement).style.boxShadow);
    expect(swatches[0]).toContain(ACTIVITY_HIGHLIGHT_COLOR);
    expect(swatches[1]).toContain(RECENT_HIGHLIGHT_COLOR);
    expect(swatches[2]).toContain(PR_ACTIVITY_COLORS.merged);
  });

  it('hides the swatches from screen readers, which get the words instead', () => {
    render(<ActivityLegend />);
    const legend = screen.getByRole('list', { name: 'Card activity highlights' });
    legend.querySelectorAll('li > span').forEach((swatch) => {
      expect(swatch.getAttribute('aria-hidden')).toBe('true');
    });
  });
});
