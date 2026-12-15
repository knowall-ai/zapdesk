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

  const report = () => {
    const editor = editorRef.current;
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
    try {
      for (const file of images) {
        const problem = pastedImageProblem(file);
        if (problem) {
          setPasteError(problem);
          continue;
        }
        try {
          const img = editor.ownerDocument.createElement('img');
          img.setAttribute('src', await fileToDataUrl(file));
          img.setAttribute('alt', 'Pasted image');
          insertAtCaret(editor, img);
        } catch {
          setPasteError('Could not read the pasted picture.');
        }
      }
      report();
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
          contentEditable
          suppressContentEditableWarning
          onInput={report}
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
