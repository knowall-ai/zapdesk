// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { PICTURE_READ_TIMEOUT_MS } from '@/lib/rich-field';
import RichFieldEditor from './RichFieldEditor';

/**
 * #789: a screenshot pasted into the Resolution editor used to do nothing.
 * It now goes in as an inline picture, which the save uploads to DevOps.
 */

afterEach(cleanup);

function paste(target: HTMLElement, data: { files?: File[]; text?: string }) {
  fireEvent.paste(target, {
    clipboardData: {
      files: data.files ?? [],
      items: [],
      getData: (kind: string) => (kind === 'text/plain' ? (data.text ?? '') : ''),
    },
  });
}

describe('RichFieldEditor', () => {
  it('starts with the existing resolution', () => {
    render(
      <RichFieldEditor
        initialHtml="<p>Rebooted the router</p>"
        onChange={vi.fn()}
        label="Resolution"
      />
    );
    expect(screen.getByRole('textbox', { name: 'Resolution' }).textContent).toBe(
      'Rebooted the router'
    );
  });

  it('adds a pasted picture as an inline image', async () => {
    const onChange = vi.fn();
    render(<RichFieldEditor onChange={onChange} label="Resolution" />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls.at(-1)![0]).toMatch(/<img[^>]+src="data:image\/png;base64,/);
  });

  // #789 review: Save waits while a pasted picture is read, or it would send
  // the draft without it.
  it('reports a paste as pending until the picture is in', async () => {
    const onPendingChange = vi.fn();
    render(
      <RichFieldEditor onChange={vi.fn()} onPendingChange={onPendingChange} label="Resolution" />
    );
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });

    expect(onPendingChange).toHaveBeenCalledWith(true);
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
    expect(box.querySelector('img')).not.toBeNull();
  });

  // #789 review: a tab switch in the full view unmounts the editor; a picture
  // still being read must still reach the draft.
  it('keeps a picture pasted just before the editor unmounts', async () => {
    const onChange = vi.fn();
    const { unmount } = render(
      <RichFieldEditor initialHtml="<p>Draft</p>" onChange={onChange} label="Resolution" />
    );
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });
    unmount();

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const saved = onChange.mock.calls.at(-1)![0] as string;
    expect(saved).toContain('Draft');
    expect(saved).toMatch(/<img[^>]+src="data:image\/png;base64,/);
  });

  // #789 review: back on the tab, the user types in a new editor while the
  // old one is still reading a picture. The picture joins the newer text; the
  // old snapshot must not replace it.
  it('adds a late picture to the newest editor, not an old snapshot', async () => {
    const onChange = vi.fn();
    const latestEditor = { current: null as HTMLElement | null };
    const first = render(
      <RichFieldEditor
        initialHtml="<p>Old</p>"
        onChange={onChange}
        latestEditor={latestEditor}
        label="Resolution"
      />
    );
    paste(screen.getByRole('textbox', { name: 'Resolution' }), {
      files: [new File(['png'], 'shot.png', { type: 'image/png' })],
    });
    first.unmount();

    render(
      <RichFieldEditor
        initialHtml="<p>Newer</p>"
        onChange={onChange}
        latestEditor={latestEditor}
        label="Resolution"
      />
    );
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    await waitFor(() => expect(box.querySelector('img')).not.toBeNull());
    const saved = onChange.mock.calls.at(-1)![0] as string;
    expect(saved).toContain('Newer');
    expect(saved).not.toContain('Old');
    expect(saved).toMatch(/<img[^>]+src="data:image\/png;base64,/);
  });

  // #789 review: a picture read after Cancel must not reach any editor.
  it('drops a picture whose edit has ended', async () => {
    const onChange = vi.fn();
    let open = true;
    render(
      <RichFieldEditor
        initialHtml="<p>Draft</p>"
        onChange={onChange}
        isCurrent={() => open}
        label="Resolution"
      />
    );
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });
    open = false;

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(box.querySelector('img')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  // #789 review: the picture goes where it was pasted; text the user selects
  // while it is read is not deleted by it.
  it('inserts a late picture where it was pasted, deleting nothing selected since', async () => {
    const onChange = vi.fn();
    render(
      <RichFieldEditor initialHtml="<p>Start end</p>" onChange={onChange} label="Resolution" />
    );
    const box = screen.getByRole('textbox', { name: 'Resolution' });
    const text = box.querySelector('p')!.firstChild!;
    const selection = document.getSelection()!;
    const caret = document.createRange();
    caret.setStart(text, 5);
    caret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caret);

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });

    // The user selects " end" while the picture is read.
    const later = document.createRange();
    later.setStart(text, 5);
    later.setEnd(text, 9);
    selection.removeAllRanges();
    selection.addRange(later);

    await waitFor(() => expect(box.querySelector('img')).not.toBeNull());
    expect(box.textContent).toBe('Start end');
    expect(box.querySelector('p')!.innerHTML).toMatch(/^Start<img[^>]+> end$/);
  });

  // #789 review: each picture reaches the draft as soon as it is in.
  it('reports each picture of a multi-picture paste', async () => {
    const onChange = vi.fn();
    render(<RichFieldEditor onChange={onChange} label="Resolution" />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, {
      files: [
        new File(['a'], 'a.png', { type: 'image/png' }),
        new File(['b'], 'b.png', { type: 'image/png' }),
      ],
    });

    await waitFor(() => expect(box.querySelectorAll('img')).toHaveLength(2));
    const counts = onChange.mock.calls.map(([html]) => (String(html).match(/<img/g) ?? []).length);
    expect(counts).toContain(1);
    expect(counts.at(-1)).toBe(2);
  });

  describe('selected text and a picture paste', () => {
    function selectWord(box: HTMLElement) {
      // "Start end": select "end".
      const text = box.querySelector('p')!.firstChild!;
      const range = document.createRange();
      range.setStart(text, 6);
      range.setEnd(text, 9);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    }

    afterEach(() => vi.unstubAllGlobals());

    // #789 review: a refused picture must not delete what was selected.
    it('keeps the selection when the picture is refused', async () => {
      const onChange = vi.fn();
      render(
        <RichFieldEditor initialHtml="<p>Start end</p>" onChange={onChange} label="Resolution" />
      );
      const box = screen.getByRole('textbox', { name: 'Resolution' });
      selectWord(box);

      paste(box, { files: [new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })] });

      await screen.findByRole('alert');
      expect(box.textContent).toBe('Start end');
      expect(onChange).not.toHaveBeenCalled();
    });

    // #789 review: nor may a picture that cannot be read.
    it('keeps the selection when the picture cannot be read', async () => {
      class FailingReader {
        result: string | null = null;
        error = new Error('unreadable');
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL() {
          setTimeout(() => this.onerror?.(), 0);
        }
      }
      vi.stubGlobal('FileReader', FailingReader);
      const onChange = vi.fn();
      render(
        <RichFieldEditor initialHtml="<p>Start end</p>" onChange={onChange} label="Resolution" />
      );
      const box = screen.getByRole('textbox', { name: 'Resolution' });
      selectWord(box);

      paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });

      expect((await screen.findByRole('alert')).textContent).toMatch(/Could not read/);
      expect(box.textContent).toBe('Start end');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('replaces the selection once the picture is in', async () => {
      const onChange = vi.fn();
      render(
        <RichFieldEditor initialHtml="<p>Start end</p>" onChange={onChange} label="Resolution" />
      );
      const box = screen.getByRole('textbox', { name: 'Resolution' });
      selectWord(box);

      paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });

      await waitFor(() => expect(box.querySelector('img')).not.toBeNull());
      expect(box.textContent).toBe('Start ');
      expect(onChange.mock.calls.at(-1)![0]).toMatch(/^<p>Start <img[^>]+><\/p>$/);
    });
  });

  // #789 review: nothing can change between a picture paste and the picture
  // going in, so no late picture can overwrite newer edits.
  it('is frozen while a pasted picture is read', async () => {
    const onChange = vi.fn();
    render(<RichFieldEditor initialHtml="<p>Draft</p>" onChange={onChange} label="Resolution" />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });
    expect(box.getAttribute('contenteditable')).toBe('false');
    paste(box, { text: 'typed meanwhile' });

    await waitFor(() => expect(box.querySelector('img')).not.toBeNull());
    expect(box.textContent).toBe('Draft');
    await waitFor(() => expect(box.getAttribute('contenteditable')).toBe('true'));
  });

  // #789 review: a read that never finishes gives up, says so and unfreezes.
  it('unfreezes with an error when a picture read hangs', async () => {
    class HangingReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      abort() {}
      readAsDataURL() {}
    }
    vi.stubGlobal('FileReader', HangingReader);
    vi.useFakeTimers();
    try {
      const onPendingChange = vi.fn();
      render(
        <RichFieldEditor
          initialHtml="<p>Draft</p>"
          onChange={vi.fn()}
          onPendingChange={onPendingChange}
          label="Resolution"
        />
      );
      const box = screen.getByRole('textbox', { name: 'Resolution' });

      paste(box, { files: [new File(['png'], 'shot.png', { type: 'image/png' })] });
      expect(box.getAttribute('contenteditable')).toBe('false');

      await act(async () => {
        vi.advanceTimersByTime(PICTURE_READ_TIMEOUT_MS);
      });

      expect(screen.getByRole('alert').textContent).toMatch(/Could not read/);
      expect(box.getAttribute('contenteditable')).toBe('true');
      expect(onPendingChange).toHaveBeenLastCalledWith(false);
      expect(box.textContent).toBe('Draft');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  // #789 review: nothing may be added while a save is on its way.
  it('takes no paste while read-only', () => {
    const onChange = vi.fn();
    render(<RichFieldEditor onChange={onChange} label="Resolution" readOnly />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    expect(box.getAttribute('contenteditable')).toBe('false');
    paste(box, { text: 'late' });
    expect(box.textContent).toBe('');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses a picture of a kind DevOps will not store', async () => {
    const onChange = vi.fn();
    render(<RichFieldEditor onChange={onChange} label="Resolution" />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { files: [new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })] });

    expect((await screen.findByRole('alert')).textContent).toMatch(/PNG, JPEG, GIF or WebP/);
    expect(box.querySelector('img')).toBeNull();
  });

  it('pastes text as text, without markup', () => {
    const onChange = vi.fn();
    render(<RichFieldEditor onChange={onChange} label="Resolution" />);
    const box = screen.getByRole('textbox', { name: 'Resolution' });

    paste(box, { text: '<b>bold</b>' });

    expect(box.querySelector('b')).toBeNull();
    expect(box.textContent).toBe('<b>bold</b>');
    expect(onChange).toHaveBeenLastCalledWith('&lt;b&gt;bold&lt;/b&gt;');
  });
});
