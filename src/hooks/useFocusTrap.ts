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
 *   focus right now (disabled, hidden and inert ones are skipped, so it still
 *   works mid-write).
 * - Focus that lands behind it by any other route is pulled back in.
 * - Everything outside its layer is `inert`, so a screen reader agrees with
 *   `aria-modal` and a click or a stray focus() cannot reach the page either.
 *   That includes content added to the page while it is open.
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
  if (!top || !top.isConnected) {
    observer?.disconnect();
    return;
  }
  observer?.observe(document.body, { childList: true, subtree: true });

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

/**
 * Content added to the page while a dialog is open -- a toast, a panel a
 * parent renders late -- would otherwise sit outside `inert` until the stack
 * next changed (#834). Inertness covers an element's descendants, not its
 * siblings, so every new element beside the path down to the top dialog's
 * layer is made inert as it arrives. Only childList is watched: the `inert`
 * attributes this module sets never wake it.
 */
const observer =
  typeof MutationObserver === 'undefined'
    ? null
    : new MutationObserver((records) => {
        const top = stack[stack.length - 1];
        if (!top || !top.isConnected) return;
        const layer = top.closest(`[${MODAL_LAYER_ATTRIBUTE}]`) ?? top;
        for (const record of records) {
          const parent = record.target;
          // Inside the layer (dialog content re-rendering) or off the path.
          if (parent === layer || !parent.contains(layer)) continue;
          for (const added of record.addedNodes) {
            if (!(added instanceof Element) || !added.isConnected) continue;
            if (added.contains(layer)) {
              // The layer itself moved: work the background out afresh.
              applyInert();
              return;
            }
            if (added.parentNode !== parent || added.hasAttribute('inert')) continue;
            added.setAttribute('inert', '');
            madeInert.add(added);
          }
        }
      });

/** Controls the browser disables through a `<fieldset disabled>` (#834). */
const FORM_CONTROL = 'button, input, select, textarea';

/**
 * Whether a control inside the dialog can actually take focus right now
 * (#834). A selector match alone is not enough: a control that is disabled
 * (itself or through a fieldset), hidden, inert, or folded into a closed
 * `<details>` cannot be focused, so wrapping Shift+Tab onto it would leave
 * focus where it was instead of wrapping.
 */
function canTakeFocus(element: HTMLElement, dialog: HTMLElement): boolean {
  if (element.tabIndex < 0 || element.hasAttribute('disabled')) return false;
  if (element.matches('input[type="hidden"]')) return false;
  const style = getComputedStyle(element);
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;

  const formControl = element.matches(FORM_CONTROL);
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute('inert') || node.hasAttribute('hidden')) return false;
    if (getComputedStyle(node).display === 'none') return false;
    const parent: Element | null = node.parentElement;
    // Only a closed <details>' own summary is rendered.
    if (
      parent instanceof HTMLDetailsElement &&
      !parent.open &&
      node !== parent.querySelector(':scope > summary')
    ) {
      return false;
    }
    // A disabled fieldset disables its controls, except in its first legend.
    if (
      formControl &&
      node !== element &&
      node instanceof HTMLFieldSetElement &&
      node.disabled &&
      !node.querySelector(':scope > legend')?.contains(element)
    ) {
      return false;
    }
    if (node === dialog) break;
  }
  return true;
}

function focusableIn(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) =>
    canTakeFocus(element, dialog)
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
