import { rewriteAttachmentUrls } from './attachment-utils';
import { htmlToPlainText, sanitizeUserHtml } from './sanitize-html';

/**
 * Helpers for a rich-text field edited in place (#789): the Resolution, which
 * Azure DevOps stores as HTML and often holds a screenshot.
 *
 * It used to be edited as plain text, so a pasted picture went nowhere and
 * opening a resolution that had one, then saving, stripped it. The editor now
 * keeps the HTML. Pasted pictures go in as inline `data:` images, which the
 * PATCH route uploads as attachments before writing (as for a description).
 */

/** The image kinds a paste may add: the ones the PATCH route will store. */
export const PASTABLE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The largest picture a paste may add, as the route limits it. */
export const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;

/** Where an image's original DevOps URL is kept while it shows through the proxy. */
const ORIGINAL_SRC = 'data-devops-src';

/**
 * Fill `editor` with `html` for editing.
 *
 * Sanitised first. A picture already in the field points at dev.azure.com,
 * which the browser cannot load without a DevOps sign-in, so it is shown
 * through ZapDesk's proxy and its own URL is kept beside it for the save.
 */
export function loadEditorHtml(editor: HTMLElement, html: string | null | undefined): void {
  editor.innerHTML = sanitizeUserHtml(html ?? '');
  for (const img of Array.from(editor.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? '';
    const proxied = rewriteAttachmentUrls(src);
    if (proxied !== src) {
      img.setAttribute(ORIGINAL_SRC, src);
      img.setAttribute('src', proxied);
    }
  }
}

/**
 * The HTML to save from `editor`: each picture back on its DevOps URL,
 * sanitised, and '' when nothing is left but empty markup.
 */
export function readEditorHtml(editor: HTMLElement): string {
  const copy = editor.cloneNode(true) as HTMLElement;
  for (const img of Array.from(copy.querySelectorAll('img'))) {
    const original = img.getAttribute(ORIGINAL_SRC);
    if (original) img.setAttribute('src', original);
    img.removeAttribute(ORIGINAL_SRC);
  }
  const html = sanitizeUserHtml(copy.innerHTML);
  const hasImage = /<img\b/i.test(html);
  return hasImage || htmlToPlainText(html).trim() ? html : '';
}

/** The picture files on a clipboard, from `files` or, failing that, `items`. */
export function clipboardImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []).filter((f) => f.type.startsWith('image/'));
  if (files.length > 0) return files;
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** Why a pasted picture cannot be added, or null when it can. */
export function pastedImageProblem(file: File): string | null {
  if (!PASTABLE_IMAGE_TYPES.includes(file.type)) {
    return 'Only PNG, JPEG, GIF or WebP pictures can be pasted here.';
  }
  if (file.size > MAX_PASTED_IMAGE_BYTES) {
    return `A pasted picture must be ${MAX_PASTED_IMAGE_BYTES / 1024 / 1024} MB or smaller.`;
  }
  return null;
}

/** A file as a `data:` URL. */
/**
 * How long reading a pasted picture may take. The editor is frozen while it
 * reads, so a read that never finishes must not freeze it for good (#789
 * review).
 */
export const PICTURE_READ_TIMEOUT_MS = 15_000;

/** A file as a `data:` URL; rejects if the read fails or takes too long. */
export function fileToDataUrl(
  file: File,
  timeoutMs: number = PICTURE_READ_TIMEOUT_MS
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timer = setTimeout(() => {
      reader.onload = null;
      reader.onerror = null;
      try {
        reader.abort();
      } catch {
        // Already done or never started: nothing to stop.
      }
      reject(new Error('Reading the picture took too long'));
    }, timeoutMs);
    reader.onload = () => {
      clearTimeout(timer);
      resolve(String(reader.result));
    };
    reader.onerror = () => {
      clearTimeout(timer);
      reject(reader.error ?? new Error('Could not read the picture'));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Put `node` where the caret is in `editor`, or at the end when the caret is
 * elsewhere, and leave the caret after it.
 */
export function insertAtCaret(editor: HTMLElement, node: Node): void {
  // A fragment empties as it is inserted, so the caret goes after its last child.
  const last = node.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? node.lastChild : node;
  const selection = editor.ownerDocument.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  if (range && editor.contains(range.commonAncestorContainer)) {
    range.deleteContents();
    range.insertNode(node);
    if (last) {
      range.setStartAfter(last);
      range.collapse(true);
      selection!.removeAllRanges();
      selection!.addRange(range);
    }
  } else {
    editor.appendChild(node);
  }
}

/**
 * Where a paste into `editor` goes: a live copy of the selection at paste
 * time, which later edits move along. Nothing is deleted here: the selection
 * is replaced only once a picture is actually in, so a refused or unreadable
 * picture leaves the text as it was (#789 review). Null when the caret is not
 * in `editor`.
 */
export function pasteAnchor(editor: HTMLElement): Range | null {
  const selection = editor.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return null;
  return range.cloneRange();
}

/** Plain text as text and line breaks, so a paste brings no markup with it. */
export function textFragment(doc: Document, text: string): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((line, index) => {
      if (index > 0) fragment.appendChild(doc.createElement('br'));
      if (line) fragment.appendChild(doc.createTextNode(line));
    });
  return fragment;
}
