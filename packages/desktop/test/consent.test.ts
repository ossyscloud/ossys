import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { addressOf, folderOf, shown, wordsOf } from "../src/consent.ts";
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
  expect(kinds.length).toBe(21);
  for (const [kind, names] of kinds) {
    const details = names.map((n): [string, string] => [n, n === "address" ? "https://a.example/" : n === "later" ? "script" : n === "kept" ? "days" : "x"]);
    if (!names.length) { expect([kind, ask(kind, []) !== null, ask(kind, [["more", "x"]])]).toEqual([kind, true, null]); continue; }
    expect([kind, ask(kind, details) !== null, ask(kind, details.slice(1)), ask(kind, [...details, ["more", "x"]]), ask(kind, [[names[0]!, "x".repeat(20_001)], ...details.slice(1)])]).toEqual([kind, true, null, null, null]);
  }
  expect(ask("constructor", [])).toBeNull();
  // What may come of a file is one of the page's own sentences, and nothing the asker writes.
  const change = (later: string, kept = "days") => ask("change-file", [["path", "/home/x"], ["change", "+ y"], ["later", later], ["kept", kept]]);
  expect([change("script") !== null, change("It is quite safe."), change("constructor"), change("no", "for ever")]).toEqual([true, null, null, null]);
  // A folder may be let be read, but never the home folder.
  expect(["/home/a.txt", "/home/work/a.txt", "/a.txt", "/work/x/a.txt"].map(folderOf)).toEqual([null, "/home/work", null, "/work/x"]);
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
