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
// finger at a time. Lifted while it still moves, a scrolling finger's scroll goes on and slows to a stop (#glide). A browser's own long press (contextmenu) counts as the hold where it comes first.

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

/** A scroll goes on at the speed the finger had in its last so many milliseconds: a finger that rested as long has none. */
const TRAIL_MS = 100;
/** From this speed, in pixels a millisecond, and at no more than this; and it is slowed to a third in this time. */
const GLIDE_LEAST = 0.15, GLIDE_MOST = 5, SLOWS_MS = 400;
/** One notch of the wheel, in pixels: programs act on whole ones (live-canvas.ts). At most so many are sent at once. */
const NOTCH = 100, NOTCHES_MOST = 3;
/** A program that has shown nothing new for this long after a notch is at its end, or too far behind. */
const NO_ANSWER_MS = 400;

/** The applications whose windows have Direct touch, by name, in this browser. */
const DIRECT_KEY = "ossys-direct-touch", DIRECT_MOST = 100;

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
  /** How many times a window's program has shown something new, or null if that is not known. */
  presents(window: HTMLElement): number | null;
  /** Asks which application a window is: Gestures.named hears (at once if it is known). */
  askApp(window: HTMLElement): void;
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
  /** On a canvas: where the finger was lately, and when; whether its program took the last of the wheel; and whether this press stopped a glide there, and so is no click. */
  trail: { time: number; x: number; y: number }[];
  wheeled?: boolean;
  stops: boolean;
}

export class Gestures {
  readonly #host: GestureHost;
  #press: Press | null = null;
  /** Shown round the finger once it has held. */
  readonly #ring = document.createElement("div");
  #tap = { time: -Infinity, x: 0, y: 0 };
  #edge = 0;
  /** The canvas whose scroll goes on without a finger, and its next frame. */
  #gliding: HTMLElement | null = null;
  #frame = 0;
  /** Where the finger was as it lifted. */
  #left = { x: 0, y: 0 };
  /** Which application a window is, once known. */
  readonly #apps = new WeakMap<HTMLElement, string>();

  constructor(host: GestureHost) {
    this.#host = host;
    this.#ring.id = "finger-held";
    this.#ring.hidden = true;
    host.root.append(this.#ring);
    // (Added after the desktop's own on #desktop, which so still hear every press: a menu put away, where the user pressed.)
    host.root.addEventListener("pointerdown", (event) => this.#down(event), true);
    window.addEventListener("pointermove", (event) => this.#move(event), true);
    document.addEventListener("visibilitychange", () => this.#still());
    for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, (event) => this.#up(event as PointerEvent), true);
    // (Another finger, put on a canvas while one is there, is not heard of at all.)
    for (const type of ["pointerenter", "pointerleave"]) host.root.addEventListener(type, (event) => {
      const press = this.#press, { pointerType, pointerId } = event as PointerEvent;
      if (press?.canvas && !press.ended && pointerType === "touch" && pointerId !== press.id) event.stopPropagation();
      // (Nor of the finger's leaving while what it scrolled goes on: #still says it.)
      if (type === "pointerleave" && event.isTrusted && this.#gliding && this.#gliding === event.target) event.stopPropagation();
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
      const state = this.#press?.state ?? "", ours = this.#press?.stops || (state !== "" && state !== "over") || (type === "touchmove" && !!(event.target as HTMLElement).closest(FURNITURE));
      if (event.cancelable && ours) event.preventDefault();
    }, { passive: false });
    host.root.addEventListener("dragstart", (event) => { if (this.#press && !this.#press.ended) event.preventDefault(); }, true);
  }

  /** Whether the desktop's own handling of a press among a viewer's icons (a drag, a selection box) is to wait for a hold. */
  waits(event: PointerEvent): boolean {
    return this.#host.coarse() && event.pointerType !== "mouse" && !!(event.target as HTMLElement).closest(VIEWER);
  }

  #down(event: PointerEvent): void {
    const stopped = this.#still(event.target);
    const target = event.target as HTMLElement, canvas = target.matches(CANVAS);
    // (A pencil is a finger but on a canvas, where it draws and presses as a mouse does.)
    if (!event.isTrusted || !(event.pointerType === "touch" || (event.pointerType === "pen" && !canvas && this.#host.coarse() && event.button === 0))) return;
    const first = this.#press?.ended ? null : this.#press;
    if (first) {
      // Another finger: two together scroll a canvas; anywhere else they are the browser's, to zoom with.
      if (first.canvas) event.stopPropagation();
      if (first.state === "" || (first.state === "held" && !first.canvas)) { this.#settle(first); if (first.canvas) this.#scroll(first); else first.state = "over"; }
      return;
    }
    this.#press = null;
    if (!canvas && !target.closest(HOLDS)) return;
    const direct = canvas && this.#direct(target);
    if (canvas && !direct) event.stopPropagation();
    const press: Press = { id: event.pointerId, target, canvas, x: event.clientX, y: event.clientY, now: { x: event.clientX, y: event.clientY },
      trail: [{ time: event.timeStamp, x: event.clientX, y: event.clientY }], stops: stopped === target, state: direct ? "direct" : "", timer: setTimeout(() => this.#hold(press), HOLD_MS) };
    this.#press = press;
  }

  #move(event: PointerEvent): void {
    const press = this.#press;
    if (!press || press.ended || !event.isTrusted || !hand(event, press)) return;
    if (event.pointerId !== press.id) { if (press.canvas) event.stopPropagation(); return; }
    if (press.state === "direct") return;
    if (press.canvas) event.stopPropagation();
    if (press.canvas) {
      press.trail.push({ time: event.timeStamp, x: event.clientX, y: event.clientY });
      while (press.trail[0]!.time < event.timeStamp - TRAIL_MS) press.trail.shift();
    }
    const was = press.now;
    press.now = { x: event.clientX, y: event.clientY };
    const { state } = press;
    if ((state === "" || state === "held") && Math.hypot(press.now.x - press.x, press.now.y - press.y) <= SLOP) { press.now = was; return; }
    if (state === "" || state === "held") this.#settle(press);
    if (press.canvas) {
      if (state === "" && scrolledByBrowser(press.target)) press.state = "over";
      else if (state === "" && this.#scrolls(press.target)) this.#scroll(press);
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
      else if (press.state === "scroll" && !gone) this.#glide(press, event.timeStamp);
      else if (press.state === "" && !gone && !press.stops) this.#click(press);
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
    if (!bar.querySelector(".direct")) this.offer(window);
    return window.hasAttribute("data-direct");
  }

  /** The tool put in a window's title bar, if it is one to have it, and its application asked for: it may have been chosen before. */
  offer(window: HTMLElement): void {
    const bar = window.querySelector(":scope > .titlebar");
    if (bar && !bar.querySelector(".direct") && this.#host.small() && this.#host.scrolls(window)) {
      const tool = document.createElement("button");
      tool.type = "button";
      tool.className = "direct";
      tool.title = "Direct touch";
      tool.setAttribute("aria-label", "Direct touch");
      tool.setAttribute("aria-pressed", "false");
      tool.addEventListener("click", () => {
        const on = !window.hasAttribute("data-direct"), app = this.#apps.get(window);
        if (app) keepDirect(app, on);
        // (The application's other windows with it, as those it opens next.)
        for (const one of app ? this.#host.root.querySelectorAll<HTMLElement>(".window") : []) if (this.#apps.get(one) === app) setDirect(one, on);
        setDirect(window, on);
      });
      bar.append(tool);
      this.#host.askApp(window);
    }
  }

  /** Which application a window is ("": none that can be named, and nothing is remembered). */
  named(window: HTMLElement, app: string): void {
    if (!app) return;
    this.#apps.set(window, app);
    // (Pressed before this was known, it is remembered now.)
    if (window.hasAttribute("data-direct")) keepDirect(app, true);
    else if (directApps().includes(app)) setDirect(window, true);
  }

  /** A drag is to scroll: the program's pointer comes to where it began, as a mouse's would be, for WebDog scrolls what is under it. */
  #scroll(press: Press): void {
    press.state = "scroll";
    this.#pointer(press, "pointermove", press, 0, -1);
  }

  /** The finger has moved so far: the wheel turned as much, or, where the window's contents scroll, those. */
  #wheel(press: Press, x: number, y: number): void {
    const taken = press.wheeled = !press.target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: press.x, clientY: press.y, deltaX: -x, deltaY: -y }));
    const scale = this.#host.scale();
    if (!taken) press.target.closest(".content")?.scrollBy(-x / scale, -y / scale);
  }

  /** Ends a scroll that goes on by itself, by a press on `under` if on anything; says where there was one. The program's pointer then leaves, unless a finger is there again. */
  #still(under: EventTarget | null = null): HTMLElement | null {
    const was = this.#gliding;
    this.#gliding = null;
    cancelAnimationFrame(this.#frame);
    if (was?.isConnected && was !== under) was.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "touch", clientX: this.#left.x, clientY: this.#left.y }));
    return was;
  }

  /**
   * The finger has lifted: its scroll goes on at the speed it had, slower and slower, a step a frame. Where the program
   * has the wheel each step is a whole notch or more, and the next waits until the program has shown something new, so
   * that one slower than the frames gets fewer of them and nothing queues; one that shows nothing is at its end. Where
   * the window's contents scroll, they go by pixels until they can go no further.
   */
  #glide(press: Press, lifted: number): void {
    const canvas = press.target, window = canvas.closest<HTMLElement>(".window"), content = canvas.closest(".content");
    let [vx, vy] = speedOf(press.trail, lifted);
    if (!window || !content || !canvas.isConnected || Math.hypot(vx, vy) < GLIDE_LEAST) return;
    const front = window.classList.contains("focused"), scale = this.#host.scale(), step = press.wheeled ? NOTCH : scale;
    let at = performance.now(), x = 0, y = 0;
    let sent: { presents: number; at: number } | null = null;
    /** Whole steps of what has come together, which stays without them. */
    const whole = (far: number) => Math.trunc(far / step) * step;
    /** One frame of it: whether there is more. */
    const goOn = (now: number): boolean => {
      if (!canvas.isConnected || window.classList.contains("focused") !== front) return false;
      // (A page held up goes on from where it was: no leap.)
      const passed = Math.min(50, Math.max(0, now - at)), slower = Math.exp(-passed / SLOWS_MS);
      at = now;
      x += vx * SLOWS_MS * (1 - slower);
      y += vy * SLOWS_MS * (1 - slower);
      vx *= slower;
      vy *= slower;
      const presents = press.wheeled ? this.#host.presents(window) : null;
      if (sent && presents === sent.presents) {
        if (now - sent.at > NO_ANSWER_MS) return false;
      } else {
        const dx = whole(x), dy = whole(y);
        sent = null;
        if (dx || dy) {
          x -= dx;
          y -= dy;
          if (press.wheeled) {
            const most = (far: number) => Math.max(-NOTCHES_MOST * NOTCH, Math.min(NOTCHES_MOST * NOTCH, far));
            this.#wheel(press, most(dx), most(dy));
            if (presents !== null) sent = { presents, at: now };
          } else {
            const { scrollLeft, scrollTop } = content;
            content.scrollBy(-dx / scale, -dy / scale);
            if (content.scrollLeft === scrollLeft && content.scrollTop === scrollTop) return false;
          }
        }
        // (What is left does not make another step.)
        if (Math.abs(x + vx * SLOWS_MS) < step && Math.abs(y + vy * SLOWS_MS) < step) return false;
      }
      return true;
    };
    const next = (now: number) => { if (goOn(now)) this.#frame = requestAnimationFrame(next); else this.#still(); };
    this.#gliding = canvas;
    this.#left = press.now;
    this.#frame = requestAnimationFrame(next);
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

/** How fast a finger went as it lifted, across and down, in pixels a millisecond. */
function speedOf(trail: Press["trail"], lifted: number): [number, number] {
  const from = trail.find((t) => t.time >= lifted - TRAIL_MS), to = trail.at(-1);
  if (!from || !to || from === to) return [0, 0];
  const time = Math.max(1, lifted - from.time), x = (to.x - from.x) / time, y = (to.y - from.y) / time, held = Math.min(1, GLIDE_MOST / Math.hypot(x, y));
  return [x * held || 0, y * held || 0];
}

function setDirect(window: HTMLElement, on: boolean): void {
  window.toggleAttribute("data-direct", on);
  window.querySelector(":scope > .titlebar .direct")?.setAttribute("aria-pressed", String(on));
}

/** The applications chosen, the last last. In localStorage, as it is this device's and not to go to a computer with the options; names alone. */
function directApps(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(DIRECT_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((k) => typeof k === "string") : [];
  } catch { return []; }
}
/** Off is remembered by the name's going: it is how every application begins. */
function keepDirect(app: string, on: boolean): void {
  const others = directApps().filter((k) => k !== app), kept = on ? [...others, app].slice(-DIRECT_MOST) : others;
  try { if (kept.length) localStorage.setItem(DIRECT_KEY, JSON.stringify(kept)); else localStorage.removeItem(DIRECT_KEY); } catch { /* not kept */ }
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
