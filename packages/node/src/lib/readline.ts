// node:readline and node:readline/promises: lines read from a stream ('line', question, prompt, async iteration),
// the cursor helpers, and keypress events. With a terminal (`terminal`, by default when the output is one) the line is
// edited here, as Node edits it: the input in raw mode, keys read as keypress events, the line drawn again as it
// changes (wrapped to the terminal's width), history stepped through with the arrows (those starting with what was
// typed), words, the kill ring, undo, Ctrl-L, and completion by `completer` on Tab. Otherwise lines are read as they come.
import { EventEmitter, on } from "./events.ts";
import { StringDecoder } from "./string_decoder.ts";

interface In extends EventEmitter { pause?(): unknown; resume?(): unknown; isTTY?: boolean; setRawMode?(f: boolean): unknown; isRaw?: boolean }
interface Out { write(s: string, cb?: () => void): unknown; isTTY?: boolean; columns?: number; on?(e: string, f: () => void): unknown; removeListener?(e: string, f: () => void): unknown }
export type Completion = [string[], string];
export type Completer = ((line: string) => Completion | Promise<Completion>) | ((line: string, cb: (err: Error | null, result?: Completion) => void) => void);
interface Options { input: In; output?: Out; prompt?: string; terminal?: boolean; crlfDelay?: number; historySize?: number; history?: string[]; removeHistoryDuplicates?: boolean; completer?: Completer; signal?: AbortSignal; tabSize?: number }
export interface Key { sequence?: string; name?: string | undefined; ctrl?: boolean; meta?: boolean; shift?: boolean }

// eslint-disable-next-line no-control-regex -- escape sequences
const VT = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** How many columns a character takes on a terminal: 0 for controls and combining marks, 2 for wide East Asian ones. */
function charWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}
/** The common start of every string given. */
function commonPrefix(list: string[]): string {
  if (list.length === 0) return "";
  let p = list[0]!;
  for (const s of list) { let i = 0; while (i < p.length && i < s.length && p[i] === s[i]) i++; p = p.slice(0, i); }
  return p;
}

export class Interface extends EventEmitter {
  readonly input: In;
  readonly output: Out | undefined;
  terminal: boolean;
  line = "";
  cursor = 0;
  history: string[];
  historySize: number;
  historyIndex = -1;
  removeHistoryDuplicates: boolean;
  crlfDelay: number;
  tabSize: number;
  completer: ((line: string, cb: (err: Error | null, result?: Completion) => void) => void) | undefined;
  closed = false;
  prevRows = 0;
  #prompt: string;
  #decoder = new StringDecoder("utf8");
  #partial = "";
  #sawCR = false;
  #questions: { answer(a: string): void; prompt: string }[] = [];
  #paused = false;
  #search: string | null = null;
  #sawReturnAt = 0;
  #lastKey: Key | undefined;
  #killRing: string[] = [];
  #yanked: { at: number; len: number; ring: number } | null = null;
  #undo: { line: string; cursor: number }[] = [];
  #redo: { line: string; cursor: number }[] = [];
  readonly #ondata = (chunk: unknown) => this.#take(typeof chunk === "string" ? chunk : this.#decoder.write(chunk as Uint8Array));
  readonly #onkey = (s: string | undefined, key: Key | undefined) => { this._ttyWrite(s, key ?? {}); };
  readonly #onresize = () => { if (!this.closed) this._refreshLine(); };
  readonly #onend = () => {
    const rest = this.#partial + this.#decoder.end();
    this.#partial = "";
    if (rest.length > 0) this.#line(rest);
    this.close();
  };

  constructor(input: In | Options, output?: Out, completer?: Completer, terminal?: boolean) {
    super();
    const o: Options = input && typeof (input as Options).input === "object" && !(input instanceof EventEmitter) ? input as Options : { input: input as In, ...(output ? { output } : {}), ...(completer ? { completer } : {}), ...(terminal !== undefined ? { terminal } : {}) };
    this.input = o.input;
    this.output = o.output;
    this.terminal = o.terminal ?? !!o.output?.isTTY;
    this.#prompt = o.prompt ?? "> ";
    this.historySize = o.historySize ?? 30;
    this.history = o.history ? [...o.history] : [];
    this.removeHistoryDuplicates = !!o.removeHistoryDuplicates;
    this.crlfDelay = Math.max(100, o.crlfDelay ?? 100);
    this.tabSize = o.tabSize ?? 8;
    const c = o.completer;
    if (typeof c === "function") {
      // (As Node: a completer of one parameter returns its answer, or a promise of it; one of two is called back.)
      this.completer = c.length === 2 ? c as NonNullable<Interface["completer"]> : (line, cb) => {
        try {
          const r = (c as (l: string) => Completion | Promise<Completion>)(line);
          if (r && typeof (r as Promise<Completion>).then === "function") (r as Promise<Completion>).then((v) => cb(null, v), (e: Error) => cb(e));
          else cb(null, r as Completion);
        } catch (e) { cb(e as Error); }
      };
    }
    if (this.terminal) {
      emitKeypressEvents(this.input);
      this.input.on("keypress", this.#onkey);
      if (this.input.isTTY) this.input.setRawMode?.(true);
      this.output?.on?.("resize", this.#onresize);
    } else this.input.on("data", this.#ondata);
    this.input.on("end", this.#onend);
    this.input.resume?.();
    o.signal?.addEventListener("abort", () => this.close(), { once: true });
  }
  get columns(): number { const c = this.output?.columns; return c && c > 0 ? c : Infinity; }

  // Lines as they come (no terminal).
  #take(text: string): void {
    for (const ch of text) {
      if (ch === "\n") {
        if (this.#sawCR) { this.#sawCR = false; continue; }
        this.#line(this.#partial);
        this.#partial = "";
      } else if (ch === "\r") {
        this.#sawCR = true;
        this.#line(this.#partial);
        this.#partial = "";
      } else {
        this.#sawCR = false;
        this.#partial += ch;
      }
      if (this.closed) return;
    }
    this.line = this.#partial;
    this.cursor = this.line.length;
  }
  #line(text: string): void {
    this.line = "";
    this.cursor = 0;
    const q = this.#questions.shift();
    if (q) { if (this.terminal) this.#prompt = q.prompt; q.answer(text); } else this.emit("line", text);
  }

  // The line editor (a terminal).
  #write(s: string): void { if (s) this.output?.write(s); }
  /** Where `str` (the prompt and line, or a part) leaves the cursor: rows down and the column, wrapped at the terminal's width. */
  #displayPos(str: string): { rows: number; cols: number } {
    let offset = 0, rows = 0;
    const col = this.columns;
    for (const ch of str.replace(VT, "")) {
      if (ch === "\n") { rows += Math.ceil(offset / col) || 1; offset = 0; continue; }
      if (ch === "\t") { offset += this.tabSize - (offset % this.tabSize); continue; }
      const w = charWidth(ch.codePointAt(0)!);
      if (w === 2 && (offset + 1) % col === 0) offset++;
      offset += w;
    }
    const cols = col === Infinity ? offset : offset % col;
    rows += col === Infinity ? 0 : (offset - cols) / col;
    return { cols, rows };
  }
  getCursorPos(): { rows: number; cols: number } { return this.#displayPos(this.#prompt + this.line.slice(0, this.cursor)); }
  /** Draws the prompt and line again where they began, the cursor where it is in the line. */
  _refreshLine(): void {
    const all = this.#prompt + this.line;
    const end = this.#displayPos(all);
    const at = this.getCursorPos();
    let s = this.prevRows > 0 ? `\u001b[${this.prevRows}A` : "";
    s += "\r\u001b[0J" + all;
    if (end.cols === 0 && end.rows > 0) s += " "; // (a line that just fills the width: the terminal makes the next row now)
    s += `\r${at.cols > 0 ? `\u001b[${at.cols}C` : ""}`;
    const up = end.rows - at.rows;
    if (up > 0) s += `\u001b[${up}A`;
    this.prevRows = at.rows;
    this.#write(s);
  }
  #moveTo(cursor: number): void {
    const before = this.getCursorPos();
    this.cursor = Math.max(0, Math.min(this.line.length, cursor));
    const after = this.getCursorPos();
    if (before.rows !== after.rows) { this._refreshLine(); return; }
    const d = after.cols - before.cols;
    this.#write(d < 0 ? `\u001b[${-d}D` : d > 0 ? `\u001b[${d}C` : "");
  }
  #beforeEdit(): void {
    const top = this.#undo[this.#undo.length - 1];
    if (top && top.line === this.line) return;
    this.#undo.push({ line: this.line, cursor: this.cursor });
    if (this.#undo.length > 2048) this.#undo.shift();
    this.#redo = [];
  }
  #set(line: string, cursor: number): void { this.line = line; this.cursor = cursor; this._refreshLine(); }
  #insert(text: string): void {
    this.#beforeEdit();
    if (this.cursor < this.line.length) { this.#set(this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor), this.cursor + text.length); return; }
    const before = this.getCursorPos();
    this.line += text;
    this.cursor += text.length;
    const after = this.getCursorPos();
    // eslint-disable-next-line no-control-regex -- a tab or escape typed
    if (before.rows < after.rows || /[\t\u001b]/.test(text) || after.cols === 0) this._refreshLine();
    else this.#write(text);
  }
  #kill(text: string): void { if (text) { this.#killRing.unshift(text); if (this.#killRing.length > 32) this.#killRing.pop(); } }
  /** One code point back or on from `i`. */
  #step(i: number, dir: -1 | 1): number {
    if (dir < 0) { if (i <= 0) return 0; const c = this.line.charCodeAt(i - 1); return i - (c >= 0xdc00 && c <= 0xdfff && i >= 2 ? 2 : 1); }
    if (i >= this.line.length) return i;
    const c = this.line.charCodeAt(i);
    return i + (c >= 0xd800 && c <= 0xdbff && i + 1 < this.line.length ? 2 : 1);
  }
  #wordLeft(): number { const m = /(?:[^\w\s]+|\w+|)\s*$/.exec(this.line.slice(0, this.cursor)); return this.cursor - (m ? m[0].length : 0); }
  #wordRight(): number { const m = /^(?:\s+|[^\w\s]+|\w+)\s*/.exec(this.line.slice(this.cursor)); return this.cursor + (m ? m[0].length : 0); }
  #deleteTo(to: number, keep = false): void {
    if (to === this.cursor) return;
    this.#beforeEdit();
    const a = Math.min(to, this.cursor), b = Math.max(to, this.cursor);
    if (keep) this.#kill(this.line.slice(a, b));
    this.#set(this.line.slice(0, a) + this.line.slice(b), a);
  }
  #historyPrev(): void {
    if (this.historyIndex >= this.history.length || !this.history.length) return;
    this.#beforeEdit();
    const search = this.#search ?? "";
    let i = this.historyIndex + 1;
    while (i < this.history.length && (!this.history[i]!.startsWith(search) || this.history[i] === this.line)) i++;
    const line = i === this.history.length ? search : this.history[i]!;
    this.historyIndex = i;
    this.#set(line, line.length);
  }
  #historyNext(): void {
    if (this.historyIndex < 0) return;
    this.#beforeEdit();
    const search = this.#search ?? "";
    let i = this.historyIndex - 1;
    while (i >= 0 && (!this.history[i]!.startsWith(search) || this.history[i] === this.line)) i--;
    const line = i === -1 ? search : this.history[i]!;
    this.historyIndex = i;
    this.#set(line, line.length);
  }
  #addHistory(): string {
    const line = this.line;
    if (!line || this.historySize === 0 || !line.trim()) return line;
    if (this.history[0] !== line) {
      if (this.removeHistoryDuplicates) { const j = this.history.indexOf(line); if (j >= 0) this.history.splice(j, 1); }
      this.history.unshift(line);
      if (this.history.length > this.historySize) this.history.pop();
    }
    this.historyIndex = -1;
    this.emit("history", this.history);
    return line;
  }
  /** Ends the line on the screen (the cursor after it, a new row) and starts an empty one. */
  clearLine(): void {
    this.#moveTo(this.line.length);
    this.#write("\r\n");
    this.line = "";
    this.cursor = 0;
    this.prevRows = 0;
  }
  #enter(): void {
    const line = this.#addHistory();
    this.#undo = []; this.#redo = [];
    this.clearLine();
    this.#line(line);
  }
  #complete(wasTab: boolean): void {
    const before = this.line.slice(0, this.cursor);
    this.completer!(before, (err, value) => {
      if (this.closed) return;
      if (err) { this.#write(`\r\nTab completion error: ${err.message}\r\n`); this.prevRows = 0; this._refreshLine(); return; }
      const [list, on] = value ?? [[], ""];
      if (!list || list.length === 0) return;
      const prefix = commonPrefix(list.filter((e) => e !== ""));
      if (prefix.startsWith(on) && prefix.length > on.length) { this.#insert(prefix.slice(on.length)); return; }
      if (!on.startsWith(prefix)) {
        this.#beforeEdit();
        this.#set(this.line.slice(0, this.cursor - on.length) + prefix + this.line.slice(this.cursor), this.cursor - on.length + prefix.length);
        return;
      }
      if (!wasTab) return;
      // A second Tab: the choices, in columns.
      const widths = list.map((e) => this.#displayPos(e).cols + this.#displayPos(e).rows * (this.columns === Infinity ? 0 : this.columns));
      const width = Math.max(...widths) + 2;
      const maxColumns = this.columns === Infinity ? 1 : Math.max(1, Math.floor(this.columns / width));
      let out = "\r\n", n = 0, pad = 0;
      list.forEach((e, i) => {
        if (e === "" || n === maxColumns) { out += "\r\n"; n = 0; pad = 0; } else out += " ".repeat(pad);
        if (e !== "") { out += e; pad = width - widths[i]!; n++; } else out += "\r\n";
      });
      if (n !== 0) out += "\r\n\r\n";
      this.#write(out);
      this.prevRows = 0;
      this._refreshLine();
    });
  }
  /** One key typed (Node's name for it, which programs override). */
  _ttyWrite(s: string | undefined, key: Key): void {
    const last = this.#lastKey;
    this.#lastKey = key;
    const name = key.name;
    if (!(key.ctrl && name === "y") && !(key.meta && name === "y")) this.#yanked = null;
    if ((name === "up" || name === "down") && !key.ctrl && !key.meta && !key.shift) {
      if (this.#search === null) this.#search = this.line.slice(0, this.cursor);
    } else if (this.#search !== null) {
      this.#search = null;
      if (this.historyIndex === this.history.length) this.historyIndex = -1;
    }
    if (key.sequence === "\u001f") { this.#undoOne(); return; } // Ctrl-_
    if (key.sequence === "\u001e") { this.#redoOne(); return; } // Ctrl-^
    if (key.ctrl && key.shift) {
      if (name === "backspace") this.#deleteTo(0, true);
      else if (name === "delete") this.#deleteTo(this.line.length, true);
      return;
    }
    if (key.ctrl) {
      switch (name) {
        case "c": if (this.listenerCount("SIGINT") > 0) this.emit("SIGINT"); else this.close(); return;
        case "h": this.#deleteTo(this.#step(this.cursor, -1)); return;
        case "d":
          if (this.cursor === 0 && this.line.length === 0) this.close();
          else if (this.cursor < this.line.length) this.#deleteTo(this.#step(this.cursor, 1));
          return;
        case "u": this.#deleteTo(0, true); return;
        case "k": this.#deleteTo(this.line.length, true); return;
        case "a": this.#moveTo(0); return;
        case "e": this.#moveTo(this.line.length); return;
        case "b": this.#moveTo(this.#step(this.cursor, -1)); return;
        case "f": this.#moveTo(this.#step(this.cursor, 1)); return;
        case "l": this.#write("\u001b[1;1H\u001b[0J"); this.prevRows = 0; this._refreshLine(); return;
        case "n": this.#historyNext(); return;
        case "p": this.#historyPrev(); return;
        case "y": this.#yank(); return;
        case "z":
          if (this.listenerCount("SIGTSTP") > 0) { this.emit("SIGTSTP"); return; }
          {
            const p = (globalThis as unknown as { process?: { pid: number; kill(pid: number, sig: string): unknown; once(e: string, f: () => void): unknown } }).process;
            if (!p) return;
            p.once("SIGCONT", () => { if (this.closed) return; if (this.input.isTTY) this.input.setRawMode?.(true); this.emit("SIGCONT"); this._refreshLine(); });
            if (this.input.isTTY) this.input.setRawMode?.(false);
            p.kill(p.pid, "SIGTSTP");
          }
          return;
        case "w": case "backspace": this.#deleteTo(this.#wordLeft(), true); return;
        case "delete": this.#deleteTo(this.#wordRight(), true); return;
        case "left": this.#moveTo(this.#wordLeft()); return;
        case "right": this.#moveTo(this.#wordRight()); return;
        default: return;
      }
    }
    if (key.meta) {
      switch (name) {
        case "b": case "left": this.#moveTo(this.#wordLeft()); return;
        case "f": case "right": this.#moveTo(this.#wordRight()); return;
        case "d": case "delete": this.#deleteTo(this.#wordRight(), true); return;
        case "backspace": this.#deleteTo(this.#wordLeft(), true); return;
        case "y": this.#yankPop(); return;
        default: return;
      }
    }
    switch (name) {
      case "return": this.#sawReturnAt = Date.now(); this.#enter(); return;
      case "enter":
        if (this.#sawReturnAt === 0 || Date.now() - this.#sawReturnAt > this.crlfDelay) this.#enter();
        this.#sawReturnAt = 0;
        return;
      case "backspace": this.#deleteTo(this.#step(this.cursor, -1)); return;
      case "delete": this.#deleteTo(this.#step(this.cursor, 1)); return;
      case "left": this.#moveTo(this.#step(this.cursor, -1)); return;
      case "right": this.#moveTo(this.#step(this.cursor, 1)); return;
      case "home": this.#moveTo(0); return;
      case "end": this.#moveTo(this.line.length); return;
      case "up": this.#historyPrev(); return;
      case "down": this.#historyNext(); return;
      case "escape": case "insert": case "pageup": case "pagedown": return;
      case "tab":
        if (this.completer) { this.#complete(last?.name === "tab"); return; }
        break;
      default: break;
    }
    // (A control character alone, or a function key, types nothing.)
    if (typeof s === "string" && s && !(s.length === 1 && s < " " && s !== "\t") && !(name && /^f\d+$/.test(name))) {
      // (Text pasted as one piece may hold line ends: each ends a line, as typed.)
      const parts = s.split(/\r\n|\n|\r/);
      parts.forEach((part, i) => {
        if (i > 0) this.#enter();
        if (part) this.#insert(part);
      });
    }
  }
  #yank(): void {
    const text = this.#killRing[0];
    if (!text) return;
    this.#beforeEdit();
    const at = this.cursor;
    this.#set(this.line.slice(0, at) + text + this.line.slice(at), at + text.length);
    this.#yanked = { at, len: text.length, ring: 0 };
  }
  #yankPop(): void {
    const y = this.#yanked;
    if (!y || this.#killRing.length < 2) return;
    const ring = (y.ring + 1) % this.#killRing.length;
    const text = this.#killRing[ring]!;
    this.#set(this.line.slice(0, y.at) + text + this.line.slice(y.at + y.len), y.at + text.length);
    this.#yanked = { at: y.at, len: text.length, ring };
  }
  #undoOne(): void {
    const top = this.#undo.pop();
    if (!top) return;
    this.#redo.push({ line: this.line, cursor: this.cursor });
    this.#set(top.line, top.cursor);
  }
  #redoOne(): void {
    const top = this.#redo.pop();
    if (!top) return;
    this.#undo.push({ line: this.line, cursor: this.cursor });
    this.#set(top.line, top.cursor);
  }

  getPrompt(): string { return this.#prompt; }
  setPrompt(p: string): void { this.#prompt = p; }
  prompt(preserveCursor?: boolean): void {
    if (this.closed) throw Object.assign(new Error("readline was closed"), { code: "ERR_USE_AFTER_CLOSE" });
    if (this.#paused) this.resume();
    if (this.terminal) {
      if (!preserveCursor) this.cursor = 0;
      this._refreshLine();
    } else this.#write(this.#prompt);
  }
  question(query: string, opts?: { signal?: AbortSignal } | ((a: string) => void), cb?: (a: string) => void): void {
    if (typeof opts === "function") { cb = opts; opts = {}; }
    if (this.closed) throw Object.assign(new Error("readline was closed"), { code: "ERR_USE_AFTER_CLOSE" });
    if (opts?.signal?.aborted) return;
    if (this.#paused) this.resume();
    this.#questions.push({ answer: cb ?? (() => {}), prompt: this.#prompt });
    if (this.terminal) { this.#prompt = query; this._refreshLine(); } else this.#write(query);
  }
  write(data: string | Uint8Array, key?: Key): void {
    if (this.closed) throw Object.assign(new Error("readline was closed"), { code: "ERR_USE_AFTER_CLOSE" });
    if (this.#paused) this.resume();
    if (this.terminal) this._ttyWrite(typeof data === "string" ? data : new TextDecoder().decode(data), key ?? {});
    else this.#ondata(data);
  }
  pause(): this { if (!this.#paused) { this.#paused = true; this.input.pause?.(); this.emit("pause"); } return this; }
  resume(): this { if (this.#paused) { this.#paused = false; this.input.resume?.(); this.emit("resume"); } return this; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.removeListener("data", this.#ondata);
    this.input.removeListener("keypress", this.#onkey);
    this.input.removeListener("end", this.#onend);
    this.output?.removeListener?.("resize", this.#onresize);
    if (this.terminal && this.input.isRaw) this.input.setRawMode?.(false);
    this.pause();
    this.emit("close");
  }
  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    const it = on(this, "line", { close: ["close"] });
    return {
      async next() { const r = await it.next(); return r.done ? { value: undefined, done: true } : { value: (r.value as string[])[0]!, done: false }; },
      async return() { await it.return?.(); return { value: undefined, done: true }; },
      [Symbol.asyncIterator]() { return this; },
    } as AsyncIterableIterator<string>;
  }
  [Symbol.dispose](): void { this.close(); }
}

/** readline/promises' Interface: question returns a promise. */
export class PromisesInterface extends Interface {
  question(query: string, opts: { signal?: AbortSignal } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) { reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" })); return; }
      super.question(query, opts, resolve);
    });
  }
}

type Cb = () => void;
export const cursor = {
  clearLine(stream: Out, dir: number, cb?: Cb): boolean { stream.write(dir < 0 ? "\u001b[1K" : dir > 0 ? "\u001b[0K" : "\u001b[2K", cb); return true; },
  clearScreenDown(stream: Out, cb?: Cb): boolean { stream.write("\u001b[0J", cb); return true; },
  cursorTo(stream: Out, x: number, y?: number | Cb, cb?: Cb): boolean {
    if (typeof y === "function") { cb = y; y = undefined; }
    stream.write(typeof y === "number" ? `\u001b[${y + 1};${x + 1}H` : `\u001b[${x + 1}G`, cb);
    return true;
  },
  moveCursor(stream: Out, dx: number, dy: number, cb?: Cb): boolean {
    let s = "";
    if (dx < 0) s += `\u001b[${-dx}D`; else if (dx > 0) s += `\u001b[${dx}C`;
    if (dy < 0) s += `\u001b[${-dy}A`; else if (dy > 0) s += `\u001b[${dy}B`;
    stream.write(s, cb);
    return true;
  },
};

const KEYS: Record<string, string> = {
  "[A": "up", "[B": "down", "[C": "right", "[D": "left", "[H": "home", "[F": "end", "OA": "up", "OB": "down", "OC": "right", "OD": "left",
  "OH": "home", "OF": "end", "[1~": "home", "[2~": "insert", "[3~": "delete", "[4~": "end", "[5~": "pageup", "[6~": "pagedown",
  "OP": "f1", "OQ": "f2", "OR": "f3", "OS": "f4", "[15~": "f5", "[17~": "f6", "[18~": "f7", "[19~": "f8", "[20~": "f9", "[21~": "f10", "[23~": "f11", "[24~": "f12", "[Z": "tab",
};
const kKeypress = Symbol("keypressDecoder");
/** Makes `stream` emit 'keypress' (the character and a key: name, ctrl, meta, shift, sequence) for what it reads. */
export function emitKeypressEvents(stream: In): void {
  if ((stream as unknown as Record<symbol, unknown>)[kKeypress]) return;
  const decoder = new StringDecoder("utf8");
  (stream as unknown as Record<symbol, unknown>)[kKeypress] = decoder;
  const onData = (chunk: unknown) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk as Uint8Array);
    for (let i = 0; i < text.length;) {
      let seq = text[i]!;
      let meta = false;
      if (seq === "\u001b" && i + 1 < text.length) {
        // eslint-disable-next-line no-control-regex -- an escape sequence
        const m = /^\u001b(\[[0-9;]*[~A-Za-z]|O[A-Z])/.exec(text.slice(i));
        if (m) seq = m[0];
        else { meta = true; seq = text.slice(i, i + 2); }
      }
      i += seq.length;
      stream.emit("keypress", seq.length === 1 || meta ? seq.slice(-1) : undefined, keyOf(seq, meta));
    }
  };
  stream.on("newListener", function onNew(ev: string) {
    if (ev === "keypress") { stream.on("data", onData); stream.removeListener("newListener", onNew); }
  });
  if (stream.listenerCount("keypress") > 0) stream.on("data", onData);
}
function keyOf(seq: string, meta: boolean): { sequence: string; name: string | undefined; ctrl: boolean; meta: boolean; shift: boolean; code?: string } {
  const key = { sequence: seq, name: undefined as string | undefined, ctrl: false, meta, shift: false };
  const ch = meta ? seq.slice(1) : seq;
  if (seq.startsWith("\u001b") && !meta) {
    const body = seq.slice(1);
    const mods = /^\[(\d+);(\d+)([A-Z~])$/.exec(body);
    const plain = mods ? `[${mods[1] === "1" ? "" : mods[1]}${mods[3]}` : body;
    key.name = KEYS[plain] ?? KEYS[body];
    if (mods) { const m = Number(mods[2]) - 1; key.shift = !!(m & 1); key.meta = !!(m & 2); key.ctrl = !!(m & 4); }
    if (body === "[Z") key.shift = true;
    return { ...key, code: body };
  }
  if (ch === "\r") key.name = "return";
  else if (ch === "\n") key.name = "enter";
  else if (ch === "\t") key.name = "tab";
  else if (ch === "\b" || ch === "\x7f") key.name = "backspace";
  else if (ch === "\u001b") key.name = "escape";
  else if (ch === " ") key.name = "space";
  else if (ch.length === 1 && ch <= "\x1a") { key.name = String.fromCharCode(ch.charCodeAt(0) + 96); key.ctrl = true; }
  else if (/^[a-z0-9]$/.test(ch)) key.name = ch;
  else if (/^[A-Z]$/.test(ch)) { key.name = ch.toLowerCase(); key.shift = true; }
  return key;
}

export function makeReadline(): Record<string, unknown> {
  const createInterface = (input: In | Options, output?: Out, completer?: Completer, terminal?: boolean) => new Interface(input, output, completer, terminal);
  return {
    Interface, createInterface, emitKeypressEvents, ...cursor,
    promises: makeReadlinePromises(),
  };
}
export function makeReadlinePromises(): Record<string, unknown> {
  class Readline {
    #stream: Out;
    #todo: string[] = [];
    constructor(stream: Out) { this.#stream = stream; }
    clearLine(dir: number) { this.#todo.push(dir < 0 ? "\u001b[1K" : dir > 0 ? "\u001b[0K" : "\u001b[2K"); return this; }
    clearScreenDown() { this.#todo.push("\u001b[0J"); return this; }
    cursorTo(x: number, y?: number) { this.#todo.push(typeof y === "number" ? `\u001b[${y + 1};${x + 1}H` : `\u001b[${x + 1}G`); return this; }
    moveCursor(dx: number, dy: number) { cursor.moveCursor({ write: (s: string) => this.#todo.push(s) }, dx, dy); return this; }
    commit() { const s = this.#todo.join(""); this.#todo = []; return new Promise<void>((r) => { this.#stream.write(s, r); }); }
    rollback() { this.#todo = []; return this; }
  }
  return { Interface: PromisesInterface, Readline, createInterface: (input: In | Options, output?: Out, completer?: Completer, terminal?: boolean) => new PromisesInterface(input, output, completer, terminal) };
}
