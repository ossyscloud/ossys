import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { bare, sizeOf } from "../src/window-picture.ts";
import { addressOf, severalOf, shown, wordsOf } from "../src/consent.ts";
import { putIn } from "../src/pasted.ts";

// The words of the page's question (consent.ts, ADR 0171); its box is tried in a browser (tests/e2e/angus.spec.ts).

const text = (v: string, lines = false) => shown(v, lines).map((p) => p.text).join("");
const ask = (kind: string, details: [string, string][]) => wordsOf({ id: 1, task: "Angus", kind, details, also: false, keyboard: true });

it("shows a detail whole, with what cannot be seen in it as codes", () => {
  expect(text("/home/a b é 日本.txt")).toBe("/home/a b é 日本.txt");
  expect(text("/home/x\u202egnp.sh\n\t\u00a0\u200b\u{e0041}\ud800")).toBe("/home/x[U+202E]gnp.sh[U+000A][U+0009][U+00A0][U+200B][U+E0041][U+D800]");
  expect(text("one\ntwo\r", true)).toBe("one\ntwo[U+000D]");
});

it("has words for every kind of the interface, and asks only with the details each has", () => {
  const wit = readFileSync(new URL("../../abi/wit/consent.wit", import.meta.url), "utf8"), body = wit.slice(wit.indexOf("enum kind {"), wit.indexOf("record detail"));
  const kinds = [...body.matchAll(/((?:\s*\/\/\/.*\n)+)\s+([a-z-]+),/g)].map(([, doc, kind]) => [kind!, [...new Set([...doc!.matchAll(/`(\w+)`/g)].map((m) => m[1]!))]] as const);
  expect(kinds.length).toBe(22);
  for (const [kind, names] of kinds) {
    const details = names.map((n): [string, string] => [n, n === "address" ? "https://a.example/" : n === "later" ? "script" : n === "kept" ? "days" : "x"]);
    if (!names.length) { expect([kind, ask(kind, []) !== null, ask(kind, [["more", "x"]])]).toEqual([kind, true, null]); continue; }
    expect([kind, ask(kind, details) !== null, ask(kind, details.slice(1)), ask(kind, [...details, ["more", "x"]]), ask(kind, [[names[0]!, "x".repeat(20_001)], ...details.slice(1)])]).toEqual([kind, true, null, null, null]);
  }
  expect(ask("constructor", [])).toBeNull();
  // What may come of a file is one of the page's own sentences, and nothing the asker writes.
  const change = (later: string, kept = "days") => ask("change-file", [["path", "/home/x"], ["change", "+ y"], ["later", later], ["kept", kept]]);
  expect([change("script") !== null, change("It is quite safe."), change("constructor"), change("no", "for ever")]).toEqual([true, null, null, null]);
});

it("says what a yes covers until its asker ends, and asks nothing where that is not what was given (ADR 0179)", () => {
  const lasts = (kind: string, covers: string, ...details: [string, string][]) => wordsOf({ id: 1, task: "Angus", kind, details, also: false, covers, keyboard: true })?.lasts;
  const file = (path: string, covers: string) => lasts("read-file", covers, ["path", path], ["size", "1"], ["to", "x"]) !== undefined, folder = (path: string, covers: string) => lasts("list-folder", covers, ["path", path], ["to", "x"]) !== undefined;
  expect(lasts("read-file", "/home/work/", ["path", "/home/work/a.txt"], ["size", "1"], ["to", "x"])).toMatch(/^Until Angus quits, yes also lets it read everything in \/home\/work and the folders in it/);
  expect([file("/home/work/a.txt", "/home/"), file("/home/work/a.txt", "/home/work"), file("/home/a.txt", "/home/"), file("/home/a.txt", "/home/a.txt"), file("/home/work/.git/config", "/home/work/.git/"), file("/home/work/.git/config", "/home/work/.git/config")]).toEqual([false, false, false, true, false, true]);
  expect([folder("/home", "/home/"), folder("/home/work", "/home/"), folder("/", "/"), folder("/home/.x", "/home/.x/")]).toEqual([true, false, false, false]);
  const page = (address: string, covers: string) => lasts("read-page", covers, ["address", address], ["to", "x"]);
  expect(page("https://a.example/x", "https://a.example")).toContain("20 more pages of this site, a.example.");
  expect([page("https://a.example/x", "https://example"), page("https://a.example/x", "http://a.example")]).toEqual([undefined, undefined]);
  const change = (later: string) => lasts("change-file", "/home/x", ["path", "/home/x"], ["change", "+ y"], ["later", later], ["kept", "days"]);
  expect([change("no") !== undefined, change("script")]).toEqual([true, undefined]);
  for (const kind of ["run-command-writing", "run-command-free"]) expect(lasts(kind, "rm x", ["command", "rm x"], ["folder", "/home/work"], ["to", "x"])).toBeUndefined();
  expect(lasts("go-on", "1", ["done", "1"])).toBeUndefined();
  // A picture: as a file is, and only with what is to be drawn, which no other kind has (ADR 0185).
  const picture = (kind: string, covers?: string, pictures?: Uint8Array[]) => wordsOf({ id: 1, task: "Angus", kind, details: [["path", "/home/work/a.jpg"], ["size", "1"], ["to", "x"]], also: false, covers, pictures, keyboard: true });
  const jpeg = [new Uint8Array(4)];
  expect([picture("show-picture", "/home/work/", jpeg)?.lasts?.includes("everything in /home/work"), picture("show-picture", "/home/", jpeg), picture("show-picture", undefined, jpeg) !== null, picture("show-picture"), picture("show-picture", undefined, []), picture("read-file", undefined, jpeg)]).toEqual([true, null, true, null, null, null]);
});

it("asks at once only about plain changes, each whole, each thing once (ADR 0189)", () => {
  const file = (path: string, more: Record<string, string> = {}, kind = "change-file") => ({ kind, details: Object.entries({ path, change: "+ y", later: "no", kept: "days", ...more }) as [string, string][] });
  const setting = { kind: "change-setting", details: [["setting", "Zoom"], ["from", "100%"], ["to", "125%"]] as [string, string][] };
  const several = (...items: { kind: string; details: [string, string][] }[]) => severalOf({ id: 1, task: "Angus", kind: "", details: [], also: false, keyboard: true, items })?.map((i) => i.head) ?? null;
  expect(several(file("/home/a.txt"), file("/home/b.txt", {}, "make-file"), setting)).toEqual(["Change a file", "Make a file", "Change a setting"]);
  const other = (kind: string, ...details: [string, string][]) => several(file("/home/a.txt"), { kind, details });
  expect([several(file("/home/a.txt")), several(file("/home/a.txt"), file("/home/a.txt", {}, "make-file")), several(setting, setting), several(file("/home/a.txt"), file("/home/b.sh", { later: "script" })),
    several(...Array.from({ length: 13 }, (_, i) => file(`/home/${i}`))), several(file("/home/a.txt", { change: "x".repeat(11_000) }), file("/home/b.txt", { change: "x".repeat(11_000) })),
    other("run-command", ["command", "ls"], ["folder", "none"], ["to", "x"]), other("open-address", ["address", "https://a.example/"]), other("read-file", ["path", "/home/b.txt"], ["size", "1"], ["to", "x"]),
    other("close-window", ["title", "x"], ["program", "y"]), other("constructor")]).toEqual(Array(11).fill(null));
});

it("sends a picture of a window small enough, with nothing in it but what draws it (ADR 0190)", () => {
  expect([sizeOf(300, 200), sizeOf(3136, 100), sizeOf(8192, 2048)[0], sizeOf(9000, 1)]).toEqual([[300, 200], [1568, 50], 1568, [1568, 1]]);
  const [w, h] = sizeOf(4000, 4000);
  expect(w === h && w * h <= 1_150_000 && w > 1050).toBe(true);
  const part = (kind: number, ...b: number[]) => [0xff, kind, 0, b.length + 2, ...b], jpeg = (...parts: number[][]) => Uint8Array.from([0xff, 0xd8, ...parts.flat()]), scan = [...part(0xda, 1, 2), 9, 0xff, 0, 9, 0xff, 0xd9];
  expect(bare(jpeg(part(0xe0, 1), part(0xe2, 7, 7), part(0xdb, 2), part(0xfe, 8), part(0xe1, 3), part(0xc0, 4), scan))).toEqual(jpeg(part(0xe0, 1), part(0xdb, 2), part(0xc0, 4), scan));
  expect([jpeg(part(0xc2, 1), scan), jpeg(part(0xc0, 4)), Uint8Array.of(0x89, 0x50, 0x4e, 0x47), jpeg([0xff, 0xdb, 0xff, 0xff, 1]), jpeg([0xff, 0xdb, 0, 0, 1])].map(bare)).toEqual(Array(5).fill(null));
  // Whoever asks cannot have this question asked by its name without a picture, nor a picture asked about as anything else.
  const details = [["title", "x"], ["program", "y"], ["size", "1"], ["to", "z"]] as [string, string][], q = { id: 1, task: "Angus", details, also: false, keyboard: true };
  expect([wordsOf({ ...q, kind: "show-window-picture" }), wordsOf({ ...q, kind: "show-window-picture", pictures: [Uint8Array.of(1)], covers: "x" }), wordsOf({ ...q, kind: "show-window", details: [["title", "x"], ["program", "y"], ["text", "t"], ["to", "z"]], pictures: [Uint8Array.of(1)] })]).toEqual([null, null, null]);
});

it("opens web addresses alone, shown as the browser reads them", () => {
  expect(["https://a.example", "javascript:alert(1)", "file:///home/x", "https://u:p@a.example/", "x"].map(addressOf)).toEqual(["https://a.example/", null, null, null, null]);
  // One that Angus fetches itself must be the one shown.
  expect(["https://a.example/?q=1", "https://a.example", "https://a.example/a b", "https://A.example/"].map((address) => ask("read-page", [["address", address], ["to", "x"]]) !== null)).toEqual([true, false, false, false]);
  expect(ask("open-address", [["address", "HTTPS://b\u00fccher.example/a b"]])?.details.address).toBe("https://xn--bcher-kva.example/a%20b");
});

it("tells what was put in a field from what was typed there", () => {
  const e = (inputType: string, data: string | null, isTrusted = true) => putIn({ inputType, data, isTrusted });
  expect([e("insertText", "/"), e("insertCompositionText", "letter"), e("deleteContentBackward", null), e("insertReplacementText", "letter")]).toEqual([false, false, false, false]);
  expect([e("insertFromPaste", null), e("insertFromDrop", "x"), e("insertText", "~/diary.txt"), e("insertText", "a", false), e("", null)]).toEqual([true, true, true, true, true]);
});
