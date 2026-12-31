import { describe, expect, it } from "vitest";
import { ctrlBytes, keyBytes, rowAt, typedKeys } from "../src/keyrow.ts";

// What a phone's row of keys sends a terminal (keyrow.ts, ADR 0168).

const typed = (text: string) => { const out = ctrlBytes(new TextEncoder().encode(text)); return out && new TextDecoder().decode(out); };

describe("the row of keys", () => {
  it("sends a terminal's codes, the arrows' in the mode the program asked for and with Ctrl", () => {
    expect(keyBytes("Escape")).toBe("\x1b");
    expect(keyBytes("Tab", true)).toBe("\t");
    expect(keyBytes("|", true)).toBe("|");
    expect((["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"] as const).map((k) => keyBytes(k))).toEqual(["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D"]);
    expect(keyBytes("ArrowUp", false, true)).toBe("\x1bOA");
    expect(keyBytes("ArrowLeft", true, true)).toBe("\x1b[1;5D");
  });
  it("has all its keys where each is 42 pixels wide, and a key for the second set where eight are", () => {
    expect([320, 335, 336, 360, 419, 420, 740].map(rowAt)).toEqual(["few", "few", "swap", "swap", "swap", "all", "all"]);
  });
  it("makes the first letter typed after Ctrl its control code, and leaves what has none", () => {
    expect([typed("c"), typed("C"), typed("d"), typed("["), typed(" "), typed("?")]).toEqual(["\x03", "\x03", "\x04", "\x1b", "\0", "\x7f"]);
    // (A keyboard that composes may give more than the letter: only the first is Ctrl's.)
    expect(typed("cd")).toBe("\x03d");
    expect([typed("1"), typed("\x1b[A"), typed("é"), typed("")]).toEqual([null, null, null, null]);
  });
  it("sends what an on-screen keyboard writes as it is written", () => {
    // (Each what the field held in turn, as Chrome 159 on Android gave it: whole words so far, every key "Unidentified".)
    const sent = (...values: string[]) => values.slice(1).map((v, i) => typedKeys(values[i]!, v));
    expect(sent("", "t", "tx", "txt")).toEqual(["t", "x", "t"]);
    // A Backspace within the word (a shorter word), its end (nothing new), and Backspace after it, down to what stood before.
    expect(sent(" txt", " tx", " tx", " t", " ", "")).toEqual(["\x7f", "", "\x7f", "\x7f", "\x7f"]);
    // A suggestion taken for the word, with the space it brings; one that only finishes it.
    expect(sent("git comit", "git commit ")).toEqual(["\x7f\x7fmit "]);
    expect(sent("mak", "make ")).toEqual(["e "]);
    // One key, one Delete, though the character is two units long; a line's end pasted by the keyboard is Return.
    expect(typedKeys("a\u{1f600}", "a")).toBe("\x7f");
    expect(typedKeys("", "ls\npwd\n")).toBe("ls\rpwd\r");
  });
});
