// What an on-screen keyboard and the row of keys write for a program with raw input (WebDog, SDL, X; touch.ts, ADR 0203),
// made into a real keyboard's presses. The keys are a US keyboard's: X's server has that keymap, and WebDog and SDL's
// programs shift by it. A program that asks for text apart from keys is given both, as it is by a real keyboard, and
// takes the one it goes by.
import { typedKeys } from "./keyrow.ts";

/** What of a drawn window's input they are given to (live-canvas.ts). */
export interface Typist {
  /** A key goes down (again, while it is held: `repeat`) or comes up, by the DOM's code and name, with Shift (1) and Ctrl (2) held. */
  press(code: string, key: string, down: boolean, mods?: number, repeat?: boolean): void;
  /** Text apart from keys, for a program that asks for it; and whether this one goes by it (WebDog asks, but reads keys alone). */
  write(text: string): void;
  readonly takesText: boolean;
}

/** The keys that are not letters or digits: each its code, what it writes, and what it writes with Shift. */
const SIGNS = [
  ["Backquote", "`~"], ["Minus", "-_"], ["Equal", "=+"], ["BracketLeft", "[{"], ["BracketRight", "]}"], ["Backslash", "\\|"],
  ["Semicolon", ";:"], ["Quote", "'\""], ["Comma", ",<"], ["Period", ".>"], ["Slash", "/?"],
  ...[..."1!2@3#4$5%6^7&8*9(0)"].flatMap((c, i, all) => (i % 2 ? [] : [[`Digit${c}`, c + all[i + 1]!]])),
] as [code: string, writes: string][];
const NAMED: Record<string, string> = { "\x7f": "Backspace", "\r": "Enter", "\t": "Tab" };

/** The key that writes a character, and whether with Shift; null if a US keyboard has none. */
export function strokeOf(char: string): { code: string; key: string; shift: boolean } | null {
  if (NAMED[char]) return { code: NAMED[char], key: NAMED[char], shift: false };
  if (char === " ") return { code: "Space", key: " ", shift: false };
  if (/^[a-z]$/i.test(char)) return { code: `Key${char.toUpperCase()}`, key: char, shift: char < "a" };
  const sign = SIGNS.find(([, writes]) => writes.includes(char));
  return sign && char.length === 1 ? { code: sign[0], key: char, shift: sign[1][1] === char } : null;
}

/** A keyboard's curled quotes and long dashes, which it puts for the plain ones. */
const plain = (char: string) => ({ "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-", "\u00a0": " " })[char] ?? char;

/** Types characters (typedKeys' own: Delete for Backspace, Return), each a press and a release; with `ctrl`, as chords. One no key writes goes as text, or not at all. */
export function type(to: Typist, text: string, ctrl = false): void {
  for (const char of text) {
    const stroke = strokeOf(char) ?? strokeOf(plain(char));
    if (!stroke) { if (!ctrl && to.takesText) to.write(char); continue; }
    // (A chord is of the letter, whatever the keyboard made of it at the start of a line.)
    const shift = stroke.shift && !(ctrl && stroke.code.startsWith("Key")), key = ctrl ? stroke.key.toLowerCase() : stroke.key;
    const mods = (shift ? 1 : 0) | (ctrl ? 2 : 0);
    if (ctrl) to.press("ControlLeft", "Control", true, 2);
    if (shift) to.press("ShiftLeft", "Shift", true, mods);
    to.press(stroke.code, key, true, mods);
    if (!ctrl && stroke.key.length === 1) to.write(stroke.key);
    to.press(stroke.code, key, false, mods);
    if (shift) to.press("ShiftLeft", "Shift", false, ctrl ? 2 : 0);
    if (ctrl) to.press("ControlLeft", "Control", false);
  }
}

/** Types what changed in the field the keyboard writes in. (What cannot reach the program is left out of both, so that no Backspace for it takes away another.) */
export function typeChange(to: Typist, before: string, after: string, ctrl = false): void {
  const reaches = (text: string) => (to.takesText ? text : [...text].filter((c) => c === "\n" || strokeOf(plain(c))).join(""));
  type(to, typedKeys(reaches(before), reaches(after)), ctrl);
}
