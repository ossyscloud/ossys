/**
 * Line numbers and syntax colouring for a text window.
 *
 * The text area stays what the user types into: its undo, selection, find, IME and paste are the
 * browser's own, and it is what screen readers read. Behind it, in the same place and with the
 * same font, padding and wrapping, is a layer that draws the text again, a block to a line, its
 * runs coloured (syntax.ts) and each line numbered in the gutter (its block's `::before`, from its
 * `data-n`), so a wrapped line has one number and the gutter follows wrapping with no measuring. While the layer is on,
 * the text area's own text is transparent (its caret and selection stay) and the layer scrolls
 * with it. With neither line numbers nor a language, there is no layer and the window is as it was.
 *
 * Kept quick for long files: an edit replaces the blocks of the lines it changed, and colours from
 * the first of them on until a line ends in the state it ended in before; lines not yet coloured
 * (a text just set, or a long comment opened) are done in slices between frames.
 */
import { colourLine, known, START, type Kind } from "./syntax.ts";

/** How long an edit may spend colouring at once, and a slice between frames, in milliseconds. */
const NOW_MS = 4;
const SLICE_MS = 6;
/** How many lines are renumbered at once, and in a slice between frames. */
const NUMBER_NOW = 300;
const NUMBER_SLICE = 1000;

export class TextLayer {
  readonly #area: HTMLTextAreaElement;
  readonly #content: HTMLElement;
  #layer: HTMLElement | null = null;
  #lines: HTMLElement | null = null;
  #numbers = false;
  #language = "";
  /** The text as the layer shows it, a line at a time, with each line's block. */
  #text: string[] = [];
  #blocks: HTMLElement[] = [];
  /** For each line: the state it was coloured from, and the state at its end ("" for not yet coloured). */
  #starts: string[] = [];
  #ends: string[] = [];
  /** Lines before this one are coloured as they should be. */
  #done = 0;
  #slice = 0;
  #digits = 0;
  #x = 0;
  /** Lines from this one on may still carry an old number. */
  #numbered = Infinity;
  #y = 0;

  constructor(area: HTMLTextAreaElement, content: HTMLElement) {
    this.#area = area;
    this.#content = content;
    area.addEventListener("input", () => this.update());
    area.addEventListener("scroll", () => this.#scrolled());
  }

  setNumbers(on: boolean): void {
    const was = this.#numbers && this.#layer !== null;
    this.#numbers = on;
    this.#arrange();
    if (on && !was) this.#number(0);
  }

  setLanguage(language: string): void {
    const now = known(language) ? language : "";
    if (now === this.#language) return;
    this.#language = now;
    this.#arrange();
    // Every line is coloured afresh, from the top.
    if (this.#layer) { this.#starts.fill(""); this.#ends.fill(""); this.#done = 0; this.#colour(NOW_MS); }
  }

  /** The text area's font, size, wrapping or colours changed. */
  restyle(): void {
    if (!this.#lines) return;
    const style = this.#area.style;
    this.#lines.style.fontFamily = style.fontFamily;
    this.#lines.style.fontSize = style.fontSize;
    this.#content.classList.toggle("wrapped", style.whiteSpace === "pre-wrap");
    this.#content.classList.toggle("inverted", this.#area.classList.contains("inverted"));
    this.#scrolled();
  }

  /** The text changed (typed, set, undone): the lines that differ are shown afresh. */
  update(): void {
    if (!this.#lines) return;
    const next = this.#area.value.split("\n");
    const old = this.#text;
    const most = Math.min(old.length, next.length);
    let first = 0;
    while (first < most && old[first] === next[first]) first++;
    let same = 0;
    while (same < most - first && old[old.length - 1 - same] === next[next.length - 1 - same]) same++;
    const gone = old.length - same - first, added = next.slice(first, next.length - same);
    if (gone === 0 && added.length === 0) return;
    const blocks = added.map((line) => this.#block(line));
    const after = this.#blocks[first + gone] ?? null;
    for (let i = first; i < first + gone; i++) this.#blocks[i]!.remove();
    if (blocks.length) {
      const all = document.createDocumentFragment();
      all.append(...blocks);
      this.#lines.insertBefore(all, after);
    }
    this.#text = next;
    this.#blocks.splice(first, gone, ...blocks);
    this.#starts.splice(first, gone, ...added.map(() => ""));
    this.#ends.splice(first, gone, ...added.map(() => ""));
    this.#done = Math.min(this.#done, first);
    this.#gutter();
    if (gone !== added.length) this.#number(first);
    else if (this.#numbers) for (let i = first; i < first + gone; i++) this.#blocks[i]!.dataset.n = String(i + 1);
    this.#colour(NOW_MS);
  }

  /**
   * Each line's block carries its number, for the gutter. (Not a CSS counter: in Firefox one costs a
   * pass over every line at each key.) A line added or taken away renumbers those after it: the next
   * few hundred at once (those in view, the edit being where the caret is), the rest in slices, as
   * each block renumbered has its number laid out again.
   */
  #number(from: number, most = NUMBER_NOW): void {
    if (!this.#numbers) return;
    const blocks = this.#blocks;
    const to = Math.min(blocks.length, from + most);
    for (let i = from; i < to; i++) {
      const n = String(i + 1);
      if (blocks[i]!.dataset.n !== n) blocks[i]!.dataset.n = n;
    }
    // (Lines before `from` that were still waiting stay waiting.)
    this.#numbered = this.#numbered < from ? this.#numbered : to < blocks.length ? to : Infinity;
    if (this.#numbered < blocks.length) this.#later();
  }

  /** What is left of colouring and numbering, between frames. */
  #later(): void {
    if (this.#slice) return;
    this.#slice = window.setTimeout(() => {
      this.#slice = 0;
      if (this.#numbered < this.#blocks.length) this.#number(this.#numbered, NUMBER_SLICE);
      this.#colour(SLICE_MS);
    }, 0);
  }

  /** Puts the layer up or takes it down, as the settings now ask. */
  #arrange(): void {
    const on = this.#numbers || this.#language !== "";
    this.#content.classList.toggle("numbered", on && this.#numbers);
    if (on === (this.#layer !== null)) return;
    if (!on) {
      this.#layer!.remove();
      this.#layer = this.#lines = null;
      this.#text = []; this.#blocks = []; this.#starts = []; this.#ends = [];
      this.#content.classList.remove("layered", "wrapped", "inverted");
      return;
    }
    this.#layer = document.createElement("div");
    this.#layer.className = "text-layer";
    this.#layer.setAttribute("aria-hidden", "true");
    this.#lines = document.createElement("div");
    this.#lines.className = "lines";
    this.#layer.append(this.#lines);
    this.#area.after(this.#layer);
    this.#content.classList.add("layered");
    this.#text = []; this.#blocks = []; this.#starts = []; this.#ends = []; this.#done = 0; this.#digits = 0; this.#x = this.#y = 0;
    this.restyle();
    this.update();
  }

  /** A line's block, its text plain until it is coloured. (An empty line holds a break, to have its height.) */
  #block(line: string): HTMLElement {
    const block = document.createElement("div");
    block.className = "line";
    if (line) block.textContent = line;
    else block.append(document.createElement("br"));
    return block;
  }

  /** The gutter is as wide as the largest number (three digits at least). */
  #gutter(): void {
    const digits = Math.max(3, String(this.#text.length).length);
    if (digits === this.#digits) return;
    this.#digits = digits;
    this.#content.style.setProperty("--gutter-digits", String(digits));
  }

  /**
   * Colours lines from the first not known to be right, for at most `budget` milliseconds; what is
   * left is done in slices. A line that starts in the state it was coloured from, and was coloured
   * since it last changed, is right already: the edit's effect has ended there.
   */
  #colour(budget: number): void {
    if (!this.#lines) return;
    const until = performance.now() + budget;
    const count = this.#text.length;
    let i = this.#done;
    while (i < count) {
      const start = i === 0 ? START : this.#ends[i - 1]!;
      if (this.#ends[i] && this.#starts[i] === start) {
        // Right already, and so is each line after it that was coloured from where the one before it ends.
        i++;
        while (i < count && this.#ends[i] && this.#starts[i] === this.#ends[i - 1]) i++;
        continue;
      }
      this.#paint(i, start);
      i++;
      if ((i & 15) === 0 && performance.now() > until) break;
    }
    this.#done = i;
    if (i < count) this.#later();
  }

  #paint(i: number, start: string): void {
    const line = this.#text[i]!, block = this.#blocks[i]!;
    if (!this.#language) { this.#starts[i] = start; this.#ends[i] = START; return; }
    const { runs, end } = colourLine(this.#language, line, start);
    this.#starts[i] = start;
    this.#ends[i] = end;
    if (!line) return;
    const parts: Array<Node> = [];
    let at = 0;
    for (const [from, to, kind] of runs) {
      if (from > at) parts.push(document.createTextNode(line.slice(at, from)));
      parts.push(span(line.slice(from, to), kind));
      at = to;
    }
    if (at < line.length) parts.push(document.createTextNode(line.slice(at)));
    block.replaceChildren(...parts);
  }

  /** The layer is moved, not scrolled: a move is never cut short where the layer's own overflow ends. */
  #scrolled(): void {
    if (!this.#lines) return;
    const x = this.#area.scrollLeft, y = this.#area.scrollTop;
    if (x === this.#x && y === this.#y) return;
    this.#lines.style.transform = `translate(${-x}px, ${-y}px)`;
    // The gutter stays where it is while the text scrolls sideways under it.
    if (x !== this.#x) this.#lines.style.setProperty("--scrolled-x", `${x}px`);
    this.#x = x;
    this.#y = y;
  }
}

function span(text: string, kind: Kind): HTMLElement {
  const el = document.createElement("span");
  el.className = `sx-${kind}`;
  el.textContent = text;
  return el;
}
