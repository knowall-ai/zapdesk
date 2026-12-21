'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Numbers each edit of a field, so late callbacks from an edit that has ended
 * are ignored (#789 review).
 *
 * A pasted picture is read asynchronously and still reports when it is done,
 * even after its editor unmounted, so a tab switch keeps it. Cancel, though,
 * ends the edit: a read finishing after that, or after Edit was opened again,
 * must not put the discarded text and picture into the new draft.
 */
export function useEditSession() {
  const [session, setSession] = useState(0);
  const current = useRef(session);
  useEffect(() => {
    current.current = session;
  }, [session]);

  /** Start or end an edit: callbacks bound to the previous one stop working. */
  const next = useCallback(() => {
    current.current += 1;
    setSession(current.current);
  }, []);

  /** `fn`, but only while the edit it was bound in is still the current one. */
  const bind = useCallback(
    <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (current.current === session) fn(...args);
      },
    [session]
  );

  /** Whether the edit current at this render is still the current one. */
  const owns = useCallback(() => current.current === session, [session]);

  return { next, bind, owns };
}
