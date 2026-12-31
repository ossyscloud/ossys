// The desktop under a finger (ADR 0168, docs/ref/desktop.md, "Phones"): loaded by desktop.ts when a finger first presses,
// or at the start where the main pointer is one, and never otherwise, so a mouse pays for none of it. What it does:
//  - says on #desktop what kind of screen it is, for page.css: `data-touch` (the main pointer is a finger: what is small
//    takes presses a little way round it; the larger title bars and menus are a setting's, desktop.ts), `data-small` (and the screen a phone's: one window at a time, filling the room), `data-keyboard`
//    (the on-screen keyboard is up), `data-keys` (the row of keys is shown);
//  - lets the on-screen keyboard come only when text is tapped;
//  - has a finger scroll a terminal, and the row of keys (keyrow.ts) type into the Terminal, Edit and drawn windows;
//  - gives a drawn window's program what the on-screen keyboard writes as keys (strokes.ts), and its title bar a button for that keyboard (ADR 0203);
//  - keeps a tablet's windows inside its screen, and what is typed in clear of the on-screen keyboard: inside.ts;
//  - makes of a finger's press what a mouse would have done: gestures.ts (ADR 0173).
// Nothing here is stored: it is what this device is, not a choice, and the user's choices may be shared with a computer.
// What it goes by of a phone was seen on one (docs/touch-study.md, "What the phone said"): the numbers below are where to change it.
import type { TerminalView } from "./console.ts";
import { element } from "./dom.ts";
import { Gestures } from "./gestures.ts";
import { Inside } from "./inside.ts";
import { ctrlBytes, keyBytes, KeyRow, typedKeys, type RowKey } from "./keyrow.ts";
import type { LiveCanvas } from "./live-canvas.ts";
import { type, typeChange, type Typist } from "./strokes.ts";

/** The main pointer is a finger. */
export const COARSE = "(pointer: coarse)";
/** A screen whose shorter side is under this many CSS pixels is a phone's. */
const PHONE_UNDER = 600;
/** What is seen of the page losing at least this much of its height (its width the same) is the on-screen keyboard, not the browser's own bar. */
const KEYBOARD_LEAST = 150;
/** The browser's bar and the keyboard come and go in a dozen steps: the desktop is laid out anew this long after the last. */
const SETTLED_MS = 150;
/** The line being typed in has this much of a text under its top. */
const LINE = 40;
/** What stands in a terminal's field, for Backspace to have something to take: with an empty one a keyboard says nothing. */
const FILLED = " ".repeat(32);
/** Fields the on-screen keyboard is for. */
const TYPED_IN = 'textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"])';

/**
 * In a drawn window the keyboard comes by the title bar's button. In these a tap brings it too, till the button has put it
 * away: a web page's address bar is tapped to be written in, and OSSys cannot see where; and RISC OS's programs have no
 * title bar of the desktop's.
 */
const TAPPED_APP = "WebDog", TAPPED_PERSONALITY = "RISC OS";
/** Applications that ask for text but go by keys alone: what no key writes is lost to them. */
const KEYS_ALONE = ["WebDog"];
/** Keys that an on-screen keyboard names without saying which key of a board they are. */
const NAMED: Record<string, string> = { Enter: "\r", Backspace: "\x7f", Tab: "\t" };

/** Windows that stay boxes on a phone (as page.css has them): their size is their own, and nobody is told of another. */
const BOXES = '[data-kind="box"], [data-kind="save"], [data-kind="form"], .fixed, [data-transient], .popup';
/** A drag in a terminal is the page's alone: the browser, left to make a fling of it, takes the next tap for the fling's end. */
const ours = (event: TouchEvent) => { if (event.cancelable && event.touches.length === 1) event.preventDefault(); };

/** What it needs of the desktop. */
export interface TouchHost {
  root: HTMLElement;
  /** How much the desktop is magnified. */
  scale(): number;
  /** The window with the keyboard, if any, and any window's terminal. */
  focused(): HTMLElement | null;
  terminal(window: HTMLElement): TerminalView | null;
  /** Every window's element; one's contents have another size; the window switcher asked for by its tool. */
  windows(): Iterable<HTMLElement>;
  resized(window: HTMLElement): void;
  /** The desktop moved a window, and gave it another size too; and a form made no taller than the room. */
  moved(window: HTMLElement, sized: boolean): void;
  fitForm(window: HTMLElement): void;
  switcher(): void;
  /** Whether a finger's drag scrolls in a canvas window (WebDog, X, SDL), not draws in it (Paint); and the menu shown, if any, put away. */
  scrolls(window: HTMLElement): boolean;
  closeMenu(): void;
  /** How many times a drawn window's program has shown something new (null: not known); and its application's name asked for, which comes to `named`. */
  presents(window: HTMLElement): number | null;
  /** A drawn window's canvas and its input; and which personality's program has a window ("": a native one). */
  drawn(window: HTMLElement): LiveCanvas | null;
  personality(window: HTMLElement): string;
  askApp(window: HTMLElement): void;
}

export class Touch {
  /** Whether windows are shown one at a time, filling the room: a phone. */
  small = false;
  /** Whether the main pointer is a finger: a phone or a tablet. */
  coarse = false;
  readonly #host: TouchHost;
  readonly #coarse = matchMedia(COARSE);
  readonly #gestures: Gestures;
  readonly #inside: Inside;
  /** Ends a finger's scrolling of a terminal, while there is any. */
  #scrolled: (() => void) | null = null;
  readonly #keys = new KeyRow((key, ctrl, again) => this.#pressed(key, ctrl, again), (held) => this.#held(held), (key, ctrl) => this.#lifted(key, ctrl));
  /** Where the letter after the row's Ctrl is written, so that none is left in the window's own field; and what it held last. */
  readonly #letters = element("input", "", { id: "keyrow-letters", type: "text", tabindex: "-1", "aria-label": "Control and a letter" });
  #lettersWere = "";
  /** The keyboard is being lent to the window's field and taken back: Ctrl stays held. */
  #lent = false;
  /** The terminal's field as it was last seen, and whether a word is being composed in it. */
  #field = "";
  #composing = false;
  /** In a drawn window's: the word being composed is a real keyboard's (a dead key, an input method), which is the program's own way. */
  #wordReal = false;
  /** Which application a drawn window is (null: asked and not yet known); and those whose keyboard the button put away. */
  readonly #apps = new WeakMap<HTMLElement, string | null>();
  readonly #hushed = new WeakSet<HTMLElement>();
  /** A key that says what it is is down: the emulator sends it, whatever the field gets. */
  #real = false;
  #settling: ReturnType<typeof setTimeout> | undefined;
  /** Whether the last press was a finger's (or a pen's), not a mouse's. */
  #finger = true;
  /** What was tapped to type in: the one field the on-screen keyboard comes for. */
  #typing: HTMLElement | null = null;
  /** Where in its window it was tapped, and how far down its text, till something is typed there. */
  #tapped = 0;
  #line: number | null = null;
  /** The page's width, and the greatest height it has had at that width: what it has without the on-screen keyboard. */
  #wide = 0;
  #tall = 0;
  #keyboard = false;
  /** While windows fill the room their programs hear of a new size as it comes about (the keyboard, a turn of the screen). */
  readonly #sizes = new ResizeObserver((entries) => {
    if (this.small) for (const { target } of entries) {
      const window = target.parentElement!, canvas = target.querySelector("canvas");
      if ((target as HTMLElement).offsetWidth === 0 || window.matches(BOXES)) continue;
      if (canvas && !this.#asked.has(window)) this.#asked.set(window, { width: `${canvas.offsetWidth}px`, height: `${canvas.offsetHeight}px` });
      this.#host.resized(window);
    }
  });
  /** The size a canvas was made with, before it filled the room. */
  readonly #asked = new WeakMap<HTMLElement, { width: string; height: string }>();

  constructor(host: TouchHost) {
    this.#host = host;
    const root = host.root;
    root.dataset.finger = "";
    this.#keys.show(false);
    quiet(this.#letters);
    this.#letters.removeAttribute("inputmode");
    this.#keys.el.append(this.#letters);
    root.append(this.#keys.el);
    for (const field of root.querySelectorAll<HTMLElement>(TYPED_IN)) if (field !== this.#letters) quiet(field);
    this.#inside = new Inside({
      room: () => { const room = root.querySelector<HTMLElement>("#windows")!; return { w: room.clientWidth, h: room.clientHeight }; },
      windows: host.windows, moved: host.moved, fitForm: host.fitForm,
    }, root);
    this.#coarse.addEventListener("change", () => this.measure());
    const settle = () => { clearTimeout(this.#settling); this.#settling = setTimeout(() => this.measure(), SETTLED_MS); };
    window.addEventListener("resize", settle);
    window.visualViewport?.addEventListener("resize", settle);
    window.addEventListener("pointerdown", (event) => { if (event.isTrusted) this.#finger = event.pointerType !== "mouse"; }, true);
    this.#gestures = new Gestures({
      root, scale: host.scale, small: () => this.small, coarse: () => this.coarse, scrolls: host.scrolls, presents: host.presents, askApp: (window) => this.#ask(window),
      held: () => this.#scrolled?.(),
      // (The emulator puts its selection in the field for its menu: it is made as new.)
      asked: (window) => { const area = window.dataset.kind === "terminal" ? this.#fieldOf(window) : null; if (area) setTimeout(() => this.#fill(area)); },
    });
    // A tap on text brings the keyboard. (A tap is a mousedown and a click once the finger lifts, which neither a scroll
    // nor a long press gives; where the page took the press for its own, only the click comes.)
    for (const type of ["mousedown", "click"]) root.addEventListener(type, (event) => {
      if (!this.#finger || !event.isTrusted || (event as MouseEvent).button !== 0) return;
      const target = event.target as HTMLElement;
      const field = target.closest<HTMLElement>(TYPED_IN) ?? target.closest(".window > .content")?.querySelector<HTMLElement>(".xterm-helper-textarea, textarea.raw-text");
      if (!field || (this.coarse && field.matches(".raw-text") && !this.#tapBrings(field.closest<HTMLElement>(".window")!))) return;
      const { clientY } = event as MouseEvent, down = (el: Element) => (clientY - el.getBoundingClientRect().top) / host.scale();
      this.#tapped = down(field.closest(".window") ?? root);
      this.#line = field === target ? down(field) + field.scrollTop : null;
      this.#type(field, field === target);
    }, true);
    // A field given the keyboard by the page (a window opened, a menu put away) does not bring it.
    root.addEventListener("focusin", (event) => {
      const field = event.target as HTMLElement;
      if (field.matches(".xterm-helper-textarea") || (this.coarse && field.matches(".raw-text"))) this.#fill(field as HTMLTextAreaElement);
      if (!this.#finger || field === this.#typing || field === this.#letters) return;
      this.#typing = null;
      if (field.matches(TYPED_IN)) quiet(field);
    });
    // One that loses it is made quiet at once, not when it has it again: the browser may have answered by then.
    root.addEventListener("focusout", (event) => {
      const field = event.target as HTMLElement;
      if (field === this.#letters) { if (!this.#lent) this.#keys.release(); return; }
      if (field === this.#typing) this.#typing = null;
      if (this.#finger && field.matches(TYPED_IN)) quiet(field);
    });
    for (const type of ["keydown", "keyup", "compositionstart", "compositionupdate", "compositionend", "beforeinput", "input"]) root.addEventListener(type, (event) => this.#written(event), true);
    this.#letters.addEventListener("input", () => this.#letter());
    this.#letters.addEventListener("keydown", (event) => { if (["Enter", "Escape", "Tab"].includes(event.key)) { event.preventDefault(); this.#keys.release(); } });
    root.addEventListener("input", () => { this.#line = null; }, true);
    root.addEventListener("pointerdown", (event) => { if (event.pointerType === "touch") this.#scroll(event); }, true);
    this.measure();
    for (const window of host.windows()) this.input(window);
  }

  /** Whether a press among a viewer's icons is to wait until it has been held (gestures.ts). */
  waits(event: PointerEvent): boolean { return this.#gestures.waits(event); }

  /** A window's program has asked for raw input; and which application a window is. */
  input(window: HTMLElement): void {
    this.#offer(window);
    this.#gestures.offer(window);
  }
  named(window: HTMLElement, app: string): void {
    this.#apps.set(window, app);
    this.#gestures.named(window, app);
  }
  #ask(window: HTMLElement): void {
    const app = this.#apps.get(window);
    if (app) this.#gestures.named(window, app);
    else if (app === undefined) { this.#apps.set(window, null); this.#host.askApp(window); }
  }

  /** The button for the on-screen keyboard, in the title bar of a drawn window that may be typed in. */
  #offer(window: HTMLElement): void {
    const bar = window.querySelector(":scope > .titlebar");
    if (!bar || !this.coarse || !this.#host.scrolls(window) || bar.querySelector(".keyboard")) return;
    this.#ask(window);
    const tool = element("button", "keyboard", { type: "button", "aria-label": "Keyboard", title: "Keyboard", "aria-pressed": "false" });
    // (The keyboard stays with what has it, or it would go before the button has said so.)
    for (const type of ["pointerdown", "mousedown"]) tool.addEventListener(type, (event) => { if (this.#host.focused() === window) event.preventDefault(); });
    tool.addEventListener("click", () => {
      const field = this.#host.drawn(window)!.field(), on = this.#typing !== field;
      if (on) { this.#hushed.delete(window); return this.#type(field, false); }
      this.#hushed.add(window);
      this.#typing = null;
      quiet(field);
      field.blur();
      field.focus({ preventScroll: true });
      this.#keys.release();
      this.#row();
    });
    bar.append(tool);
  }

  /** Whether a tap in a drawn window's contents brings the on-screen keyboard. */
  #tapBrings(window: HTMLElement): boolean {
    return !this.#hushed.has(window) && (this.#apps.get(window) === TAPPED_APP || this.#host.personality(window) === TAPPED_PERSONALITY);
  }

  /** The program of a drawn window, to type to (null: another window, or one without raw input). */
  #typist(window: HTMLElement | null): Typist | null {
    const live = window && this.coarse && this.#host.scrolls(window) ? this.#host.drawn(window) : null;
    if (!live) return null;
    return {
      press: (code, key, down, mods, repeat) => live.press(code, key, down, mods, repeat), write: (text) => live.write(text),
      takesText: live.wantsText && !KEYS_ALONE.includes(this.#apps.get(window!) ?? ""),
    };
  }

  /** What kind of screen this is now, and whether the on-screen keyboard is up. */
  measure(): void {
    const { root } = this.#host, view = window.visualViewport;
    // (The page's own size, not innerWidth and innerHeight, which are larger while something wider than the screen, as the
    // system console is, has the browser show the page smaller.)
    const { clientWidth: wide, clientHeight: high } = document.documentElement;
    // (What is seen, less any zoom of the user's: a browser that lays the keyboard over the page makes only this smaller.)
    const seen = view ? Math.min(high, Math.round(view.height * view.scale)) : high;
    const turned = wide !== this.#wide && this.#wide > 0;
    if (wide !== this.#wide) {
      if (turned) this.#turned();
      this.#wide = wide;
      this.#tall = 0;
      this.#keys.fit(wide);
    }
    // (Its own height too: turned with the keyboard up, it has never been seen whole.)
    this.#tall = Math.max(this.#tall, high);
    const coarse = this.coarse = this.#coarse.matches;
    const small = coarse && Math.min(this.#wide, this.#tall) < PHONE_UNDER;
    const keyboard = coarse && this.#tall - seen >= KEYBOARD_LEAST;
    // (The desktop is as high as what is seen, and only from here: it keeps its height while the browser's bar moves.)
    // (In the desktop's pixels, which its zoom makes more of.)
    root.style.setProperty("--seen", `${seen / this.#host.scale()}px`);
    root.toggleAttribute("data-touch", coarse);
    root.toggleAttribute("data-keyboard", keyboard);
    // The keyboard put away stays away until text is tapped again.
    if (this.#keyboard && !keyboard) {
      this.#keys.release();
      if (this.#typing) quiet(this.#typing);
      this.#typing = null;
    }
    const less = this.#keyboard && !keyboard;
    this.#keyboard = keyboard;
    if (small !== this.small) {
      this.small = small;
      root.toggleAttribute("data-small", small);
      this.#sizes.disconnect();
      for (const window of this.#host.windows()) if (small) this.framed(window); else requestAnimationFrame(() => this.#host.resized(window));
    }
    this.#row();
    // (Now that the room is what it is to be.)
    this.#inside.on = coarse && !small;
    if (!keyboard) this.#inside.typing = null;
    if (turned) this.#inside.turned();
    else if (less) this.#inside.back();
    this.#clear();
  }

  /** What is typed in is kept above the on-screen keyboard: a tablet's window, and a field in a menu. */
  #clear(): void {
    const field = this.#typing;
    if (!this.#keyboard || !field?.isConnected) return;
    const { root } = this.#host, window = field.closest<HTMLElement>(".window"), menu = field.closest<HTMLElement>(".menu");
    const under = () => (field.getBoundingClientRect().bottom - root.getBoundingClientRect().bottom) / this.#host.scale() + 8;
    if (menu && under() > 0) menu.style.top = `${menu.offsetTop - under()}px`;
    if (!window) return;
    if (!this.small) { this.#inside.typing = { window, y: this.#tapped }; this.#inside.fit(window); }
    // (The line tapped in a text now less tall; and in contents that scroll, as a long form's, the field.)
    if (field.matches("textarea") && this.#line !== null && field.scrollTop + field.clientHeight - LINE < this.#line) field.scrollTop = this.#line + LINE - field.clientHeight;
    if (field.matches(".xterm-helper-textarea, .raw-text")) return;
    for (let inside = field.parentElement; inside && inside !== window; inside = inside.parentElement) {
      if (inside.scrollHeight <= inside.clientHeight || getComputedStyle(inside).overflowY === "visible") continue;
      const box = inside.getBoundingClientRect(), at = field.getBoundingClientRect(), off = (at.top + at.bottom - box.top - box.bottom) / 2;
      if (at.height < box.height && Math.abs(off) > box.height / 4) inside.scrollTop += off / this.#host.scale();
    }
  }

  /** The phone was turned: a menu is not where it was asked for, and a form's height was for the other way up. */
  #turned(): void {
    this.#host.closeMenu();
    if (this.small) for (const window of this.#host.windows()) if (window.dataset.kind === "form") Object.assign(window.querySelector<HTMLElement>(":scope > .content")!.style, { maxHeight: "", overflowY: "" });
  }

  /** A window was made (or the screen became a phone's): the tool that shows the window switcher, and its size watched. */
  framed(window: HTMLElement): void {
    const corner = window.querySelector(":scope > .resize");
    // (More of a corner than is seen, for a finger: page.css.)
    if (corner && !corner.firstElementChild) corner.append(element("i"));
    if (!this.small) return this.#inside.framed(window);
    const content = window.querySelector(":scope > .content"), bar = window.querySelector(":scope > .titlebar");
    if (!content || !bar) return;
    this.#sizes.observe(content);
    if (bar.querySelector(".windows")) return;
    const tool = element("button", "windows", { type: "button", "aria-label": "Windows", title: "Windows" });
    tool.addEventListener("click", () => this.#host.switcher());
    bar.append(tool);
  }

  /** Windows' furniture has another size, or the desktop another zoom. */
  refit(): void { this.#inside.turned(); }

  /** A suspended session's window was put where it was, perhaps on a larger screen. */
  placed(window: HTMLElement): void { this.#inside.again(window); }

  /** A program said its canvas keeps its size (set-fixed), having made it: it has the size it asked for again, and is a box. */
  fixed(window: HTMLElement): void {
    const size = this.#asked.get(window);
    if (!this.small || !size) return;
    Object.assign(window.querySelector<HTMLElement>(":scope > .content")!.style, size);
    this.#host.resized(window);
  }

  /** Another window has the keyboard (or none): the on-screen keyboard waits for a tap there, and the row of keys comes or goes with it. */
  focusMoved(): void {
    if (this.#typing && !this.#host.focused()?.contains(this.#typing)) this.#typing = null;
    else this.#clear();
    this.#row();
  }

  /** The row of keys is there for the Terminal and Edit, and for a drawn window while its keyboard is asked for. */
  #row(): void {
    const window = this.#host.focused();
    // (The same listener twice is one.)
    if (window?.dataset.kind === "terminal") window.querySelector<HTMLElement>(":scope > .content")!.addEventListener("touchmove", ours, { passive: false });
    const on = this.#coarse.matches && !!window && (window.matches('[data-kind="terminal"], [data-kind="text"]') || (!!this.#typing?.matches(".raw-text") && window.contains(this.#typing)));
    for (const tool of this.#host.root.querySelectorAll(".titlebar .keyboard")) tool.setAttribute("aria-pressed", String(!!this.#typing && tool.closest(".window")!.contains(this.#typing)));
    if (on === this.#keys.el.hidden) this.#keys.show(on);
    const shown = this.#host.root.hasAttribute("data-keys");
    this.#host.root.toggleAttribute("data-keys", on);
    // (A tablet's window under the row makes way for it, and is back where it was when the row has gone.)
    if (on && !shown) this.#inside.again(window!); else if (!on && shown) this.#inside.back();
  }

  /** Text was tapped: its field may have the on-screen keyboard. */
  #type(field: HTMLElement, itself: boolean): void {
    if (this.#typing === field) return;
    this.#typing = field;
    quiet(field);
    field.removeAttribute("inputmode");
    // (A field tapped itself has the focus by the tap. A hidden one is given it afresh: having it already, it would not
    // bring the keyboard.)
    if (!itself) { field.blur(); this.#give(field); }
    if (field.matches(".raw-text")) this.#row();
    this.#clear();
  }

  /** Gives a field the focus with leave to bring the on-screen keyboard, or keep it. */
  #give(field: HTMLElement): void {
    this.#typing = field;
    field.removeAttribute("inputmode");
    field.focus({ preventScroll: true });
  }

  /** The field of the window with the keyboard. */
  #fieldOf(window: HTMLElement | null): HTMLTextAreaElement | null {
    return window?.querySelector<HTMLTextAreaElement>(":scope > .content .xterm-helper-textarea, :scope > .content > textarea:not(.raw-paste)") ?? null;
  }

  /** A terminal's field made as new: nothing in it a keyboard could go back to. */
  #fill(area: HTMLTextAreaElement): void {
    this.#composing = false;
    this.#field = area.value = FILLED;
  }

  /**
   * What an on-screen keyboard writes for a terminal reaches the program as it is typed. The emulator would wait for the
   * word's end, and take a word made shorter by several letters for one Backspace: it is not told of these events, but of
   * what changed in its field. (Keys that say what they are, as Enter and a real keyboard's do, are the emulator's as ever.)
   */
  #written(event: Event): void {
    const area = event.target as HTMLTextAreaElement;
    if (this.coarse && area.matches(".raw-text")) return this.#drawnWritten(event, area);
    if (!this.#finger || !this.#coarse.matches || !area.matches(".xterm-helper-textarea")) return;
    if (event.type === "keyup") { this.#real = false; return; }
    if (event.type === "keydown") {
      const { keyCode, key } = event as KeyboardEvent;
      this.#real = keyCode !== 229;
      if (keyCode === 229) event.stopPropagation();
      // (The line is sent: what was written of it is no longer there to be mended.)
      else if (key === "Enter") setTimeout(() => { if (!this.#composing && document.activeElement === area) this.#fill(area); });
      return;
    }
    if (this.#real) { if (event.type === "input") this.#field = area.value; return; }
    event.stopPropagation();
    if (event.type === "compositionstart") this.#composing = true;
    if (event.type === "input") {
      const before = this.#field, terminal = this.#host.terminal(area.closest<HTMLElement>(".window")!);
      this.#field = area.value;
      const keys = typedKeys(before, area.value);
      if (keys) terminal?.type(keys);
    }
    if (event.type === "compositionend") this.#composing = false;
    if (!this.#composing && event.type !== "beforeinput" && (area.value.length < FILLED.length / 4 || area.value.length > 1000)) this.#fill(area);
  }

  /**
   * The same in a drawn window's field, whose program is sent keys (strokes.ts). What a real keyboard does goes on to
   * live-canvas.ts as ever, with nothing of ours in the field: it says which key of the board each is (`code`), which
   * an on-screen one does not.
   */
  #drawnWritten(event: Event, area: HTMLTextAreaElement): void {
    const { code = "", key = "" } = event as Partial<KeyboardEvent>, board = code !== "" && code !== "Unidentified";
    if (event.type === "keydown") {
      this.#real = board;
      if (this.#real) { if (!this.#composing) this.#field = area.value = ""; return; }
      event.stopPropagation();
      const window = area.closest<HTMLElement>(".window"), to = this.#typist(window), named = NAMED[key];
      if (!named || !to) return;
      event.preventDefault();
      type(to, named, this.#keys.take());
      if (key === "Enter") setTimeout(() => { if (!this.#composing && document.activeElement === area) this.#fill(area); });
      return;
    }
    if (event.type === "keyup") {
      this.#real = false;
      if (!board) return event.stopPropagation();
      setTimeout(() => { if (!this.#real && !this.#composing && document.activeElement === area) this.#fill(area); });
      return;
    }
    if (event.type === "compositionstart") { this.#composing = true; this.#wordReal = this.#real; }
    const real = this.#real || (this.#composing && this.#wordReal);
    if (event.type === "compositionend") this.#composing = false;
    if (real) return;
    event.stopPropagation();
    if (event.type === "input") {
      const before = this.#field, to = this.#typist(area.closest<HTMLElement>(".window"));
      this.#field = area.value;
      if (to && before !== area.value) {
        const ctrl = this.#keys.ctrl;
        typeChange(to, before, area.value, ctrl);
        // (A chord is no part of a word: the keyboard begins another.)
        if (ctrl) { this.#keys.take(); return this.#anew(area); }
      }
    }
    if (!this.#composing && event.type !== "beforeinput" && (area.value.length < FILLED.length / 4 || area.value.length > 1000)) this.#fill(area);
  }

  /** The word being written in a field ends here, for the keyboard too. */
  #anew(area: HTMLTextAreaElement): void {
    if (area !== this.#typing) return this.#fill(area);
    area.blur();
    this.#give(area);
  }

  /** The row's Ctrl is held: the next letter is written in a field of the row's. Let go: the window's has the focus back. */
  #held(on: boolean): void {
    // (A drawn window would hear that it lost the keyboard: its own field serves, as nothing is left there.)
    if (on && this.#typist(this.#host.focused())) return;
    if (on) {
      this.#lettersWere = this.#letters.value = "";
      this.#letters.focus({ preventScroll: true });
    } else if (document.activeElement === this.#letters) {
      const field = this.#fieldOf(this.#host.focused());
      if (field) this.#give(field); else this.#letters.blur();
    }
  }

  /** A letter for the row's Ctrl, however the keyboard wrote it. */
  #letter(): void {
    const letters = typedKeys(this.#lettersWere, this.#letters.value).replaceAll("\x7f", "");
    this.#lettersWere = this.#letters.value;
    for (const letter of letters) {
      if (!this.#keys.take()) return;
      const window = this.#host.focused(), terminal = window && this.#host.terminal(window), field = this.#fieldOf(window);
      if (terminal) {
        const code = ctrlBytes(new TextEncoder().encode(letter));
        terminal.type(code ? new TextDecoder().decode(code) : letter);
      } else if (field) this.#lend(field, () => shortcut(field, letter));
    }
  }

  /** Does something in a window's field with the focus there, which goes back to the row's while Ctrl is still held. */
  #lend(field: HTMLElement, act: () => void): void {
    this.#lent = true;
    if (document.activeElement !== field) field.focus({ preventScroll: true });
    act();
    if (this.#keys.ctrl) { this.#lettersWere = this.#letters.value = ""; this.#letters.focus({ preventScroll: true }); }
    this.#lent = false;
  }

  /** A finger drags a terminal's text under it, a line at a time. */
  #scroll(down: PointerEvent): void {
    const window = (down.target as HTMLElement).closest<HTMLElement>('.window[data-kind="terminal"]');
    const terminal = window && (down.target as HTMLElement).closest(".content") ? this.#host.terminal(window) : null;
    const line = (terminal?.cell?.h ?? 0) * this.#host.scale();
    if (!terminal || !line || !down.isPrimary) return;
    let at = down.clientY;
    const move = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      const lines = Math.trunc((event.clientY - at) / line);
      if (!lines) return;
      at += lines * line;
      terminal.drag(lines);
    };
    const end = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      this.#scrolled = null;
      globalThis.removeEventListener("pointermove", move, true);
      globalThis.removeEventListener("pointerup", end, true);
      globalThis.removeEventListener("pointercancel", end, true);
    };
    // (Held, it selects, or asks for the menu, and scrolls no more.)
    this.#scrolled = () => end(down);
    globalThis.addEventListener("pointermove", move, true);
    globalThis.addEventListener("pointerup", end, true);
    globalThis.addEventListener("pointercancel", end, true);
  }

  /** A key of the row, for the window with the keyboard. */
  #pressed(key: RowKey, ctrl: boolean, again = false): void {
    const window = this.#host.focused();
    if (!window) return;
    const terminal = this.#host.terminal(window);
    const area = this.#fieldOf(window);
    const drawn = this.#typist(window);
    if (drawn) {
      if (area && !again && area.value !== FILLED) this.#anew(area);
      if (key.length === 1) return type(drawn, key, ctrl);
      if (ctrl && !again) drawn.press("ControlLeft", "Control", true, 2);
      return drawn.press(key, key, true, ctrl ? 2 : 0, again);
    }
    if (terminal) {
      // (The word being written ends here, for the keyboard too, or it would be mended where the cursor no longer is.)
      if (area && area === this.#typing && area.value !== FILLED) { area.blur(); this.#give(area); }
      return terminal.type(keyBytes(key, ctrl, terminal.applicationKeys));
    }
    if (area) this.#lend(area, () => this.#edit(area, key, ctrl));
  }

  /** The key came up: only a drawn window's program has heard that it was down. */
  #lifted(key: RowKey, ctrl: boolean): void {
    const drawn = key.length > 1 ? this.#typist(this.#host.focused()) : null;
    drawn?.press(key, key, false, ctrl ? 2 : 0);
    if (ctrl) drawn?.press("ControlLeft", "Control", false);
  }

  /** A key of the row in a text window. */
  #edit(area: HTMLTextAreaElement, key: RowKey, ctrl: boolean): void {
    if (key === "Tab" || key.length === 1) document.execCommand("insertText", false, key === "Tab" ? "\t" : key);
    else if (key === "Escape") area.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
    else {
      const down = key === "ArrowDown", across = key === "ArrowLeft" || key === "ArrowRight";
      getSelection()?.modify("move", down || key === "ArrowRight" ? "forward" : "backward", across ? (ctrl ? "word" : "character") : ctrl ? "paragraph" : "line");
    }
  }
}

/** Keeps the on-screen keyboard down while a field has the focus, and the keyboard from mending what is typed when it does come. */
function quiet(field: HTMLElement): void {
  field.setAttribute("inputmode", "none");
  for (const name of ["autocapitalize", "autocorrect", "autocomplete"]) field.setAttribute(name, "off");
  field.setAttribute("spellcheck", "false");
}

/** A letter with Ctrl in a text window: what the browser would have done with it, else the key itself, for the desktop (Ctrl-S). */
function shortcut(area: HTMLTextAreaElement, letter: string): void {
  const key = letter.slice(0, 1).toLowerCase();
  const command = { a: "selectAll", c: "copy", x: "cut" }[key];
  // (The page has one history: the letters written for Ctrl are steps of it, undone first. They end what could be redone.)
  if (key === "z") { const was = area.value; for (let i = 0; i < 4 && area.value === was; i++) document.execCommand("undo"); return; }
  if (command) document.execCommand(command);
  else area.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, bubbles: true, cancelable: true }));
}
