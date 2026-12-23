// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useRef } from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { useFocusTrap, type FocusTrapOptions } from './useFocusTrap';

/**
 * The focus trap every modal dialog shares (#664).
 *
 * jsdom does not move focus on Tab by itself, so the Tab tests assert what the
 * trap does at the edges: where it sends focus, and that it cancels the
 * browser's own move there (`fireEvent` returns false once `preventDefault`
 * is called). Nor does jsdom honour `inert`, so that is asserted as the
 * attribute the browser acts on.
 */

function Dialog({
  name,
  options,
  children,
}: {
  name: string;
  options?: FocusTrapOptions;
  children?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, options);
  return (
    <div data-modal-layer="" data-testid={`${name} layer`}>
      <div data-testid={`${name} backdrop`} />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={name} tabIndex={-1}>
        <button type="button">{name} first</button>
        <button type="button" disabled>
          {name} disabled
        </button>
        <button type="button">{name} last</button>
        {children}
      </div>
    </div>
  );
}

const button = (name: string) => screen.getByRole('button', { name });

// Appended by hand so they sit outside what render() mounts, like the rest of
// the page; removed after each test even when an assertion fails.
const extras: HTMLElement[] = [];
function addToPage(label: string) {
  const element = document.createElement('button');
  element.textContent = label;
  document.body.appendChild(element);
  extras.push(element);
  return element;
}

afterEach(() => {
  cleanup();
  extras.splice(0).forEach((element) => element.remove());
});

describe('Tab inside a dialog', () => {
  it('wraps from the last control to the first', () => {
    render(<Dialog name="Alpha" />);
    button('Alpha last').focus();

    const browserMoved = fireEvent.keyDown(button('Alpha last'), { key: 'Tab' });

    expect(browserMoved).toBe(false);
    expect(document.activeElement).toBe(button('Alpha first'));
  });

  it('wraps backwards from the first control to the last, skipping disabled ones', () => {
    render(<Dialog name="Alpha" />);
    button('Alpha first').focus();

    const browserMoved = fireEvent.keyDown(button('Alpha first'), {
      key: 'Tab',
      shiftKey: true,
    });

    expect(browserMoved).toBe(false);
    expect(document.activeElement).toBe(button('Alpha last'));
  });

  it('wraps backwards from the dialog itself, where focus starts', () => {
    render(<Dialog name="Alpha" />);
    expect(document.activeElement).toBe(screen.getByRole('dialog'));

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab', shiftKey: true });

    expect(document.activeElement).toBe(button('Alpha last'));
  });

  it('leaves Tab alone between the edges', () => {
    render(<Dialog name="Alpha" />);
    button('Alpha first').focus();

    expect(fireEvent.keyDown(button('Alpha first'), { key: 'Tab' })).toBe(true);
  });

  it('leaves Escape to the dialog', () => {
    render(<Dialog name="Alpha" />);
    expect(fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })).toBe(true);
  });
});

describe('focus in and out', () => {
  it('moves into the dialog on open and back to the opener on close', () => {
    const opener = addToPage('Open');
    opener.focus();

    const { unmount } = render(<Dialog name="Alpha" />);
    expect(document.activeElement).toBe(screen.getByRole('dialog'));

    unmount();
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the return target the dialog names, when it names one', () => {
    const target = addToPage('Target');
    addToPage('Opener').focus();

    const { unmount } = render(<Dialog name="Alpha" options={{ returnFocusTo: () => target }} />);
    unmount();

    expect(document.activeElement).toBe(target);
  });

  it('does nothing while inactive', () => {
    const opener = addToPage('Open');
    opener.focus();

    render(<Dialog name="Alpha" options={{ active: false }} />);

    expect(document.activeElement).toBe(opener);
    expect(opener.hasAttribute('inert')).toBe(false);
  });

  it('pulls focus that lands behind the dialog back in', () => {
    const behind = addToPage('Behind');
    render(<Dialog name="Alpha" />);

    act(() => behind.focus());

    expect(document.activeElement).toBe(button('Alpha first'));
  });

  it('calls onFocusOutside instead, for a dialog that would rather close', () => {
    const behind = addToPage('Behind');
    const onFocusOutside = vi.fn();
    render(<Dialog name="Alpha" options={{ onFocusOutside }} />);

    act(() => behind.focus());

    expect(onFocusOutside).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(behind);
  });
});

describe('the page behind', () => {
  it('is inert while the dialog is open, and not after', () => {
    const page = addToPage('Page');
    const { unmount } = render(<Dialog name="Alpha" />);

    expect(page.hasAttribute('inert')).toBe(true);

    unmount();
    expect(page.hasAttribute('inert')).toBe(false);
  });

  it('leaves the dialog, its layer and its backdrop alone', () => {
    // An inert backdrop could no longer be clicked to close the dialog.
    render(<Dialog name="Alpha" />);

    for (const id of ['Alpha layer', 'Alpha backdrop']) {
      expect(screen.getByTestId(id).hasAttribute('inert')).toBe(false);
    }
    expect(screen.getByRole('dialog').closest('[inert]')).toBeNull();
  });

  it('keeps what was inert before the dialog opened inert after it closes', () => {
    const page = addToPage('Page');
    page.setAttribute('inert', '');

    const { unmount } = render(<Dialog name="Alpha" />);
    unmount();

    expect(page.hasAttribute('inert')).toBe(true);
  });
});

describe('one dialog over another', () => {
  function Stack({ showBeta, showAlpha = true }: { showBeta: boolean; showAlpha?: boolean }) {
    return (
      <>
        {showAlpha && <Dialog name="Alpha" />}
        {showBeta && <Dialog name="Beta" />}
      </>
    );
  }

  it('makes the dialog beneath inert, and only the top one handles Tab', () => {
    const { rerender } = render(<Stack showBeta={false} />);
    rerender(<Stack showBeta />);

    expect(screen.getByTestId('Alpha layer').hasAttribute('inert')).toBe(true);
    expect(screen.getByTestId('Beta layer').hasAttribute('inert')).toBe(false);

    button('Beta last').focus();
    fireEvent.keyDown(button('Beta last'), { key: 'Tab' });
    expect(document.activeElement).toBe(button('Beta first'));
  });

  it('hands back to the dialog beneath when the top one closes', () => {
    const page = addToPage('Page');
    const { rerender } = render(<Stack showBeta={false} />);
    button('Alpha last').focus();
    rerender(<Stack showBeta />);

    rerender(<Stack showBeta={false} />);

    expect(screen.getByTestId('Alpha layer').hasAttribute('inert')).toBe(false);
    expect(page.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(button('Alpha last'));
  });

  it('keeps the top dialog in charge when the one beneath closes first', () => {
    const page = addToPage('Page');
    const { rerender } = render(<Stack showBeta={false} />);
    rerender(<Stack showBeta />);

    rerender(<Stack showBeta showAlpha={false} />);

    expect(screen.getByTestId('Beta layer').hasAttribute('inert')).toBe(false);
    expect(page.hasAttribute('inert')).toBe(true);
  });

  it('treats a dialog inside another as the one on top', () => {
    // React runs the inner dialog's effects first, so it is pushed first.
    render(
      <Dialog name="Alpha">
        <Dialog name="Beta" />
      </Dialog>
    );

    expect(button('Alpha first').hasAttribute('inert')).toBe(true);
    expect(screen.getByTestId('Beta layer').closest('[inert]')).toBeNull();
  });
});

describe('the page behind, as it changes (#834)', () => {
  // MutationObserver callbacks run as a microtask, after the insertion.
  const flush = () => act(async () => {});

  it('makes content added while the dialog is open inert, and undoes it on close', async () => {
    const { unmount } = render(<Dialog name="Alpha" />);

    const late = addToPage('Late');
    await flush();
    expect(late.hasAttribute('inert')).toBe(true);

    unmount();
    expect(late.hasAttribute('inert')).toBe(false);
  });

  it('makes content added beside the layer, deeper in the page, inert', async () => {
    const { unmount } = render(<Dialog name="Alpha" />);
    const layer = screen.getByTestId('Alpha layer');

    const late = document.createElement('button');
    layer.parentElement!.appendChild(late);
    await flush();
    expect(late.hasAttribute('inert')).toBe(true);

    unmount();
    expect(late.hasAttribute('inert')).toBe(false);
  });

  it('keeps content that arrived inert, inert after the dialog closes', async () => {
    const { unmount } = render(<Dialog name="Alpha" />);

    const late = document.createElement('button');
    late.setAttribute('inert', '');
    document.body.appendChild(late);
    extras.push(late);
    await flush();

    unmount();
    expect(late.hasAttribute('inert')).toBe(true);
  });

  it('leaves content added inside the dialog and its layer alone', async () => {
    render(<Dialog name="Alpha" />);

    const inDialog = document.createElement('button');
    screen.getByRole('dialog').appendChild(inDialog);
    const inLayer = document.createElement('div');
    screen.getByTestId('Alpha layer').appendChild(inLayer);
    await flush();

    expect(inDialog.closest('[inert]')).toBeNull();
    expect(inLayer.hasAttribute('inert')).toBe(false);
  });

  it('stops watching once the last dialog closes', async () => {
    const { unmount } = render(<Dialog name="Alpha" />);
    unmount();

    const late = addToPage('Late');
    await flush();

    expect(late.hasAttribute('inert')).toBe(false);
  });

  it('keeps content added under a dialog stack inert until the last one closes', async () => {
    function Stack({ showBeta }: { showBeta: boolean }) {
      return (
        <>
          <Dialog name="Alpha" />
          {showBeta && <Dialog name="Beta" />}
        </>
      );
    }
    const { rerender, unmount } = render(<Stack showBeta />);

    const late = addToPage('Late');
    await flush();
    expect(late.hasAttribute('inert')).toBe(true);

    rerender(<Stack showBeta={false} />);
    expect(late.hasAttribute('inert')).toBe(true);
    expect(screen.getByTestId('Alpha layer').hasAttribute('inert')).toBe(false);

    unmount();
    expect(late.hasAttribute('inert')).toBe(false);
  });

  it('makes content added beside a dialog nested in another inert', async () => {
    render(
      <Dialog name="Alpha">
        <Dialog name="Beta" />
      </Dialog>
    );

    const late = document.createElement('button');
    screen.getByRole('dialog', { name: 'Alpha' }).appendChild(late);
    await flush();

    expect(late.hasAttribute('inert')).toBe(true);
    expect(screen.getByTestId('Beta layer').closest('[inert]')).toBeNull();
  });
});

describe('controls that cannot take focus (#834)', () => {
  // Each sits after "Alpha last", so Shift+Tab from the first control would
  // pick it as the last one if it were not skipped.
  it.each([
    [
      'display: none',
      <button key="x" type="button" style={{ display: 'none' }}>
        x
      </button>,
    ],
    [
      'inside display: none',
      <div key="x" style={{ display: 'none' }}>
        <button type="button">x</button>
      </div>,
    ],
    [
      'visibility: hidden',
      <button key="x" type="button" style={{ visibility: 'hidden' }}>
        x
      </button>,
    ],
    [
      'the hidden attribute',
      <div key="x" hidden>
        <button type="button">x</button>
      </div>,
    ],
    [
      'inside an inert subtree',
      <div key="x" inert>
        <button type="button">x</button>
      </div>,
    ],
    [
      'tabindex -1',
      <button key="x" type="button" tabIndex={-1}>
        x
      </button>,
    ],
    ['a hidden input', <input key="x" type="hidden" />],
    [
      'inside a closed details',
      <details key="x">
        <summary tabIndex={-1}>More</summary>
        <button type="button">x</button>
      </details>,
    ],
    [
      'disabled through a fieldset',
      <fieldset key="x" disabled>
        <input aria-label="x" />
      </fieldset>,
    ],
  ])('skips a control with %s', (_, extra) => {
    render(<Dialog name="Alpha">{extra}</Dialog>);
    button('Alpha first').focus();

    fireEvent.keyDown(button('Alpha first'), { key: 'Tab', shiftKey: true });

    expect(document.activeElement).toBe(button('Alpha last'));
  });

  it("keeps a control in a disabled fieldset's legend, which stays enabled", () => {
    render(
      <Dialog name="Alpha">
        <fieldset disabled>
          <legend>
            <button type="button">Legend</button>
          </legend>
          <input aria-label="Disabled field" />
        </fieldset>
      </Dialog>
    );
    button('Alpha first').focus();

    fireEvent.keyDown(button('Alpha first'), { key: 'Tab', shiftKey: true });

    expect(document.activeElement).toBe(button('Legend'));
  });

  it('keeps controls inside an open details', () => {
    render(
      <Dialog name="Alpha">
        <details open>
          <summary tabIndex={-1}>More</summary>
          <button type="button">Inside</button>
        </details>
      </Dialog>
    );
    button('Alpha first').focus();

    fireEvent.keyDown(button('Alpha first'), { key: 'Tab', shiftKey: true });

    expect(document.activeElement).toBe(button('Inside'));
  });
});
