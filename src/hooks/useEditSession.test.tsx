// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEditSession } from './useEditSession';

/**
 * #789 review: a pasted picture read after Cancel must not reach the next
 * edit's draft, while one read across a tab switch still must.
 */
describe('useEditSession', () => {
  it('passes calls through while the edit is current', () => {
    const fn = vi.fn();
    const { result } = renderHook(() => useEditSession());
    const bound = result.current.bind(fn);

    bound('draft');
    expect(fn).toHaveBeenCalledWith('draft');
  });

  it('ignores calls bound in an edit that has ended', () => {
    const fn = vi.fn();
    const { result } = renderHook(() => useEditSession());
    const stale = result.current.bind(fn);

    act(() => result.current.next());
    stale('discarded');
    expect(fn).not.toHaveBeenCalled();

    result.current.bind(fn)('fresh');
    expect(fn).toHaveBeenCalledWith('fresh');
  });
});
