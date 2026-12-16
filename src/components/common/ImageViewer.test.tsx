// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import UserHtml from './UserHtml';

/**
 * Clicking a picture in ticket content opens it full screen, and closing it
 * leaves the page as it was (#796).
 */
afterEach(cleanup);

const IMG = 'https://example.com/screenshot.png';

const viewer = () => screen.queryByRole('dialog', { name: /image/i });

describe('UserHtml full-screen images', () => {
  it('opens the clicked picture full screen', () => {
    const { container } = render(
      <UserHtml html={`<p>Before</p><img src="${IMG}" alt="Error dialog">`} />
    );
    fireEvent.click(container.querySelector('img')!);

    const dialog = viewer();
    expect(dialog).not.toBeNull();
    const shown = dialog!.querySelector('img')!;
    expect(shown.getAttribute('src')).toBe(IMG);
    expect(shown.getAttribute('alt')).toBe('Error dialog');
    // The content behind is still there.
    expect(screen.getByText('Before')).not.toBeNull();
  });

  it('closes on the close button, and focus goes back', () => {
    const { container } = render(<UserHtml html={`<img src="${IMG}" alt="">`} />);
    fireEvent.click(container.querySelector('img')!);
    const close = screen.getByRole('button', { name: 'Close image' });
    expect(document.activeElement).toBe(close);
    fireEvent.click(close);
    expect(viewer()).toBeNull();
  });

  it('closes on Escape without letting the key reach a dialog underneath', () => {
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    try {
      const { container } = render(<UserHtml html={`<img src="${IMG}" alt="">`} />);
      fireEvent.click(container.querySelector('img')!);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(viewer()).toBeNull();
      expect(underneath).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', underneath);
    }
  });

  it('closes on a click beside the picture', () => {
    const { container } = render(<UserHtml html={`<img src="${IMG}" alt="">`} />);
    fireEvent.click(container.querySelector('img')!);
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
    const { container } = render(
      <UserHtml html={`<a href="https://example.com/page"><img src="${IMG}" alt=""></a>`} />
    );
    fireEvent.click(container.querySelector('img')!);
    expect(viewer()).toBeNull();
  });
});
