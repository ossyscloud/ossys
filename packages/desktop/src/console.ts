// Terminals on the page: a terminal emulator (xterm.js) showing the bytes a terminal device in
// the kernel writes and sending it what is typed. The emulator only draws; echo, line editing
// and signals are the terminal device's business (the Console module, or the Wimp for a
// Terminal window), as on any Unix terminal.
import { Terminal } from "@xterm/xterm";
import type { TerminalStyle } from "@ossys/kernel";
import type { ToKernel } from "./protocol.ts";
import { routeStyleAttributes, withSheetsForStyles } from "./sheets.ts";

const utf8 = new TextEncoder();
// The system console's size before it is first fitted to the page (and while it cannot be).
const COLS = 100;
const ROWS = 30;
/** How long the page's size must stay put before the console is fitted to it again, in milliseconds. */
const FIT_AFTER_MS = 80;
/** The width of the emulator's own scroll bar (xterm.js 6's), which the system console shows over its right edge. */
const SCROLL_BAR = 14;
/** The system console is never smaller than this: in a smaller browser window the page scrolls instead. */
const LEAST = { cols: 80, rows: 24 };

/** Where a piece of input came from (screen.ts of the modules has the same, and says what each is). */
type InputOrigin = "typed" | "pasted" | "other";

export interface TerminalOptions {
  cols: number;
  rows: number;
  /** What was typed, as UTF-8. `origin`: whether the user typed it or pasted it, as far as that is known (ADR 0183). */
  onInput(bytes: Uint8Array, origin: InputOrigin): void;
  /** The size in characters changed (after `fit`). */
  onSize?(rows: number, cols: number): void;
  /**
   * For a terminal in a window, which keeps some keys from the program in it, as LXTerminal
   * does: Ctrl-Shift-C copies the selection (`onCopy`), Ctrl-Shift-V and Shift-Insert paste
   * (left to the browser, whose paste event the window answers), and Ctrl-Shift with +, - or
   * 0 are its owner's (`onKey`, named "Ctrl+Shift++" and so on).
   */
  onCopy?(text: string): void;
  onKey?(key: string): void;
  /** The selection changed (said once it has settled). */
  onSelection?(text: string): void;
  /** The view moved over the scrollback, or there is more or less of it. */
  onScroll?(): void;
  /** The bell rang, and the terminal's style says it is to be heard. */
  onBell?(): void;
}

/** One terminal emulator in an element, with a copy of its text kept in `mirror`. */
export class TerminalView {
  readonly #mirror: HTMLElement;
  readonly #term: Terminal;
  readonly #el: HTMLElement;
  #mirrorDue = false;
  #bell = false;

  /** `mirror` receives the screen's text, for screen readers and for tests. */
  constructor(el: HTMLElement, mirror: HTMLElement, options: TerminalOptions) {
    this.#mirror = mirror;
    this.#el = el;
    this.#term = new Terminal({
      cols: options.cols, rows: options.rows, scrollback: 5000, cursorBlink: true,
      fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 14,
      theme: { background: "#000000", foreground: "#eeeeee" },
    });
    // F12 belongs to the desktop (it switches to the system console and back).
    this.#term.attachCustomKeyEventHandler((event) => {
      if (event.key === "F12") return false;
      if (!options.onCopy || event.altKey || event.metaKey) return true;
      // Shift-Insert and Ctrl-Shift-V paste: the browser does it, as a paste event.
      if (event.shiftKey && (event.key === "Insert" || (event.ctrlKey && event.key.toLowerCase() === "v"))) return false;
      if (!event.ctrlKey || !event.shiftKey) return true;
      const key = event.key.toLowerCase() === "c" ? "c" : "+=".includes(event.key) ? "+" : "_-".includes(event.key) ? "-" : ")0".includes(event.key) ? "0" : "";
      if (!key) return true;
      // (The browser has uses of its own for these keys: they are ours here.)
      event.preventDefault();
      if (event.type === "keydown") { if (key === "c") options.onCopy(this.#term.getSelection()); else options.onKey?.(`Ctrl+Shift+${key}`); }
      return false;
    });
    // (Its style sheets as constructed ones, and its cells' colours by the CSSOM: the page's policy allows no inline
    // style. Its own style sheet, xterm.css, is the page's: terminal.css.)
    routeStyleAttributes();
    withSheetsForStyles(() => this.#term.open(el));
    this.#term.onData((data) => options.onInput(utf8.encode(data), this.#origin(data)));
    // (What an input method or an on-screen keyboard writes, the emulator reads from its field a moment after the event.)
    const soon = () => { this.#writing++; setTimeout(() => setTimeout(() => { this.#writing--; })); };
    el.addEventListener("compositionend", soon, true);
    el.addEventListener("keydown", (event) => { if (event.keyCode === 229) soon(); }, true);
    this.#term.onResize(({ rows, cols }) => options.onSize?.(rows, cols));
    // Refresh the text copy once the emulator has finished taking in what was written.
    this.#term.onScroll(() => options.onScroll?.());
    this.#term.onBell(() => { if (this.#bell) options.onBell?.(); });
    let selecting: ReturnType<typeof setTimeout> | undefined;
    this.#term.onSelectionChange(() => {
      clearTimeout(selecting);
      selecting = setTimeout(() => options.onSelection?.(this.#term.getSelection()), 100);
    });
    this.#term.onWriteParsed(() => {
      options.onScroll?.();
      if (this.#mirrorDue) return;
      this.#mirrorDue = true;
      requestAnimationFrame(() => { this.#mirrorDue = false; this.#updateMirror(); });
    });
    el.addEventListener("click", () => this.#term.focus());
    // Where the shell is (OSC 7, which /etc/bash.bashrc has bash say at each prompt in a Terminal window): kept for a
    // suspended session, whose Terminal comes back there.
    this.#term.parser.registerOscHandler(7, (data) => {
      try { const url = new URL(data); if (url.protocol === "file:") this.cwd = decodeURIComponent(url.pathname); } catch { /* not a place */ }
      return true;
    });
  }

  /** The directory the shell last said it was in (OSC 7), or "". */
  cwd = "";

  /** Everything the terminal holds, scrollback included, as text: a line to a line, wrapped lines joined, trailing blanks gone. */
  text(): string {
    const buffer = this.#term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n");
  }

  /**
   * The terminal as it is, as bytes to write into a new one of the same size (a suspended session's Terminal
   * window): the text, scrollback included, the alternate screen if it is showing, where the cursor is, and the
   * modes a program set for its keys, each character with its colours and the like (bold, underline, inverse). Once what
   * was written has been taken in.
   */
  screen(): Promise<string> {
    return new Promise((done) => this.#term.write("", () => done(this.#screen())));
  }

  #screen(): string {
    type Buffer = Terminal["buffer"]["normal"];
    type Line = NonNullable<ReturnType<Buffer["getLine"]>>;
    type Cell = NonNullable<ReturnType<Line["getCell"]>>;
    const colour = (base: number, palette: boolean, rgb: boolean, value: number) =>
      palette ? `;${base};5;${value}` : rgb ? `;${base};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}` : "";
    // A cell's colours and the like, as the parameters of one SGR sequence that sets them from nothing.
    const look = (c: Cell) =>
      "0" + (c.isBold() ? ";1" : "") + (c.isDim() ? ";2" : "") + (c.isItalic() ? ";3" : "") + (c.isUnderline() ? ";4" : "") + (c.isBlink() ? ";5" : "") +
      (c.isInverse() ? ";7" : "") + (c.isInvisible() ? ";8" : "") + (c.isStrikethrough() ? ";9" : "") +
      colour(38, c.isFgPalette(), c.isFgRGB(), c.getFgColor()) + colour(48, c.isBgPalette(), c.isBgRGB(), c.getBgColor());
    // A line's text with its colours: each run of cells that look alike after the sequence that sets their look, to
    // the last cell that shows anything (a character, or a background), and the look put back at its end.
    const row = (line: Line | undefined) => {
      if (!line) return "";
      const cells: [look: string, chars: string][] = [];
      let end = 0;
      for (let x = 0; x < line.length; x++) {
        const c = line.getCell(x);
        if (!c || c.getWidth() === 0) continue;
        const chars = c.getChars() || " ", l = look(c);
        cells.push([l, chars]);
        if (chars !== " " || l !== "0") end = cells.length;
      }
      let out = "", now = "0";
      for (const [l, chars] of cells.slice(0, end)) {
        if (l !== now) out += `\x1b[${now = l}m`;
        out += chars;
      }
      return now === "0" ? out : `${out}\x1b[0m`;
    };
    const lines = (buffer: Buffer, from: number, to: number) => {
      let out = "";
      for (let y = from; y < to; y++) {
        const line = buffer.getLine(y);
        if (y > from && !line?.isWrapped) out += "\r\n";
        out += row(line);
      }
      return out;
    };
    const at = (buffer: Buffer) => `\x1b[${buffer.cursorY + 1};${buffer.cursorX + 1}H`;
    const { normal, alternate } = this.#term.buffer;
    // (The cursor put back counted from the last line written, where writing leaves it, not from the top of the screen:
    // the new terminal may have more or fewer rows by the time it takes this in, its window fitted meanwhile.)
    const up = normal.length - 1 - (normal.baseY + normal.cursorY);
    let out = lines(normal, 0, normal.length) + (up > 0 ? `\x1b[${up}A` : "") + `\x1b[${normal.cursorX + 1}G`;
    if (this.#term.buffer.active.type === "alternate") {
      out += "\x1b[?1049h";
      for (let y = 0; y < alternate.length; y++) out += `\x1b[${y + 1};1H${row(alternate.getLine(y))}`;
      out += at(alternate);
    }
    const m = this.#term.modes;
    if (m.applicationCursorKeysMode) out += "\x1b[?1h";
    if (m.applicationKeypadMode) out += "\x1b=";
    if (m.bracketedPasteMode) out += "\x1b[?2004h";
    const mouse = { x10: "9", vt200: "1000", drag: "1002", any: "1003" }[m.mouseTrackingMode as string];
    if (mouse) out += `\x1b[?${mouse}h`;
    return out;
  }

  get rows() { return this.#term.rows; }
  get cols() { return this.#term.cols; }
  write(bytes: Uint8Array): void { this.#term.write(bytes); }
  focus(): void { this.#term.focus(); }
  blur(): void { this.#term.blur(); }
  /** Takes text as if it had been typed. */
  type(text: string, origin: InputOrigin = "typed"): void { this.#as(origin, () => this.#term.input(text, true)); }

  /** Where the input being passed on came from, where this view gave it to the emulator itself. */
  #given: InputOrigin | null = null;
  #writing = 0;
  #as(origin: InputOrigin, give: () => void): void { this.#given = origin; try { give(); } finally { this.#given = null; } }
  /**
   * Where a piece of input came from. The emulator passes on a key within its event, which is asked for here; what else comes of
   * itself (its answers to codes a program wrote, reports of the pointer) is nobody's typing. An on-screen keyboard's offer of what
   * is on the clipboard comes as typed text, all at once: with a "/" within it, it counts as pasted, as in a field (pasted.ts).
   */
  #origin(data: string): InputOrigin {
    const event = globalThis.event, key = event?.isTrusted === true && /^(key|input|composition)/.test(event.type);
    const origin = this.#given ?? (key || (this.#writing > 0 && !/\p{Cc}/u.test(data)) ? "typed" : "other");
    return origin === "typed" && data.length > 1 && data.includes("/") ? "pasted" : origin;
  }
  /** Clears the screen and everything scrolled off it. */
  reset(): void { this.#term.reset(); this.#updateMirror(); }
  /**
   * Makes the terminal as many characters wide and high as its element has room for. (All of
   * the room: the emulator's fit add-on would keep some back for a scroll bar of its own,
   * which a window does not show; `keep` is how many pixels on the right to keep back for one
   * that is shown; `least` is the fewest characters it may have, though there is room for fewer.)
   */
  fit(keep = 0, least = { cols: 2, rows: 1 }): void {
    const room = getComputedStyle(this.#el);
    const [width, height] = [parseFloat(room.width) - keep, parseFloat(room.height)];
    if (!(width > 0) || !(height > 0)) return;
    const cell = this.cell;
    if (!cell) return;
    // (A whisker over, so that a size which is exactly so many characters is taken as that many.)
    const cols = Math.max(least.cols, Math.floor(width / cell.w + 0.01)), rows = Math.max(least.rows, Math.floor(height / cell.h + 0.01));
    if (cols !== this.#term.cols || rows !== this.#term.rows) this.#term.resize(cols, rows);
  }
  /** The size of one character cell in pixels, or null while the terminal is not shown. */
  get cell(): { w: number; h: number } | null {
    const screen = this.#el.querySelector<HTMLElement>(".xterm-screen");
    if (!screen || !screen.offsetWidth || !screen.offsetHeight) return null;
    return { w: screen.offsetWidth / this.#term.cols, h: screen.offsetHeight / this.#term.rows };
  }
  dispose(): void { this.#term.dispose(); }

  /** The selected text ("" if there is none). */
  get selection(): string { return this.#term.getSelection(); }
  /** Selects all the text there is, scrollback included, or none of it. */
  selectAll(all: boolean): void { if (all) this.#term.selectAll(); else this.#term.clearSelection(); }
  /** Takes text as pasted: marked as a paste if the program has asked for that. */
  paste(text: string): void { this.#as("pasted", () => this.#term.paste(text)); }
  /** Forgets the scrollback, and clears the screen down to the cursor's line. */
  clear(): void { this.#term.clear(); this.#updateMirror(); }
  /** Where the view is over everything kept: its first line, how many it shows, and how many there are. */
  get scroll(): { top: number; rows: number; lines: number } {
    const buffer = this.#term.buffer.active;
    return { top: buffer.viewportY, rows: this.#term.rows, lines: buffer.length };
  }
  /** Whether the program asked for the cursor keys' other codes. */
  get applicationKeys(): boolean { return this.#term.modes.applicationCursorKeysMode; }
  /**
   * A finger dragged the text down by so many lines (up, if fewer than none): the scrollback follows it, and a program that has
   * the whole screen (less, vim), which has none, hears the cursor keys, as it does of a wheel.
   */
  drag(lines: number): void {
    const alternate = this.#term.buffer.active.type === "alternate";
    if (alternate) this.type(`\x1b${this.applicationKeys ? "O" : "["}${lines > 0 ? "A" : "B"}`.repeat(Math.abs(lines)));
    else this.scrollTo(this.scroll.top - lines);
  }
  scrollTo(line: number): void { this.#term.scrollToLine(Math.max(0, Math.round(line))); }
  /** The size of the text, in pixels. */
  get fontSize(): number { return this.#term.options.fontSize ?? 14; }

  /** Changes how the terminal looks and behaves. (Its size in characters is the caller's to see to: `fit`.) */
  setStyle(style: TerminalStyle): void {
    const o = this.#term.options;
    const p = style.palette;
    const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
    o.theme = {
      ...o.theme, background: style.background, foreground: style.foreground, cursor: style.foreground, cursorAccent: style.background,
      // The selection is the text's colour, thinly: it shows on a light page as on a dark one.
      ...(/^#[0-9a-f]{6}$/i.test(style.foreground) ? { selectionBackground: `${style.foreground}55` } : {}),
      ...Object.fromEntries(names.flatMap((name, i) => (p[i] ? [[name, p[i]]] : []))),
    };
    o.fontSize = style.fontSize;
    o.scrollback = style.scrollback;
    o.cursorStyle = style.cursor;
    o.cursorBlink = style.blink;
    this.#bell = style.bell;
  }

  /** The text on screen and in the scrollback, up to the cursor, one line per line. */
  #updateMirror(): void {
    const buffer = this.#term.buffer.active;
    const cursorLine = buffer.baseY + buffer.cursorY;
    const lines: string[] = [];
    for (let y = 0; y <= cursorLine; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      // Trailing blanks are not text, except on the cursor's line up to the cursor (a prompt ends in a space).
      const whole = line.translateToString(false);
      const text = whole.slice(0, Math.max(whole.trimEnd().length, y === cursorLine ? buffer.cursorX : 0));
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    this.#mirror.textContent = lines.join("\n");
  }
}

/**
 * The system console: the terminal the Supervisor's prompt is on. It fills what the page has
 * room for (the page's style sheet gives its element the room, `body[data-console]`) and is
 * fitted again whenever that changes, telling the Console module its new size, which tells the
 * programs on it (SIGWINCH). It is never smaller than 80 by 24 (`LEAST`): its element is given
 * that much room at least, and in a smaller browser window the page scrolls.
 */
export class ConsoleView {
  readonly #el: HTMLElement;
  readonly #view: TerminalView;
  #send: ((message: ToKernel) => void) | null = null;
  #fitting: ReturnType<typeof setTimeout> | undefined;

  constructor(el: HTMLElement, mirror: HTMLElement) {
    this.#el = el;
    this.#view = new TerminalView(el, mirror, {
      cols: COLS, rows: ROWS,
      onInput: (bytes) => this.#send?.({ type: "console-input", bytes }),
      onSize: (rows, cols) => this.#send?.({ type: "console-size", rows, cols }),
    });
    // (Also when it comes back into view after the desktop: hidden, it has no size to fit to.)
    new ResizeObserver(() => {
      clearTimeout(this.#fitting);
      this.#fitting = setTimeout(() => this.#fit(), FIT_AFTER_MS);
    }).observe(el);
  }

  /** Shows the console and connects it to a kernel. */
  attach(send: (message: ToKernel) => void): void {
    this.#view.reset();
    this.#el.hidden = false;
    document.body.dataset.console = "";
    this.#fit();
    this.#send = send;
    send({ type: "console-size", rows: this.#view.rows, cols: this.#view.cols });
    this.#view.focus();
  }

  /** Fits the terminal to its room, first making sure the room holds `LEAST` (rounded up: the cell's size is a fraction of a pixel). */
  #fit(): void {
    const cell = this.#view.cell;
    if (cell) {
      this.#el.style.minWidth = `${Math.ceil(LEAST.cols * cell.w) + SCROLL_BAR}px`;
      this.#el.style.minHeight = `${Math.ceil(LEAST.rows * cell.h)}px`;
    }
    this.#view.fit(SCROLL_BAR, LEAST);
  }

  detach(): void {
    this.#send = null;
    this.#el.hidden = true;
    delete document.body.dataset.console;
  }

  write(bytes: Uint8Array): void { this.#view.write(bytes); }
  focus(): void { this.#view.focus(); }
  blur(): void { this.#view.blur(); }
}
