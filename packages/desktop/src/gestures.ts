// What a finger's press comes to be (ADR 0173, docs/ref/desktop.md, "Phones"), part of touch.ts and loaded with it. A finger
// has no second button and cannot say beforehand what it means to do, so each press waits until it is known:
//
//                    viewers, Terminal, Edit, icons   drawn windows, applets       WebDog, X, SDL
//   tap              the browser's                    a click, as it lifts         the same
//   hold, then lift  the menu                         the menu button              the menu button
//   hold, then move  moves files, or selects          drags                        drags
//   move             the browser scrolls              drags at once                scrolls, as the wheel
//   two fingers      the browser's                    scroll                       scroll
//
// The desktop and its programs know nothing of it: on a canvas the finger's own events are stopped on their way in and
// those of a mouse sent in their place, and elsewhere the few a mouse would have made are added. Raw input thus hears one
// finger at a time. A browser's own long press (contextmenu) counts as the hold where it comes first.

/** A press held this long without moving is a hold. */
const HOLD_MS = 500;
/** A finger at rest moves about this many pixels, which is no drag. */
const SLOP = 10;
/** Two taps no further apart than this, in pixels and milliseconds, are a double click (on a canvas: elsewhere the browser says). */
const DOUBLE_PX = 24, DOUBLE_MS = 400;
/** The buzz that says a press has been held. */
const BUZZ_MS = 15;
/** Files dragged this near a viewer's top or bottom scroll it, by this much a frame. */
const EDGE_PX = 48, EDGE_STEP = 6;

const CANVAS = '.window[data-kind="canvas"] canvas, .applet canvas, .pointer-grab';
/** Where there is a menu to be had by holding, besides a canvas. Elsewhere a press is the browser's alone. */
const HOLDS = '.window:is([data-kind="icons"], [data-kind="terminal"], [data-kind="text"], [data-kind="table"]) > .content, .window > .toolbar, .titlebar .close, #pinboard, #iconbar .icon';
/** What the desktop itself drags. */
const FURNITURE = ".titlebar, .resize, .trough, .tabstrip";
const VIEWER = '.window[data-kind="icons"] > .content';

/** What it needs of touch.ts. */
export interface GestureHost {
  root: HTMLElement;
  scale(): number;
  /** Whether a window is a phone's, one at a time. */
  small(): boolean;
  /** Whether the main pointer is a finger (a phone or a tablet): then one drags in a viewer only once it has held. */
  coarse(): boolean;
  /** Whether a finger's drag is to scroll in a canvas window: its program has raw input, and is WebDog, X or SDL. */
  scrolls(window: HTMLElement): boolean;
  /** A press in a window has been held; and its menu has been asked for. */
  held(window: HTMLElement): void;
  asked(window: HTMLElement): void;
}

interface Press {
  id: number;
  target: HTMLElement;
  /** Whether it is on a canvas, whose program hears only what is sent here. */
  canvas: boolean;
  /** Where it began, and where the finger is now. */
  x: number; y: number;
  now: { x: number; y: number };
  /** Not yet known; held; dragging with the button down (or files, or a selection); scrolling; passed on as it is; or the browser's. */
  state: "" | "held" | "drag" | "scroll" | "direct" | "over";
  timer: ReturnType<typeof setTimeout>;
  /** The finger has lifted (the browser's touchend, and what it asks of the press, comes after). */
  ended?: boolean;
  /** In a text window, the word that was held. */
  word?: [number, number];
}

export class Gestures {
  readonly #host: GestureHost;
  #press: Press | null = null;
  /** Shown round the finger once it has held. */
  readonly #ring = document.createElement("div");
  #tap = { time: -Infinity, x: 0, y: 0 };
  #edge = 0;

  constructor(host: GestureHost) {
    this.#host = host;
    this.#ring.id = "finger-held";
    this.#ring.hidden = true;
    host.root.append(this.#ring);
    // (Added after the desktop's own on #desktop, which so still hear every press: a menu put away, where the user pressed.)
    host.root.addEventListener("pointerdown", (event) => this.#down(event), true);
    window.addEventListener("pointermove", (event) => this.#move(event), true);
    for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, (event) => this.#up(event as PointerEvent), true);
    // (Another finger, put on a canvas while one is there, is not heard of at all.)
    for (const type of ["pointerenter", "pointerleave"]) host.root.addEventListener(type, (event) => {
      const press = this.#press, { pointerType, pointerId } = event as PointerEvent;
      if (press?.canvas && !press.ended && pointerType === "touch" && pointerId !== press.id) event.stopPropagation();
    }, true);
    host.root.addEventListener("contextmenu", (event) => {
      const press = this.#press;
      if (!event.isTrusted || !press || press.ended) return;
      event.preventDefault();
      if (press.state === "over") return;
      event.stopPropagation();
      if (press.state === "") this.#hold(press);
    }, true);
    // Once it is known not to be a tap or the browser's, the finger is ours: the browser neither scrolls with it, nor makes a
    // click of its lifting, nor a fling, which would take the next tap for its end (even where touch-action is none).
    for (const type of ["touchmove", "touchend"]) host.root.addEventListener(type, (event) => {
      const state = this.#press?.state ?? "", ours = (state !== "" && state !== "over") || (type === "touchmove" && !!(event.target as HTMLElement).closest(FURNITURE));
      if (event.cancelable && ours) event.preventDefault();
    }, { passive: false });
    host.root.addEventListener("dragstart", (event) => { if (this.#press && !this.#press.ended) event.preventDefault(); }, true);
  }

  /** Whether the desktop's own handling of a press among a viewer's icons (a drag, a selection box) is to wait for a hold. */
  waits(event: PointerEvent): boolean {
    return this.#host.coarse() && event.pointerType !== "mouse" && !!(event.target as HTMLElement).closest(VIEWER);
  }

  #down(event: PointerEvent): void {
    const target = event.target as HTMLElement, canvas = target.matches(CANVAS);
    // (A pencil is a finger but on a canvas, where it draws and presses as a mouse does.)
    if (!event.isTrusted || !(event.pointerType === "touch" || (event.pointerType === "pen" && !canvas && this.#host.coarse() && event.button === 0))) return;
    const first = this.#press?.ended ? null : this.#press;
    if (first) {
      // Another finger: two together scroll a canvas; anywhere else they are the browser's, to zoom with.
      if (first.canvas) event.stopPropagation();
      if (first.state === "" || (first.state === "held" && !first.canvas)) { this.#settle(first); first.state = first.canvas ? "scroll" : "over"; }
      return;
    }
    this.#press = null;
    if (!canvas && !target.closest(HOLDS)) return;
    const direct = canvas && this.#direct(target);
    if (canvas && !direct) event.stopPropagation();
    const press: Press = { id: event.pointerId, target, canvas, x: event.clientX, y: event.clientY, now: { x: event.clientX, y: event.clientY }, state: direct ? "direct" : "", timer: setTimeout(() => this.#hold(press), HOLD_MS) };
    this.#press = press;
  }

  #move(event: PointerEvent): void {
    const press = this.#press;
    if (!press || press.ended || !event.isTrusted || !hand(event, press)) return;
    if (event.pointerId !== press.id) { if (press.canvas) event.stopPropagation(); return; }
    if (press.state === "direct") return;
    if (press.canvas) event.stopPropagation();
    const was = press.now;
    press.now = { x: event.clientX, y: event.clientY };
    const { state } = press;
    if ((state === "" || state === "held") && Math.hypot(press.now.x - press.x, press.now.y - press.y) <= SLOP) { press.now = was; return; }
    if (state === "" || state === "held") this.#settle(press);
    if (press.canvas) {
      if (state === "" && scrolledByBrowser(press.target)) press.state = "over";
      else if (state === "" && this.#scrolls(press.target)) press.state = "scroll";
      else if (state === "" || state === "held") {
        press.state = "drag";
        this.#pointer(press, "pointermove", press, 0, -1);
        this.#pointer(press, "pointerdown", press, 1);
      }
      if (press.state === "drag") this.#pointer(press, "pointermove", press.now, 1, -1);
      else if (press.state === "scroll") this.#wheel(press, press.now.x - was.x, press.now.y - was.y);
      return;
    }
    if (state === "") press.state = "over";
    else if (state === "held") { press.state = "drag"; this.#drag(press); }
    else if (state === "drag") this.#dragged(press);
  }

  #up(event: PointerEvent): void {
    const press = this.#press;
    if (!press || press.ended || !event.isTrusted || !hand(event, press)) return;
    if (press.canvas && (press.state !== "direct" || event.pointerId !== press.id)) event.stopPropagation();
    if (event.pointerId !== press.id) return;
    press.ended = true;
    this.#settle(press);
    const gone = event.type === "pointercancel";
    // (Held, and the browser took the finger all the same: the menu is still what was wanted.)
    if (press.state === "held") this.#menu(press);
    else if (press.canvas) {
      if (press.state === "drag") this.#pointer(press, event.type, press.now, 0);
      else if (press.state === "" && !gone) this.#click(press);
    } else if (press.state === "drag") {
      cancelAnimationFrame(this.#edge);
      if (press.target.closest(".xterm")) mouse(document, "mouseup", press.now);
    }
  }

  /** What was waited for has come. */
  #settle(press: Press): void {
    clearTimeout(press.timer);
    this.#ring.hidden = true;
  }

  #hold(press: Press): void {
    clearTimeout(press.timer);
    if (this.#press !== press || press.state !== "") return;
    press.state = "held";
    const scale = this.#host.scale();
    Object.assign(this.#ring.style, { left: `${press.x / scale}px`, top: `${press.y / scale}px` });
    this.#ring.hidden = false;
    if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(BUZZ_MS);
    const window = press.target.closest<HTMLElement>(".window");
    if (window && !press.canvas) this.#host.held(window);
    if (press.target instanceof HTMLTextAreaElement) press.word = this.#word(press, press.target);
  }

  /** The menu, where the finger was. */
  #menu(press: Press): void {
    const at = { x: press.x, y: press.y };
    if (press.canvas) {
      this.#pointer(press, "pointermove", at, 0, -1);
      this.#pointer(press, "pointerdown", at, 2, 2);
      this.#pointer(press, "pointerup", at, 0, 2);
      return;
    }
    const target = there(press);
    mouse(target, "contextmenu", at, 2);
    const window = target.closest<HTMLElement>(".window");
    if (window) this.#host.asked(window);
  }

  // ---- On a canvas --------------------------------------------------------------------------------

  /** A mouse's event in place of a finger's: with the finger's own pointer, which can then be captured. */
  #pointer(press: Press, type: string, at: { x: number; y: number }, buttons: number, button = 0): void {
    press.target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: press.id, pointerType: "touch", isPrimary: true, clientX: at.x, clientY: at.y, button, buttons }));
  }

  /** A tap. The second of two near each other is where the first was, as a program asks of a double click. */
  #click(press: Press): void {
    const time = performance.now(), again = time - this.#tap.time < DOUBLE_MS && Math.hypot(press.x - this.#tap.x, press.y - this.#tap.y) < DOUBLE_PX;
    const at = again ? this.#tap : press;
    this.#tap = { time, x: at.x, y: at.y };
    this.#pointer(press, "pointermove", at, 0, -1);
    this.#pointer(press, "pointerdown", at, 1);
    this.#pointer(press, "pointerup", at, 0);
  }

  /** Whether a finger's drag is the wheel's, which it is not in a picture scaled to its window or of a fixed size (games), a menu, or a dialogue. */
  #scrolls(canvas: HTMLElement): boolean {
    const window = canvas.closest<HTMLElement>(".window");
    return !!window && !window.matches(".fit, .fixed, .popup, [data-transient]") && this.#host.scrolls(window);
  }

  /** Whether the window's user has asked for its presses as they are (the title bar's tool), which it is offered at the first press. */
  #direct(canvas: HTMLElement): boolean {
    const window = canvas.closest<HTMLElement>(".window"), bar = window?.querySelector(":scope > .titlebar");
    if (!window || !bar || !this.#host.small() || !this.#host.scrolls(window)) return false;
    if (!bar.querySelector(".direct")) {
      const tool = document.createElement("button");
      tool.type = "button";
      tool.className = "direct";
      tool.title = "Direct touch";
      tool.setAttribute("aria-label", "Direct touch");
      tool.setAttribute("aria-pressed", "false");
      tool.addEventListener("click", () => tool.setAttribute("aria-pressed", String(window.toggleAttribute("data-direct"))));
      bar.append(tool);
    }
    return window.hasAttribute("data-direct");
  }

  /** The finger has moved so far: the wheel turned as much, or, where the window's contents scroll, those. */
  #wheel(press: Press, x: number, y: number): void {
    const taken = !press.target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: press.x, clientY: press.y, deltaX: -x, deltaY: -y }));
    const scale = this.#host.scale();
    if (!taken) press.target.closest(".content")?.scrollBy(-x / scale, -y / scale);
  }

  // ---- Elsewhere ----------------------------------------------------------------------------------

  /** A held finger has set off: what a mouse's button held would do from where it began. */
  #drag(press: Press): void {
    const target = press.target = there(press);
    if (target.closest(VIEWER) && this.#host.coarse()) {
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: press.id, pointerType: "mouse", isPrimary: true, clientX: press.x, clientY: press.y, button: 0, buttons: 1 }));
      const content = target.closest(VIEWER)!;
      const edge = () => {
        const box = content.getBoundingClientRect(), { y } = press.now;
        content.scrollTop += y < box.top + EDGE_PX ? -EDGE_STEP : y > box.bottom - EDGE_PX && y < box.bottom ? EDGE_STEP : 0;
        this.#edge = requestAnimationFrame(edge);
      };
      this.#edge = requestAnimationFrame(edge);
    } else if (target.closest(".xterm")) mouse(target, "mousedown", press);
    this.#dragged(press);
  }

  #dragged(press: Press): void {
    const { target, word, now } = press;
    if (word && target instanceof HTMLTextAreaElement) {
      const at = offsetAt(target, now.x, now.y);
      if (at !== null) target.setSelectionRange(Math.min(word[0], at), Math.max(word[1], at), at < word[0] ? "backward" : "forward");
    } else if (target.closest(".xterm")) mouse(document, "mousemove", now);
  }

  /**
   * The word held in a text window, selected, for the menu. What is selected already stays so if it was held; so does the caret
   * where the last tap put it, for Paste; and with no word there the caret comes to the place.
   */
  #word(press: Press, area: HTMLTextAreaElement): [number, number] | undefined {
    const at = offsetAt(area, press.x, press.y);
    if (at === null) return undefined;
    const { selectionStart: from, selectionEnd: to, value } = area;
    if (from !== to && at >= from && at <= to) return [from, to];
    if (from === to && document.activeElement === area && Math.abs(at - from) <= 1) return [from, from];
    let start = at, end = at;
    const letter = (i: number) => /[\p{L}\p{N}\p{M}_]/u.test(value.charAt(i));
    while (start > 0 && letter(start - 1)) start--;
    while (end < value.length && letter(end)) end++;
    area.focus({ preventScroll: true });
    area.setSelectionRange(start, end);
    return [start, end];
  }
}

/** Whether an event is a finger's, or the pencil's that is taken for one. */
const hand = (event: PointerEvent, press: Press) => event.pointerType === "touch" || (event.pointerType === "pen" && event.pointerId === press.id);

/** What was pressed, or what stands in its place since: a viewer may have been filled again while the finger held. */
function there(press: Press): HTMLElement {
  return press.target.isConnected ? press.target : document.elementFromPoint(press.x, press.y) as HTMLElement | null ?? press.target;
}

/** Whether the browser scrolls something with a drag here (a panel larger than the screen, a full icon bar), as the style sheet lets it. */
function scrolledByBrowser(canvas: HTMLElement): boolean {
  if (getComputedStyle(canvas).touchAction === "none") return false;
  const around = canvas.closest<HTMLElement>("#iconbar, .content");
  return !!around && (around.scrollWidth > around.clientWidth || around.scrollHeight > around.clientHeight);
}

function mouse(target: EventTarget, type: string, at: { x: number; y: number }, button = 0): void {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, detail: type === "contextmenu" ? 0 : 1, clientX: at.x, clientY: at.y, button, buttons: type === "mouseup" ? 0 : button === 2 ? 2 : 1 }));
}

/** Which character of a text field is at a place of the page, or null. */
function offsetAt(area: HTMLTextAreaElement, x: number, y: number): number | null {
  const at = document.caretPositionFromPoint?.(x, y);
  return at?.offsetNode === area ? at.offset : null;
}
