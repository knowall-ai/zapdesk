'use client';

import { useEffect, useRef, useState } from 'react';
import {
  clipboardImages,
  fileToDataUrl,
  insertAtCaret,
  loadEditorHtml,
  pasteAnchor,
  pastedImageProblem,
  readEditorHtml,
  textFragment,
} from '@/lib/rich-field';

interface RichFieldEditorProps {
  /** The field's HTML when editing starts. Read once, on mount. */
  initialHtml?: string;
  /** The HTML to save, sanitised, after every change. */
  onChange: (html: string) => void;
  /** Names the box for screen readers. */
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  /**
   * A pasted picture is being read. The parent keeps Save disabled meanwhile:
   * a save then would send the draft without it (#789 review).
   */
  onPendingChange?: (pending: boolean) => void;
  /**
   * Frozen while a save is on its way: a change made then would not be in the
   * request, and would be lost when the save closed the editor (#789 review).
   */
  readOnly?: boolean;
  /**
   * Set by the editor to its element on every mount, and left pointing at it
   * after unmount. A remounted editor (a tab switch in the full view) is a new
   * instance; this is how a picture read by the old one reaches the newest
   * editor's content instead of an older snapshot (#789 review).
   */
  latestEditor?: { current: HTMLElement | null };
  /**
   * Whether the edit this editor belongs to is still open. A picture read
   * after Cancel is dropped before it touches any editor (#789 review).
   */
  isCurrent?: () => boolean;
}

/**
 * An in-place editor for a field Azure DevOps keeps as HTML, the Resolution
 * (#789). Its pictures stay, and a picture can be pasted in: it goes in as an
 * inline image, which the save uploads to DevOps as an attachment. Pasted text
 * arrives as plain text, so no markup comes in from the clipboard.
 */
export default function RichFieldEditor({
  initialHtml,
  onChange,
  label,
  placeholder,
  autoFocus = false,
  onPendingChange,
  readOnly = false,
  latestEditor,
  isCurrent = () => true,
}: RichFieldEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const [isEmpty, setIsEmpty] = useState(!initialHtml);
  const [pasteError, setPasteError] = useState<string | null>(null);
  // A pasted picture is being read. The editor is frozen meanwhile, so nothing
  // can change between the paste and the picture going in (#789 review).
  const [isReading, setIsReading] = useState(false);
  const frozen = readOnly || isReading;

  // Filled once: React re-rendering the content would move the caret and
  // undo the user's edits, so the DOM owns it from here on.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    loadEditorHtml(editor, initialHtml);
    if (latestEditor) latestEditor.current = editor;
    setIsEmpty(readEditorHtml(editor) === '');
    if (autoFocus) editor.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Tell the parent what `editor` now holds; the mounted editor by default. */
  const report = (editor: HTMLElement | null = editorRef.current) => {
    if (!editor) return;
    const html = readEditorHtml(editor);
    setIsEmpty(html === '');
    onChange(html);
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const editor = editorRef.current;
    if (!editor) return;
    // Always handled here: the browser's own paste would bring the
    // clipboard's markup with it.
    e.preventDefault();
    if (frozen) return;
    const images = clipboardImages(e.clipboardData);
    if (images.length === 0) {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (text) {
        insertAtCaret(editor, textFragment(editor.ownerDocument, text));
        report();
      }
      return;
    }
    setPasteError(null);
    // The pictures go where the paste was. The selection then is kept as a
    // live range that follows later edits, so a picture read after the caret
    // moved still lands there and deletes nothing selected meanwhile. That
    // range is replaced only by the first picture that actually goes in, so a
    // refused or unreadable picture deletes nothing (#789 review).
    const anchor = pasteAnchor(editor);
    let replacedSelection = false;
    setIsReading(true);
    onPendingChange?.(true);
    try {
      for (const file of images) {
        const problem = pastedImageProblem(file);
        if (problem) {
          setPasteError(problem);
          continue;
        }
        let src: string;
        try {
          src = await fileToDataUrl(file);
        } catch {
          setPasteError('Could not read the pasted picture.');
          continue;
        }
        // Cancelled meanwhile: the picture belongs to an edit that is over,
        // and must not touch the DOM of one opened since (#789 review).
        if (!isCurrent()) return;
        // The editor may have unmounted (a tab switch in the full view) and a
        // new one mounted, where the user may type. The picture goes into
        // the newest editor, whose content is the latest draft, so an older
        // snapshot never replaces it.
        const target: HTMLElement = latestEditor?.current ?? editorRef.current ?? editor;
        const img = target.ownerDocument.createElement('img');
        img.setAttribute('src', src);
        img.setAttribute('alt', 'Pasted image');
        if (target === editor && anchor && editor.contains(anchor.startContainer)) {
          if (!replacedSelection) {
            anchor.deleteContents();
            replacedSelection = true;
          }
          anchor.insertNode(img);
          anchor.setStartAfter(img);
          anchor.collapse(true);
        } else {
          target.appendChild(img);
        }
        // Reported per picture, so a switch between two reads loses neither.
        report(target);
        // A newer, mounted editor updates its own state (the placeholder) too.
        if (target !== editorRef.current && target.isConnected) {
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    } finally {
      setIsReading(false);
      onPendingChange?.(false);
    }
  };

  return (
    <div>
      <div className="relative">
        {isEmpty && placeholder && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-2 left-3 text-sm"
            style={{ color: 'var(--text-muted)' }}
          >
            {placeholder}
          </span>
        )}
        <div
          ref={editorRef}
          role="textbox"
          aria-multiline="true"
          aria-label={label}
          contentEditable={!frozen}
          aria-readonly={frozen || undefined}
          aria-busy={isReading || undefined}
          suppressContentEditableWarning
          onInput={() => report()}
          onPaste={handlePaste}
          className="input prose prose-sm prose-invert user-content min-h-[5rem] w-full max-w-none text-sm"
          style={{ color: 'var(--text-secondary)' }}
        />
      </div>
      <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
        Paste a screenshot with Ctrl+V.
      </p>
      {pasteError && (
        <p role="alert" className="mt-1 text-sm" style={{ color: 'var(--priority-urgent)' }}>
          {pasteError}
        </p>
      )}
    </div>
  );
}
