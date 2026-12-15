'use client';

import { useEffect, useRef, useState } from 'react';
import {
  clipboardImages,
  fileToDataUrl,
  insertAtCaret,
  loadEditorHtml,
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
}: RichFieldEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const [isEmpty, setIsEmpty] = useState(!initialHtml);
  const [pasteError, setPasteError] = useState<string | null>(null);

  // Filled once: React re-rendering the content would move the caret and
  // undo the user's edits, so the DOM owns it from here on.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    loadEditorHtml(editor, initialHtml);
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
    if (readOnly) return;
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
    onPendingChange?.(true);
    // The editor may unmount while a picture is read (a tab switch in the full
    // view) and a new one mount in its place. The picture goes into whichever
    // is current, or into this detached one, which still holds the draft, so
    // reporting it keeps the picture in the parent's draft (#789 review).
    let target: HTMLElement = editor;
    try {
      for (const file of images) {
        const problem = pastedImageProblem(file);
        if (problem) {
          setPasteError(problem);
          continue;
        }
        try {
          const src = await fileToDataUrl(file);
          target = editorRef.current ?? editor;
          const img = target.ownerDocument.createElement('img');
          img.setAttribute('src', src);
          img.setAttribute('alt', 'Pasted image');
          insertAtCaret(target, img);
        } catch {
          setPasteError('Could not read the pasted picture.');
        }
      }
      report(editorRef.current ?? target);
    } finally {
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
          contentEditable={!readOnly}
          aria-readonly={readOnly || undefined}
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
