// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarPlusName } from './SidebarPlusName';

let available = 180;
let nameAndGap = 107;
let badgeWidth = 42;
let frames: FrameRequestCallback[];
let notifyResize: ResizeObserverCallback;
let disconnect: ReturnType<typeof vi.fn>;
let fontEvents: EventTarget;
let fontsReady: () => void;

beforeEach(() => {
  available = 180;
  nameAndGap = 107;
  badgeWidth = 42;
  frames = [];
  disconnect = vi.fn();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.classList.contains('sidebar-plus-name-measure')
      ? nameAndGap
      : this.classList.contains('sidebar-plus-name-badge')
        ? badgeWidth
        : this.classList.contains('sidebar-plus-name')
          ? available
          : 0;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: 18,
      width,
      height: 18,
      toJSON() {},
    };
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  fontEvents = new EventTarget();
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: Object.assign(fontEvents, {
      ready: new Promise<void>((resolve) => {
        fontsReady = resolve;
      }),
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'fonts');
});
function flushFrames() {
  act(() => {
    const pending = frames.splice(0);
    for (const callback of pending) callback(performance.now());
  });
}
function resize() {
  act(() => notifyResize([], {} as ResizeObserver));
  flushFrames();
}
function badgeHidden(container: HTMLElement) {
  return (
    container.querySelector('.sidebar-plus-name-badge')?.getAttribute('aria-hidden') === 'true'
  );
}

describe('compact footer nickname priority', () => {
  it('hides Plus before it would truncate the full name and restores at the measured fit', () => {
    const page = render(<SidebarPlusName name="Длинное имя" active accountId="one" />);
    expect(badgeHidden(page.container)).toBe(false);
    available = 148;
    resize();
    expect(badgeHidden(page.container)).toBe(true);
    expect(page.getByText('Длинное имя')).toBeTruthy();
    for (let index = 0; index < 3; index++) resize();
    expect(badgeHidden(page.container)).toBe(true);
    available = 149;
    resize();
    expect(badgeHidden(page.container)).toBe(false);
  });

  it('also gives the nickname the entire row when it is longer than the row itself', () => {
    available = 55;
    const page = render(<SidebarPlusName name="Очень длинное имя" active accountId="one" />);
    expect(badgeHidden(page.container)).toBe(true);
    expect(page.getByText('Очень длинное имя')).toBeTruthy();
  });

  it('hides the badge in an actually zero-width name column when its probes are measurable', () => {
    available = 0;
    const page = render(<SidebarPlusName name="Алексей" active accountId="one" />);
    expect(badgeHidden(page.container)).toBe(true);
  });

  it('remeasures changed account names without remounting the footer', () => {
    const page = render(<SidebarPlusName name="Алексей" active accountId="one" />);
    nameAndGap = 150;
    page.rerender(<SidebarPlusName name="Другое длинное имя" active accountId="two" />);
    expect(badgeHidden(page.container)).toBe(true);
    nameAndGap = 45;
    page.rerender(<SidebarPlusName name="Ли" active accountId="three" />);
    expect(badgeHidden(page.container)).toBe(false);
  });

  it('reacts to fonts becoming ready and later loading without a window resize', async () => {
    const page = render(<SidebarPlusName name="Миша" active accountId="one" />);
    nameAndGap = 145;
    await act(async () => fontsReady());
    flushFrames();
    expect(badgeHidden(page.container)).toBe(true);
    nameAndGap = 80;
    act(() => fontEvents.dispatchEvent(new Event('loadingdone')));
    flushFrames();
    expect(badgeHidden(page.container)).toBe(false);
  });

  it('coalesces repeated geometry notifications and disconnects on unmount', () => {
    const page = render(<SidebarPlusName name="Алексей" active accountId="one" />);
    act(() => {
      notifyResize([], {} as ResizeObserver);
      notifyResize([], {} as ResizeObserver);
    });
    expect(frames).toHaveLength(1);
    flushFrames();
    act(() => window.dispatchEvent(new Event('resize')));
    expect(frames).toHaveLength(1);
    page.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(cancelAnimationFrame).toHaveBeenCalledOnce();
    flushFrames();
  });

  it('keeps the legacy mark when layout geometry is unavailable, and never adds one for Basic', () => {
    available = 0;
    nameAndGap = 0;
    badgeWidth = 0;
    const page = render(<SidebarPlusName name="Алексей" active accountId="one" />);
    expect(badgeHidden(page.container)).toBe(false);
    page.rerender(<SidebarPlusName name="Алексей" active={false} accountId="one" />);
    expect(page.queryByLabelText('Trlka Plus')).toBeNull();
  });
});
