// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import PreferencesSettings from './PreferencesSettings';
import { STORAGE_KEY as VIEW_KEY, DEFAULT_VIEW_IDS, saveDefaultView } from '@/lib/default-view';
import { STORAGE_KEY as ORDER_KEY } from '@/lib/comment-order';

// The preferences on the Settings page (#126) are the same choices made from
// the sidebar star and the conversation's order button, kept in the same place.

describe('PreferencesSettings (#126)', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  const viewSelect = () => screen.getByLabelText('Tickets page opens on') as HTMLSelectElement;
  const orderSelect = () => screen.getByLabelText('Ticket conversations') as HTMLSelectElement;

  it('shows the usual view and oldest first when nothing is saved', () => {
    render(<PreferencesSettings />);
    expect(viewSelect().value).toBe('');
    expect(screen.getByRole('option', { name: 'Default (All open tickets)' })).toBeTruthy();
    // The default option plus every view that can be the default
    expect(viewSelect().options).toHaveLength(DEFAULT_VIEW_IDS.length + 1);
    expect(orderSelect().value).toBe('oldest');
  });

  it('shows what is already saved', () => {
    window.localStorage.setItem(VIEW_KEY, 'unassigned');
    window.localStorage.setItem(ORDER_KEY, 'newest');
    render(<PreferencesSettings />);
    expect(viewSelect().value).toBe('unassigned');
    expect(orderSelect().value).toBe('newest');
  });

  it('saves a default view, and clears it when Default is chosen again', () => {
    render(<PreferencesSettings />);
    fireEvent.change(viewSelect(), { target: { value: 'your-active' } });
    expect(window.localStorage.getItem(VIEW_KEY)).toBe('your-active');
    expect(viewSelect().value).toBe('your-active');

    fireEvent.change(viewSelect(), { target: { value: '' } });
    expect(window.localStorage.getItem(VIEW_KEY)).toBeNull();
    expect(viewSelect().value).toBe('');
  });

  it('saves the conversation order', () => {
    render(<PreferencesSettings />);
    fireEvent.change(orderSelect(), { target: { value: 'newest' } });
    expect(window.localStorage.getItem(ORDER_KEY)).toBe('newest');
    expect(orderSelect().value).toBe('newest');
  });

  it('follows a change made elsewhere, such as the sidebar star', () => {
    render(<PreferencesSettings />);
    act(() => saveDefaultView('closed'));
    expect(viewSelect().value).toBe('closed');
  });
});
