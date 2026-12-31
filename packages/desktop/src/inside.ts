// A tablet's windows kept inside its screen (docs/ref/desktop.md, "Tablets"), part of touch.ts and loaded with it. A window
// that opens, or comes back, larger than the room or partly out of it is made smaller and moved until all of it is there;
// so is every window when the screen is turned, and the one being typed in when the on-screen keyboard comes. What each
// had before is remembered, and is had again when there is room for it. One the user has put somewhere stays there until
// the screen turns. A phone's windows fill the room, and a computer's are where they were put: neither comes here.

/** What it needs of the desktop. */
export interface InsideHost {
  /** The room windows have, in the desktop's pixels. */
  room(): { w: number; h: number };
  windows(): Iterable<HTMLElement>;
  /** A window was moved, and given another size too. */
  moved(window: HTMLElement, sized: boolean): void;
  /** A form is made no taller than the room, its contents scrolling. */
  fitForm(window: HTMLElement): void;
}

interface Place { left: string; top: string; width: string; height: string }

const same = (a: Place, b: Place) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
/** The least a window's contents are made. */
const LEAST = 80;
/** Windows whose place is not the desktop's to choose, or that are not on the screen as windows. */
const NOT_HERE = '.popup, .full-screen, .tab-hidden, [data-kind="pinboard"]';

export class Inside {
  readonly #host: InsideHost;
  #on = false;
  /** While the on-screen keyboard is up: the window being typed in, and how far down it (in the desktop's pixels) it was tapped. */
  typing: { window: HTMLElement; y: number } | null = null;
  /** Windows the user has moved or sized since the screen last turned, and how wide the room was. */
  #theirs = new WeakMap<Element, number>();
  /** Where a window was, and where it was put instead; `at`: it was the user who had put it there, in a room so wide. */
  readonly #put = new Map<HTMLElement, { own: Place; set: Place; at?: number }>();
  /** A window opened, filled, resized by its program or shown again is looked at once it has its size. */
  readonly #sizes = new ResizeObserver((entries) => {
    for (const { target } of entries) if (!this.#theirs.has(target.parentElement!)) this.fit(target.parentElement!);
  });

  constructor(host: InsideHost, root: HTMLElement) {
    this.#host = host;
    root.addEventListener("pointerdown", (event) => {
      const window = (event.target as HTMLElement).closest(".titlebar, .resize")?.closest<HTMLElement>(".window");
      if (!window || this.#theirs.has(window)) return;
      this.#theirs.set(window, this.#host.room().w);
      // (Pressed and no more, it is where it was. The toggle size icon does its work after the press.)
      if ((event.target as HTMLElement).closest(".toggle")) return;
      const { left, top } = window.style, { offsetWidth, offsetHeight } = window;
      const end = () => {
        for (const type of ["pointerup", "pointercancel"]) globalThis.removeEventListener(type, end, true);
        if (window.style.left === left && window.style.top === top && window.offsetWidth === offsetWidth && window.offsetHeight === offsetHeight) this.#theirs.delete(window);
      };
      for (const type of ["pointerup", "pointercancel"]) globalThis.addEventListener(type, end, true);
    }, true);
  }

  /** Whether this is a tablet, whose windows are looked after. */
  set on(on: boolean) {
    if (on === this.#on) return;
    this.#on = on;
    this.#sizes.disconnect();
    if (on) for (const window of this.#host.windows()) this.framed(window);
    else this.#put.clear();
  }

  framed(window: HTMLElement): void {
    const content = window.querySelector(":scope > .content");
    if (!this.#on || !content) return;
    this.#sizes.observe(content);
    for (const old of this.#put.keys()) if (!old.isConnected) this.#put.delete(old);
  }

  /** The screen was turned, or the zoom or the windows' furniture changed: every window, wherever the user had it. */
  turned(): void {
    const theirs = this.#theirs;
    this.#theirs = new WeakMap();
    for (const window of [...this.#host.windows()]) {
      const at = theirs.get(window), was = this.#put.get(window);
      if (at !== undefined) { const now = this.#at(window); this.#put.set(window, { own: was && same(was.set, now) ? was.own : now, set: now, at }); }
      this.fit(window);
    }
  }

  /** Every window (or one) that the user has not placed. */
  again(one?: HTMLElement): void {
    for (const window of one ? [one] : [...this.#host.windows()]) if (!this.#theirs.has(window)) this.fit(window);
  }

  /** The room is as it was before the keyboard came: so are the windows that made way for it. */
  back(): void {
    for (const window of [...this.#put.keys()]) if (window.isConnected) this.fit(window); else this.#put.delete(window);
  }

  #at(window: HTMLElement): Place {
    const { width, height } = window.querySelector<HTMLElement>(":scope > .content")!.style;
    return { left: window.style.left, top: window.style.top, width, height };
  }

  /** Puts all of a window in the room, from where it was of itself. */
  fit(window: HTMLElement): void {
    const content = window.querySelector<HTMLElement>(":scope > .content");
    if (!this.#on || !content || window.offsetWidth === 0 || window.matches(NOT_HERE)) return;
    const { w, h } = this.#host.room();
    if (w <= 0 || h <= 0) return;
    const give = ({ left, top, width, height }: Place) => { Object.assign(window.style, { left, top }); Object.assign(content.style, { width, height }); };
    const now = this.#at(window), was = this.#put.get(window), size = getComputedStyle(content), sizeNow = `${size.width} ${size.height}`;
    // A drawn window its program would lay out afresh, so the keyboard only moves it: its title bar may go off the top for the
    // place that was tapped to be seen. (A box or a window of a fixed size keeps its size too.)
    const drawn = this.typing?.window === window && window.dataset.kind === "canvas" ? this.typing : null;
    // (What has been changed since it was put there, by the user or its program, is its own.)
    const own = { ...now };
    if (was && was.set.left === now.left && was.set.top === now.top) Object.assign(own, { left: was.own.left, top: was.own.top });
    if (was && was.set.width === now.width && was.set.height === now.height) Object.assign(own, { width: was.own.width, height: was.own.height });
    if (own.width !== now.width || own.height !== now.height || own.left !== now.left || own.top !== now.top) give(drawn ? { ...own, width: now.width, height: now.height } : own);
    // (Turned back, it is where the user had it, even partly out of the room.)
    if (was?.at === w && this.typing?.window !== window && same(own, was.own)) {
      this.#put.delete(window);
      this.#theirs.set(window, w);
      if (!same(own, now)) this.#host.moved(window, own.width !== now.width || own.height !== now.height);
      return;
    }
    const form = window.dataset.kind === "form", scrolled = content.scrollTop;
    if (form) { this.#host.fitForm(window); content.scrollTop = scrolled; }
    // (Measured from the left edge: near the right one, a window of no set width is squeezed against it.)
    const across = window.offsetLeft;
    window.style.left = "0px";
    const over = { w: window.offsetWidth - w, h: window.offsetHeight - h };
    if (!drawn && !window.matches('.fixed, [data-kind="form"], [data-kind="box"], [data-kind="save"]') && (over.w > 0 || over.h > 0)) {
      const { width, height } = getComputedStyle(content);
      Object.assign(own, { width: own.width || width, height: own.height || height });
      if (over.w > 0) content.style.width = `${Math.max(LEAST, parseFloat(width) - over.w)}px`;
      // (After the width, by which a toolbar wraps.)
      const more = window.offsetHeight - h;
      if (more > 0) content.style.height = `${Math.max(LEAST, parseFloat(getComputedStyle(content).height) - more)}px`;
    }
    const left = Math.max(0, Math.min(across, w - window.offsetWidth));
    const least = drawn && window.offsetHeight > h ? Math.max(h - window.offsetHeight, Math.min(0, h / 2 - drawn.y)) : 0;
    const top = Math.max(least, Math.min(window.offsetTop, h - window.offsetHeight));
    window.style.left = left === across ? own.left : `${left}px`;
    if (top !== window.offsetTop) window.style.top = `${top}px`;
    const set = this.#at(window);
    if (same(set, own) && !(form && content.style.maxHeight)) this.#put.delete(window); else this.#put.set(window, { own, set, at: was?.at ?? this.#theirs.get(window) });
    const sized = `${size.width} ${size.height}` !== sizeNow;
    if (sized || set.left !== now.left || set.top !== now.top) this.#host.moved(window, sized);
  }
}
