// The row of keys an on-screen keyboard lacks (Esc, Tab, Ctrl and the arrows), drawn by the page above it for the
// Terminal and Edit, and for a drawn window its keyboard has been asked for in (ADR 0203), where the main pointer is a finger (touch.ts, which loads this; ADR 0168). What the keys are, in
// order, is KEYS and MORE: a key more is a line there. Where they do not all fit, a key at the end has those of MORE
// take the arrows' places and give them back. (Not a row that scrolls sideways: its keys act as they are pressed, and
// repeat while held, which a finger that may be about to scroll could not have.)
import { element } from "./dom.ts";

/** A key of the row, by the name a KeyboardEvent has for it, and what is written on it. */
export type RowKey = "Escape" | "Tab" | "Control" | "ArrowLeft" | "ArrowDown" | "ArrowUp" | "ArrowRight" | "|" | "/" | "-";
const KEYS: readonly [key: RowKey, text: string, label: string][] = [
  ["Escape", "Esc", "Escape"], ["Tab", "Tab", "Tab"], ["Control", "Ctrl", "Control"],
  ["ArrowLeft", "\u2190", "Left"], ["ArrowDown", "\u2193", "Down"], ["ArrowUp", "\u2191", "Up"], ["ArrowRight", "\u2192", "Right"],
];
/** What a phone's keyboard has only on a second page, and a shell wants often: at the end of the row, or in the arrows' places. */
const MORE: typeof KEYS = [["|", "|", "Bar"], ["/", "/", "Slash"], ["-", "-", "Minus"]];
/** The key that changes them over, by what it brings. */
const SWAP = [["| / -", "Bar, slash and minus"], ["\u2190 \u2192", "Arrows"]] as const;
/** Every key is at least this wide, in pixels. */
const KEY_LEAST = 42;

/** How the row has its keys at a width: all beside each other, the second set by a key, or (under 336 pixels) without them. */
export function rowAt(width: number): "all" | "swap" | "few" {
  return width >= KEY_LEAST * (KEYS.length + MORE.length) ? "all" : width >= KEY_LEAST * (KEYS.length + 1) ? "swap" : "few";
}
/** A key held goes on after this long, and then this often, in milliseconds. */
const REPEAT_AFTER_MS = 450, REPEAT_MS = 60;

/** What a terminal sends for a key of the row. `application`: the program asked for the cursor keys' other codes (DECCKM). */
export function keyBytes(key: RowKey, ctrl = false, application = false): string {
  if (key === "Escape") return "\x1b";
  if (key === "Tab") return "\t";
  if (key.length === 1) return key;
  const arrow = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D" }[key as string];
  if (!arrow) return "";
  return ctrl ? `\x1b[1;5${arrow}` : application ? `\x1bO${arrow}` : `\x1b[${arrow}`;
}

/**
 * Typed bytes with Ctrl held for the first: Ctrl-C for a "c", and so on, as a terminal has them (space and @ to _, the
 * small letters as the capitals, ? as Delete). Null when the first has no such code: what the emulator says of itself
 * (a sequence from Escape), a digit, an accented letter.
 */
export function ctrlBytes(bytes: Uint8Array): Uint8Array | null {
  const c = bytes[0] ?? 0;
  const code = c === 0x20 ? 0 : c === 0x3f ? 0x7f : (c >= 0x40 && c <= 0x5f) || (c >= 0x61 && c <= 0x7a) ? c & 0x1f : -1;
  if (code < 0) return null;
  const out = bytes.slice();
  out[0] = code;
  return out;
}

/**
 * What a terminal hears of a change in the field an on-screen keyboard writes in. Such a keyboard says nothing of its keys
 * (each is "Unidentified", 229): it writes the word so far, again and again, a shorter one for a Backspace, another for a
 * suggestion taken. So: a Delete for each character that went from the end, then what came in its place.
 */
export function typedKeys(before: string, after: string): string {
  const was = [...before], now = [...after];
  let same = 0;
  while (same < was.length && same < now.length && was[same] === now[same]) same++;
  return "\x7f".repeat(was.length - same) + now.slice(same).join("").replace(/\r?\n/g, "\r");
}

/** The row itself. `press` does with a key what the window with the keyboard needs (again and again while an arrow is held), and `lift` hears that it came up; `hold` hears of Ctrl held and let go. */
export class KeyRow {
  readonly el: HTMLElement;
  readonly #ctrl: HTMLElement;
  readonly #swap: HTMLElement;
  #row: ReturnType<typeof rowAt> = "few";
  /** The second set is in the arrows' places. */
  #second = false;
  /** Ctrl: up, held for one key, or held until pressed again. */
  #held: "" | "once" | "locked" = "";
  #repeat: ReturnType<typeof setTimeout> | undefined;

  readonly #hear: (held: boolean) => void;

  /** Says that the key that is down has come up. */
  #up: (() => void) | null = null;

  constructor(press: (key: RowKey, ctrl: boolean, again: boolean) => void, hold: (held: boolean) => void, lift: (key: RowKey, ctrl: boolean) => void) {
    this.#hear = hold;
    this.el = element("div", "", { id: "keyrow", role: "toolbar", "aria-label": "Keys" },
      ...[...KEYS, ...MORE].map(([key, text, label]) => element("button", "", { type: "button", "data-key": key, "aria-label": label, tabindex: "-1" }, text)));
    this.#swap = element("button", "", { type: "button", "data-swap": "", tabindex: "-1" });
    this.el.append(this.#swap);
    this.#lay();
    this.#ctrl = this.el.querySelector<HTMLElement>('[data-key="Control"]')!;
    this.el.addEventListener("pointerdown", (event) => {
      // (The focus stays where it is, or the on-screen keyboard would go.)
      event.preventDefault();
      this.#stop();
      if (event.target === this.#swap) { this.#second = !this.#second; return this.#lay(); }
      const key = (event.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key as RowKey | undefined;
      if (!key) return;
      if (key === "Control") return this.#hold(this.#held === "" ? "once" : this.#held === "once" ? "locked" : "");
      const ctrl = this.take();
      press(key, ctrl, false);
      this.#up = () => lift(key, ctrl);
      if (!key.startsWith("Arrow")) return;
      const again = () => { press(key, ctrl, true); this.#repeat = setTimeout(again, REPEAT_MS); };
      this.#repeat = setTimeout(again, REPEAT_AFTER_MS);
    });
    this.el.addEventListener("mousedown", (event) => event.preventDefault());
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) this.el.addEventListener(type, () => this.#stop());
  }

  /** The row is this wide, in the page's pixels. */
  fit(width: number): void { this.#row = rowAt(width); this.#lay(); }
  /** Which keys are shown. */
  #lay(): void {
    const swap = this.#row === "swap", second = swap && this.#second;
    for (const [key] of [...KEYS, ...MORE]) {
      const more = key.length === 1;
      this.el.querySelector<HTMLElement>(`[data-key="${key}"]`)!.hidden = more ? !second && this.#row !== "all" : second && key.startsWith("Arrow");
    }
    // (Three keys have the room of four: those beside them stay where they are.)
    this.el.toggleAttribute("data-second", second);
    this.#swap.hidden = !swap;
    [this.#swap.textContent] = SWAP[second ? 1 : 0];
    this.#swap.setAttribute("aria-label", SWAP[second ? 1 : 0][1]);
  }

  /** Whether Ctrl is held for the next key. */
  get ctrl(): boolean { return this.#held !== ""; }
  /** Whether it was, letting go of one held for one key. */
  take(): boolean {
    const held = this.ctrl;
    if (this.#held === "once") this.#hold("");
    return held;
  }
  /** Lets go of Ctrl, however it was held. */
  release(): void { this.#hold(""); }
  /** Shows the row or puts it away (with Ctrl let go). */
  show(on: boolean): void {
    this.el.hidden = !on;
    if (!on) { this.#hold(""); this.#stop(); }
  }
  #hold(held: "" | "once" | "locked"): void {
    const was = this.ctrl;
    this.#held = held;
    this.#ctrl.dataset.held = held;
    this.#ctrl.setAttribute("aria-pressed", String(held !== ""));
    if (was !== this.ctrl) this.#hear(this.ctrl);
  }
  #stop(): void {
    clearTimeout(this.#repeat);
    this.#repeat = undefined;
    this.#up?.();
    this.#up = null;
  }
}
