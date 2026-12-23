import { useEffect, useRef, type RefObject } from 'react';

/**
 * Keeps keyboard focus, and assistive technology, inside an open modal dialog
 * (#664).
 *
 * `aria-modal="true"` tells a screen reader the page behind is unavailable,
 * but it moves nothing and blocks nothing: Tab walked out past a dialog's last
 * control onto the organisation switcher, the board and the sidebar. Each
 * dialog had grown its own half of the answer -- one moved focus in, one also
 * wrapped Tab, the image viewer kept Tab on its one button -- so this is the
 * one mechanism they all share.
 *
 * While the dialog is the topmost one open:
 *
 * - Tab and Shift+Tab wrap between the first and last control that can take
 *   focus right now (disabled ones are skipped, so it still works mid-write).
 * - Focus that lands behind it by any other route is pulled back in.
 * - Everything outside its layer is `inert`, so a screen reader agrees with
 *   `aria-modal` and a click or a stray focus() cannot reach the page either.
 *
 * Dialogs stack: the required-fields prompt opens over the ticket dialog, and
 * either can open over the image viewer. Only the topmost one acts, and when
 * it closes the one beneath takes over again -- including its own `inert`
 * background, which is worked out afresh each time the stack changes.
 *
 * Escape is deliberately left to each dialog: they differ in what it does (the
 * prompt refuses to close mid-write) and in which of them it reaches.
 */

/** What can take keyboard focus inside a dialog. */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Marks the element a dialog's `inert` background is measured from: its
 * overlay, holding the backdrop and the dialog. Without it the backdrop would
 * be a sibling of the dialog and made inert too -- and an inert backdrop can
 * no longer be clicked to close.
 */
export const MODAL_LAYER_ATTRIBUTE = 'data-modal-layer';

/** Open dialogs, bottom first. Only the last one acts. */
const stack: HTMLElement[] = [];
/** Elements this module made inert, so it only ever undoes its own. */
const madeInert = new Set<Element>();

function isTop(dialog: HTMLElement): boolean {
  return stack[stack.length - 1] === dialog;
}

/**
 * Make everything but the topmost dialog's layer inert, and undo whatever an
 * earlier top made inert. Run whenever the stack changes, so a dialog closing
 * out of order -- the image viewer closes itself when a prompt opens over it --
 * still leaves the right background behind.
 */
function applyInert() {
  for (const element of madeInert) element.removeAttribute('inert');
  madeInert.clear();

  const top = stack[stack.length - 1];
  if (!top || !top.isConnected) return;

  // Every sibling of the layer and of each of its ancestors, up to <body>:
  // that is all of the page except the path down to this dialog.
  let node: Element = top.closest(`[${MODAL_LAYER_ATTRIBUTE}]`) ?? top;
  while (node.parentElement && node !== document.body) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || sibling.hasAttribute('inert')) continue;
      sibling.setAttribute('inert', '');
      madeInert.add(sibling);
    }
    node = node.parentElement;
  }
}

function push(dialog: HTMLElement) {
  // A dialog nested inside another one is above it, whichever effect ran
  // first: React runs a child's effects before its parent's.
  const below = stack.findIndex((open) => dialog.contains(open));
  if (below === -1) stack.push(dialog);
  else stack.splice(below, 0, dialog);
  applyInert();
}

function remove(dialog: HTMLElement) {
  const index = stack.indexOf(dialog);
  if (index !== -1) stack.splice(index, 1);
  applyInert();
}

function focusableIn(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => !element.hasAttribute('disabled') && element.tabIndex >= 0
  );
}

export interface FocusTrapOptions {
  /** Whether the dialog is open. Defaults to true, for dialogs that unmount. */
  active?: boolean;
  /**
   * Move focus to the dialog element on open and back where it came from on
   * close. Defaults to true; a dialog that places focus itself turns it off.
   */
  manageFocus?: boolean;
  /**
   * Where focus goes back to on close. Defaults to whatever had focus when the
   * dialog opened. Read once, on open.
   */
  returnFocusTo?: () => HTMLElement | null;
  /**
   * Called when focus lands outside the dialog, instead of pulling it back.
   * Unlike the pull-back it is called even when another dialog has opened
   * over this one: that is how the image viewer gets out of the way of a
   * prompt that arrives while it is showing.
   */
  onFocusOutside?: () => void;
}

export function useFocusTrap(
  dialogRef: RefObject<HTMLElement | null>,
  { active = true, manageFocus = true, returnFocusTo, onFocusOutside }: FocusTrapOptions = {}
) {
  // Read through refs so a caller passing inline functions does not tear the
  // trap down -- and send focus back -- on every render.
  const returnFocusToRef = useRef(returnFocusTo);
  const onFocusOutsideRef = useRef(onFocusOutside);
  useEffect(() => {
    returnFocusToRef.current = returnFocusTo;
    onFocusOutsideRef.current = onFocusOutside;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!active || !dialog) return;

    // Before anything moves focus, so it is the opener that is remembered.
    const previous = manageFocus
      ? (returnFocusToRef.current?.() ?? (document.activeElement as HTMLElement | null))
      : null;

    push(dialog);
    // Not when it was slotted in beneath a dialog already open inside it.
    if (manageFocus && isTop(dialog)) dialog.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !isTop(dialog)) return;
      const controls = focusableIn(dialog);
      if (controls.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = controls[0];
      const last = controls[controls.length - 1];
      const focused = document.activeElement;
      const inside = focused instanceof Node && dialog.contains(focused);
      if (event.shiftKey && (!inside || focused === first || focused === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || focused === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || dialog.contains(event.target)) return;
      if (onFocusOutsideRef.current) {
        onFocusOutsideRef.current();
        return;
      }
      if (!isTop(dialog)) return;
      (focusableIn(dialog)[0] ?? dialog).focus();
    };

    // Capture phase, so the dialog decides before anything in the page does.
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      remove(dialog);
      // The opener can be gone by now -- a deleted ticket's row, a card that
      // moved column -- so this is only ever a best effort.
      if (previous?.isConnected) previous.focus();
    };
  }, [active, manageFocus, dialogRef]);
}
