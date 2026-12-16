'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** The picture the viewer is showing. */
export interface ViewedImage {
  src: string;
  alt: string;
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
 * Escape closes this viewer and only this viewer. The ticket dialog listens
 * for Escape on `document` too, so the key is caught in the capture phase and
 * stopped there, the same way `RequiredFieldsDialog` does it.
 */
export default function ImageViewer({ image, onClose }: ImageViewerProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
        return;
      }
      // The close button is the only control, so Tab stays on it rather than
      // walking out to the page behind.
      if (event.key === 'Tab') {
        event.preventDefault();
        closeRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // Focus moves in on open and goes back where it came from on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return createPortal(
    <div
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

/**
 * Opens a picture full screen when one inside the given content is clicked.
 *
 * Spread `onClick` on the element that holds the HTML and render `viewer`
 * next to it. A picture inside a link is left alone so the link still works,
 * and nothing happens while the content is being edited.
 */
export function useImageViewer(enabled = true) {
  const [image, setImage] = useState<ViewedImage | null>(null);
  const close = useCallback(() => setImage(null), []);

  const onClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!enabled) return;
      const target = event.target;
      if (!(target instanceof HTMLImageElement)) return;
      if (target.closest('a')) return;
      const src = target.currentSrc || target.src;
      if (!src) return;
      event.preventDefault();
      event.stopPropagation();
      setImage({ src, alt: target.alt });
    },
    [enabled]
  );

  const viewer = image ? <ImageViewer image={image} onClose={close} /> : null;
  return { onClick, viewer };
}
