// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  clipboardImages,
  fileToDataUrl,
  PICTURE_READ_TIMEOUT_MS,
  loadEditorHtml,
  pastedImageProblem,
  readEditorHtml,
  textFragment,
} from './rich-field';

/**
 * #789: the Resolution is edited as HTML, so its pictures survive an edit and
 * a picture can be pasted in.
 */

const DEVOPS_IMAGE =
  'https://dev.azure.com/KnowAllTest/Contoso/_apis/wit/attachments/0f8fad5b-d9cb-469f-a165-70867728950e?fileName=screen.png';

function editor(): HTMLDivElement {
  return document.createElement('div');
}

describe('loadEditorHtml / readEditorHtml', () => {
  it('shows an existing picture through the proxy and saves its DevOps URL', () => {
    const el = editor();
    loadEditorHtml(el, `<p>Restarted the service</p><img src="${DEVOPS_IMAGE}" alt="screen">`);

    const shown = el.querySelector('img')!.getAttribute('src')!;
    expect(shown.startsWith('/api/devops/attachments/0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(
      true
    );

    const saved = readEditorHtml(el);
    expect(saved).toContain(`src="${DEVOPS_IMAGE.replace(/&/g, '&amp;')}"`);
    expect(saved).toContain('Restarted the service');
    expect(saved).not.toContain('data-devops-src');
  });

  it('drops script and event handlers on the way in and out', () => {
    const el = editor();
    loadEditorHtml(el, '<p>ok</p><img src="x" onerror="alert(1)"><script>alert(2)</script>');
    el.insertAdjacentHTML('beforeend', '<span onclick="alert(3)">hi</span>');

    const saved = readEditorHtml(el);
    expect(saved).not.toMatch(/onerror|onclick|<script/i);
    expect(saved).toContain('hi');
  });

  it('keeps a pasted inline picture', () => {
    const el = editor();
    loadEditorHtml(el, '');
    el.insertAdjacentHTML('beforeend', '<img src="data:image/png;base64,cG5n" alt="Pasted image">');

    expect(readEditorHtml(el)).toContain('src="data:image/png;base64,cG5n"');
  });

  it('reads empty markup as no resolution', () => {
    const el = editor();
    loadEditorHtml(el, '<p><br></p>');
    expect(readEditorHtml(el)).toBe('');
  });
});

describe('textFragment', () => {
  it('turns pasted text into text and line breaks, never markup', () => {
    const el = editor();
    el.appendChild(textFragment(document, 'one <b>two</b>\r\nthree'));
    expect(el.innerHTML).toBe('one &lt;b&gt;two&lt;/b&gt;<br>three');
  });
});

describe('pastedImageProblem', () => {
  it('accepts a PNG and refuses other kinds and oversized files', () => {
    expect(pastedImageProblem(new File(['x'], 'a.png', { type: 'image/png' }))).toBeNull();
    expect(pastedImageProblem(new File(['x'], 'a.svg', { type: 'image/svg+xml' }))).toMatch(
      /PNG, JPEG, GIF or WebP/
    );
    const big = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 11 * 1024 * 1024 });
    expect(pastedImageProblem(big)).toMatch(/10 MB/);
  });
});

describe('clipboardImages', () => {
  it('reads pictures from files, then from items', () => {
    const png = new File(['x'], 'a.png', { type: 'image/png' });
    const fromFiles = { files: [png], items: [] } as unknown as DataTransfer;
    expect(clipboardImages(fromFiles)).toEqual([png]);

    const fromItems = {
      files: [],
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => png },
      ],
    } as unknown as DataTransfer;
    expect(clipboardImages(fromItems)).toEqual([png]);
    expect(clipboardImages(null)).toEqual([]);
  });
});

// #789 review: the editor is frozen while a picture is read, so a read that
// never finishes must give up rather than freeze it for good.
describe('fileToDataUrl timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('aborts the read and rejects when it takes too long', async () => {
    const abort = vi.fn();
    class HangingReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      abort = abort;
      readAsDataURL() {}
    }
    vi.stubGlobal('FileReader', HangingReader);
    vi.useFakeTimers();

    const read = fileToDataUrl(new File(['x'], 'a.png', { type: 'image/png' }));
    const outcome = expect(read).rejects.toThrow(/too long/);
    vi.advanceTimersByTime(PICTURE_READ_TIMEOUT_MS);
    await outcome;
    expect(abort).toHaveBeenCalled();
  });
});
