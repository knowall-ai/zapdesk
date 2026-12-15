// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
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
