// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within, act } from '@testing-library/react';
import UserHtml from './UserHtml';
import { focusReturnTarget, useImageViewer } from './ImageViewer';

/**
 * Clicking a picture in ticket content opens it full screen, and closing it
 * leaves the page as it was (#796).
 */
afterEach(cleanup);

const FIRST = 'https://example.com/first.png';
const SECOND = 'https://example.com/second.png';

const viewer = () => screen.queryByRole('dialog', { name: /image/i });

/** Ticket content in its own test ID, so each test finds its pictures there. */
const showContent = (html: string) =>
  render(
    <div data-testid="content">
      <UserHtml html={html} />
    </div>
  );

/** A picture in the content, by its alt text. */
const picture = (alt: string) =>
  within(screen.getByTestId('content')).getByAltText(alt) as HTMLImageElement;

describe('UserHtml full-screen images', () => {
  it('opens the picture that was clicked, not the first one', () => {
    showContent(
      `<p>Before</p><img src="${FIRST}" alt="Login page"><img src="${SECOND}" alt="Error dialog">`
    );
    fireEvent.click(picture('Error dialog'));

    const shown = within(viewer()!).getByRole('img');
    expect(shown.getAttribute('src')).toBe(SECOND);
    expect(shown.getAttribute('alt')).toBe('Error dialog');
    // The content behind is still there.
    expect(screen.getByText('Before')).not.toBeNull();
  });

  it('closes on the close button, and focus goes back', () => {
    showContent(`<img src="${FIRST}" alt="Login page">`);
    fireEvent.click(picture('Login page'));
    const close = screen.getByRole('button', { name: 'Close image' });
    expect(document.activeElement).toBe(close);
    fireEvent.click(close);
    expect(viewer()).toBeNull();
  });

  it('sends focus back to the picture it was opened from', () => {
    showContent(`<img src="${FIRST}" alt="Login page"><img src="${SECOND}" alt="Error dialog">`);
    const opened = picture('Error dialog');
    act(() => opened.focus());
    fireEvent.keyDown(opened, { key: 'Enter' });
    expect(viewer()).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(viewer()).toBeNull();
    // The same element: opening the viewer did not rewrite the content.
    expect(document.activeElement).toBe(opened);
    expect(picture('Error dialog')).toBe(opened);
  });

  it('gives a dialog opening over the viewer the picture as its return target', () => {
    showContent(`<img src="${FIRST}" alt="Login page">`);
    const opened = picture('Login page');
    fireEvent.click(opened);
    // The close button has focus; it will be gone once the viewer closes.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close image');
    expect(focusReturnTarget()).toBe(opened);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(focusReturnTarget()).toBe(document.activeElement);
  });

  it('closes on Escape without letting the key reach a dialog underneath', () => {
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    try {
      showContent(`<img src="${FIRST}" alt="Login page">`);
      fireEvent.click(picture('Login page'));
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(viewer()).toBeNull();
      expect(underneath).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', underneath);
    }
  });

  it('takes Escape before a dialog that started listening after it opened', () => {
    showContent(`<img src="${FIRST}" alt="Login page">`);
    fireEvent.click(picture('Login page'));
    // Like the required-fields prompt arriving while the picture is open.
    const prompt = vi.fn();
    document.addEventListener('keydown', prompt, true);
    try {
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(viewer()).toBeNull();
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', prompt, true);
    }
  });

  it('closes, and leaves focus alone, when another dialog takes focus', () => {
    render(
      <div>
        <div data-testid="content">
          <UserHtml html={`<img src="${FIRST}" alt="Login page">`} />
        </div>
        <button type="button">Prompt field</button>
      </div>
    );
    fireEvent.click(picture('Login page'));
    const field = screen.getByRole('button', { name: 'Prompt field' });
    act(() => field.focus());
    expect(viewer()).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it('closes on a click beside the picture', () => {
    showContent(`<img src="${FIRST}" alt="Login page">`);
    fireEvent.click(picture('Login page'));
    fireEvent.click(viewer()!);
    expect(viewer()).toBeNull();
  });

  it('does not stop the click reaching the page when it was not on a picture', () => {
    const parentClick = vi.fn();
    render(
      <div onClick={parentClick}>
        <UserHtml html="<p>Just text</p>" />
      </div>
    );
    fireEvent.click(screen.getByText('Just text'));
    expect(parentClick).toHaveBeenCalledTimes(1);
    expect(viewer()).toBeNull();
  });

  it('leaves a picture inside a link to the link', () => {
    showContent(`<a href="https://example.com/page"><img src="${FIRST}" alt="Linked"></a>`);
    const linked = picture('Linked');
    expect(linked.hasAttribute('tabindex')).toBe(false);
    fireEvent.click(linked);
    expect(viewer()).toBeNull();
  });

  it('lets a keyboard user reach a picture and open it with Enter or Space', () => {
    showContent(`<img src="${FIRST}" alt="Login page"><img src="${SECOND}" alt="Error dialog">`);
    const second = picture('Error dialog');
    expect(second.getAttribute('tabindex')).toBe('0');
    expect(second.getAttribute('role')).toBe('button');
    expect(second.getAttribute('aria-label')).toBe('View image full screen: Error dialog');

    fireEvent.keyDown(second, { key: 'Enter' });
    expect(within(viewer()!).getByRole('img').getAttribute('src')).toBe(SECOND);
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.keyDown(picture('Login page'), { key: ' ' });
    expect(within(viewer()!).getByRole('img').getAttribute('src')).toBe(FIRST);
  });
});

/** Editable content, like the Tickets page description, using the hook directly. */
function Editable({ editing }: { editing: boolean }) {
  const { ref, onClick, onKeyDown, viewer: shown } = useImageViewer(!editing);
  return (
    <div data-testid="content">
      <div
        ref={ref as React.Ref<HTMLDivElement>}
        contentEditable={editing}
        suppressContentEditableWarning
        onClick={onClick}
        onKeyDown={onKeyDown}
        dangerouslySetInnerHTML={{ __html: `<img src="${FIRST}" alt="Login page">` }}
      />
      {shown}
    </div>
  );
}

describe('useImageViewer while editing', () => {
  it('does nothing while editing, and takes its marks off the markup', () => {
    const { rerender } = render(<Editable editing={false} />);
    expect(picture('Login page').getAttribute('tabindex')).toBe('0');

    rerender(<Editable editing />);
    const img = picture('Login page');
    // The description is saved from its own markup, so nothing of ours stays.
    for (const name of ['data-zoomable', 'tabindex', 'role', 'aria-label']) {
      expect(img.hasAttribute(name)).toBe(false);
    }
    fireEvent.click(img);
    fireEvent.keyDown(img, { key: 'Enter' });
    expect(viewer()).toBeNull();
  });
});
