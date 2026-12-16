'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** The picture the viewer is showing. */
export interface ViewedImage {
  src: string;
  alt: string;
  /** The picture in the page it was opened from; focus goes back there. */
  opener?: HTMLElement;
}

/** The picture the open viewer came from, while one is open. */
let openViewerOpener: HTMLElement | null = null;

/**
 * Where a dialog opening now should send focus when it closes.
 *
 * Normally that is whatever has focus. But a dialog can open over the image
 * viewer -- the required-fields prompt arrives when a status lookup started
 * earlier comes back -- and the viewer then closes itself, taking its close
 * button with it. Handing back the picture the viewer was opened from gives
 * that dialog a return target that is still in the page afterwards.
 */
export function focusReturnTarget(): HTMLElement | null {
  const active = document.activeElement as HTMLElement | null;
  if (openViewerOpener && active?.closest('[data-image-viewer]')) return openViewerOpener;
  return active;
}

interface ImageViewerProps {
  image: ViewedImage;
  onClose: () => void;
}

/**
 * A picture from a ticket, shown full screen (#796).
 *
 * Inline pictures are shrunk to the width of the text, so a screenshot's fine
 * print is often unreadable. This shows the same picture as large as the
 * window allows, over everything else, and closing it leaves the page -- or
 * the ticket dialog it was opened from -- exactly as it was.
 *
 * The viewer is the top layer while it is open, and it owns the keyboard:
 *
 * - Escape closes this viewer and only this viewer. The ticket dialog, and
 *   the required-fields prompt, listen for Escape on `document` too, so the
 *   key is caught in the capture phase and stopped there -- immediately, so a
 *   prompt that registered on `document` after the viewer opened never sees
 *   it either.
 * - If another dialog takes focus while the viewer is open -- the
 *   required-fields prompt can appear when a status lookup the user started
 *   earlier comes back -- the viewer closes and leaves focus where that dialog
 *   put it, so the layer that is visible is the one that has the keyboard.
 */
export default function ImageViewer({ image, onClose }: ImageViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Set when focus was taken by something else; it is left there on close.
  const focusTaken = useRef(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      // The close button is the only control, so Tab stays on it rather than
      // walking out to the page behind.
      if (event.key === 'Tab') {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current?.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) return;
      focusTaken.current = true;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [onClose]);

  // Focus moves in on open and goes back to the picture on close -- unless
  // another dialog took it, in which case it stays with that dialog.
  const opener = image.opener;
  useEffect(() => {
    const previous = opener ?? (document.activeElement as HTMLElement | null);
    openViewerOpener = previous;
    closeRef.current?.focus();
    return () => {
      if (openViewerOpener === previous) openViewerOpener = null;
      if (!focusTaken.current && previous?.isConnected) previous.focus();
    };
  }, [opener]);

  return createPortal(
    <div
      ref={rootRef}
      data-image-viewer=""
      role="dialog"
      aria-modal="true"
      aria-label={image.alt ? `Image: ${image.alt}` : 'Image'}
      className="fixed inset-0 z-[300] flex items-center justify-center bg-black/90 p-4"
      // A click anywhere but the picture closes it. Stopped so the click
      // doesn't also reach the ticket dialog's backdrop underneath.
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <button
        ref={closeRef}
        type="button"
        onClick={onClose}
        aria-label="Close image"
        title="Close (Esc)"
        className="absolute top-4 right-4 rounded-full bg-black/60 p-2 text-white transition-colors hover:bg-black/80 focus:ring-2 focus:ring-[var(--color-ring)] focus:outline-none"
      >
        <X size={24} aria-hidden="true" />
      </button>
      {/* eslint-disable-next-line @next/next/no-img-element -- an attachment through the proxy, at whatever size it is */}
      <img
        src={image.src}
        alt={image.alt}
        className="max-h-full max-w-full object-contain"
        style={{ cursor: 'zoom-out' }}
        onClick={onClose}
      />
    </div>,
    document.body
  );
}

/** Marks the pictures this hook made keyboard-reachable, so it can undo it. */
const ZOOMABLE = 'data-zoomable';

/** A picture that opens full screen: an image that is not inside a link. */
function zoomableImage(target: EventTarget | null): HTMLImageElement | null {
  if (!(target instanceof HTMLImageElement)) return null;
  if (target.closest('a')) return null;
  return target.currentSrc || target.src ? target : null;
}

/**
 * Opens a picture full screen when one inside the given content is clicked,
 * or focused and opened with Enter or Space.
 *
 * Put `ref`, `onClick` and `onKeyDown` on the element that holds the HTML
 * and render `viewer` next to it. A picture inside a link is left alone so the
 * link still works, and nothing happens while the content is being edited.
 *
 * The sanitiser does not let ticket HTML carry `tabindex` or `role`, and that
 * contract stays as it is: the pictures are made focusable here, after the
 * HTML is in the page, and the marks are taken off again when editing starts
 * -- an editable description is saved from its own markup, and they must not
 * go with it.
 */
export function useImageViewer(
  enabled = true,
  /** The content's own ref, when it already has one. */
  contentRef?: React.RefObject<HTMLElement | null>
) {
  const [image, setImage] = useState<ViewedImage | null>(null);
  const close = useCallback(() => setImage(null), []);
  const ownRef = useRef<HTMLElement | null>(null);
  const ref = contentRef ?? ownRef;

  // Runs after every render: the HTML is replaced whenever its content
  // changes, and the new pictures need marking too.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    for (const img of root.querySelectorAll('img')) {
      if (enabled && zoomableImage(img)) {
        if (img.hasAttribute(ZOOMABLE)) continue;
        img.setAttribute(ZOOMABLE, '');
        img.setAttribute('tabindex', '0');
        img.setAttribute('role', 'button');
        img.setAttribute(
          'aria-label',
          img.alt ? `View image full screen: ${img.alt}` : 'View image full screen'
        );
      } else if (img.hasAttribute(ZOOMABLE)) {
        for (const name of [ZOOMABLE, 'tabindex', 'role', 'aria-label']) img.removeAttribute(name);
      }
    }
  });

  const open = useCallback(
    (event: React.SyntheticEvent<HTMLElement>) => {
      if (!enabled) return;
      const img = zoomableImage(event.target);
      if (!img) return;
      event.preventDefault();
      event.stopPropagation();
      setImage({ src: img.currentSrc || img.src, alt: img.alt, opener: img });
    },
    [enabled]
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Enter' || event.key === ' ') open(event);
    },
    [open]
  );

  const viewer = image ? <ImageViewer image={image} onClose={close} /> : null;
  return { ref, onClick: open, onKeyDown, viewer };
}
