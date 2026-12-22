'use client';

import { useRef, useState } from 'react';

/**
 * Saves a work item's tags one change at a time, each on top of the last
 * (#833).
 *
 * A tag typed and then left is saved on blur (#747, #828). Clicking a chip's
 * remove button is such a blur: the addition starts first, and the removal
 * used to be dropped because a save was already running. Now the removal waits
 * for the addition and is applied to the tags as that save left them, so both
 * reach DevOps, in order.
 *
 * `tags` and `onTagsChange` are the current ones from the caller. A change
 * returns the new tag list from the current one, or `null` for no save.
 */
export function useTagSaves(
  tags: string[],
  onTagsChange: ((tags: string[]) => Promise<void>) | undefined
) {
  const [isSavingTags, setIsSavingTags] = useState(false);
  // Read synchronously, so a blur that lands in the same tick as Enter cannot
  // save the tag a second time before the state above re-renders (#747, #828).
  const pending = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // The tags the next queued change starts from: those the last save in this
  // run left, which the caller may not have re-rendered with yet.
  const latest = useRef<string[]>([]);

  /** Whether a save is running or waiting. */
  const isBusy = () => pending.current > 0;

  /**
   * Queues a change behind any running save. Resolves to whether it was saved;
   * the caller has already shown the error when it was not.
   */
  const saveTags = (change: (current: string[]) => string[] | null): Promise<boolean> => {
    if (!onTagsChange) return Promise.resolve(false);
    if (pending.current === 0) latest.current = tags;
    pending.current += 1;
    setIsSavingTags(true);
    const run = async () => {
      try {
        const next = change(latest.current);
        if (!next) return false;
        await onTagsChange(next);
        latest.current = next;
        return true;
      } catch {
        return false;
      } finally {
        pending.current -= 1;
        if (pending.current === 0) setIsSavingTags(false);
      }
    };
    const result = queue.current.then(run);
    queue.current = result;
    return result;
  };

  return { isSavingTags, isBusy, saveTags };
}
