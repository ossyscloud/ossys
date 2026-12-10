import { describe, expect, it } from "vitest";
import { CodecError, decodeAll, encodeAll, interfaces, parseId, satisfies, type HandleSink, type HandleSource, type TypeDesc } from "../src/index.ts";

const noHandlesOut: HandleSink = { own: () => { throw new Error("no handles"); }, borrow: () => { throw new Error("no handles"); } };
const noHandlesIn: HandleSource = { own: () => { throw new Error("no handles"); }, borrow: () => { throw new Error("no handles"); } };
const round = (t: TypeDesc, v: unknown) => decodeAll([t], encodeAll([t], [v], noHandlesOut), noHandlesIn)[0];

describe("codec", () => {
  it("round-trips every kind of value", () => {
    const record: TypeDesc = { k: "record", fields: [["name", "string"], ["size", "u64"], ["tags", { k: "list", t: "string" }]] };
    const cases: [TypeDesc, unknown][] = [
      ["bool", true], ["u8", 255], ["s8", -128], ["u16", 65535], ["s16", -32768], ["u32", 0xffffffff], ["s32", -0x80000000],
      ["u64", 2n ** 64n - 1n], ["s64", -(2n ** 63n)], ["f64", Math.PI], ["char", "é"], ["string", "héllo, wörld ✓"], ["string", ""],
      [{ k: "list", t: "u8" }, new Uint8Array([1, 2, 3])], [{ k: "list", t: "u8" }, new Uint8Array(0)],
      [{ k: "list", t: "s32" }, [-1, 0, 1]],
      [{ k: "option", t: "string" }, undefined], [{ k: "option", t: "string" }, "x"],
      [{ k: "result", ok: "u32", err: "string" }, { ok: true, value: 7 }],
      [{ k: "result", ok: null, err: { k: "enum", cases: ["a", "b"] } }, { ok: false, error: "b" }],
      [{ k: "result", ok: null, err: null }, { ok: true, value: undefined }],
      [{ k: "tuple", ts: ["string", "u8"] }, ["k", 1]],
      [record, { name: "f", size: 10n, tags: ["a", "b"] }],
      [{ k: "flags", n: 3 }, 0b101],
    ];
    for (const [t, v] of cases) expect(round(t, v)).toEqual(v);
  });

  it("grows its buffer for large values", () => {
    const big = new Uint8Array(100_000).map((_, i) => i & 0xff);
    expect(round({ k: "tuple", ts: ["u32", { k: "list", t: "u8" }, "string"] }, [7, big, "x".repeat(5000)])).toEqual([7, big, "x".repeat(5000)]);
  });

  it("accepts safe integers for 64-bit fields", () => {
    expect(round("u64", 42)).toBe(42n);
  });

  it("rejects values of the wrong type or range", () => {
    for (const [t, v] of [["u8", 256], ["u8", -1], ["s32", 1.5], ["string", 5], ["u64", "1"], [{ k: "enum", cases: ["a"] }, "z"], [{ k: "flags", n: 2 }, 4]] as [TypeDesc, unknown][]) {
      expect(() => encodeAll([t], [v], noHandlesOut)).toThrow(CodecError);
    }
    expect(() => encodeAll(["u8"], [], noHandlesOut)).toThrow(/expected 1 arguments/);
  });

  it("rejects truncated, over-long and malformed messages", () => {
    expect(() => decodeAll(["u32"], new Uint8Array([1, 2]), noHandlesIn)).toThrow(/truncated/);
    expect(() => decodeAll(["u8"], new Uint8Array([1, 2]), noHandlesIn)).toThrow(/trailing/);
    expect(() => decodeAll(["string"], new Uint8Array([2, 0, 0, 0, 0xff, 0xfe]), noHandlesIn)).toThrow(/UTF-8/);
    expect(() => decodeAll([{ k: "enum", cases: ["a"] }], new Uint8Array([3]), noHandlesIn)).toThrow(/out of range/);
    expect(() => decodeAll([{ k: "list", t: "u8" }], new Uint8Array([255, 255, 255, 255]), noHandlesIn)).toThrow(/truncated/);
  });

  it("reads option fields a record grew at its end as none when an older caller's message stops before them", () => {
    const older: TypeDesc = { k: "record", fields: [["a", "u8"]] };
    const newer: TypeDesc = { k: "record", fields: [["a", "u8"], ["x", { k: "option", t: "s32" }], ["y", { k: "option", t: "s32" }]] };
    expect(decodeAll(["string", newer], encodeAll(["string", older], ["t", { a: 1 }], noHandlesOut), noHandlesIn)).toEqual(["t", { a: 1, x: undefined, y: undefined }]);
    expect(() => decodeAll([newer, "u8"], encodeAll([older], [{ a: 1 }], noHandlesOut), noHandlesIn)).toThrow(/truncated/);
  });

  it("passes handles through the sink and source", () => {
    const t: TypeDesc = { k: "tuple", ts: [{ k: "own", res: "r" }, { k: "borrow", res: "r" }] };
    const bytes = encodeAll([t], [["a", "b"]], { own: (_r, v) => (v === "a" ? 5 : 0), borrow: (_r, v) => (v === "b" ? 6 : 0) });
    expect(decodeAll([t], bytes, { own: (res, n) => `own ${res} ${n}`, borrow: (res, n) => `borrow ${res} ${n}` })).toEqual([["own r 5", "borrow r 6"]]);
  });
});

describe("interface ids", () => {
  it("parses names with full, partial and no version", () => {
    expect(parseId("ossys:fs/filesystem@0.2.0")).toEqual({ base: "ossys:fs/filesystem", version: [0, 2, 0], parts: 3 });
    expect(parseId("ossys:fs/filesystem@1")).toEqual({ base: "ossys:fs/filesystem", version: [1, 0, 0], parts: 1 });
    expect(parseId("ossys:fs/filesystem")).toEqual({ base: "ossys:fs/filesystem", version: null, parts: 0 });
    expect(parseId("not an id")).toBeNull();
  });

  it("matches versions by semver", () => {
    const have = "a:b/c@1.4.2";
    expect(["a:b/c", "a:b/c@1", "a:b/c@1.4", "a:b/c@1.4.2", "a:b/c@1.3.9"].every((w) => satisfies(have, w))).toBe(true);
    expect(["a:b/c@2", "a:b/c@1.5", "a:b/c@1.4.3", "a:b/d@1", "a:b/c@0"].some((w) => satisfies(have, w))).toBe(false);
    // Under 1.0 too a newer minor satisfies an older request (additions only), never the other way, nor across majors.
    expect(["a:b/c@0", "a:b/c@0.1", "a:b/c@0.1.7", "a:b/c@0.2", "a:b/c@0.2.1"].every((w) => satisfies("a:b/c@0.2.1", w))).toBe(true);
    expect(["a:b/c@0.2.2", "a:b/c@0.3", "a:b/c@1", "a:b/c@1.0.0"].some((w) => satisfies("a:b/c@0.2.1", w))).toBe(false);
    expect(satisfies("a:b/c@1.0.0", "a:b/c@0.9")).toBe(false);
  });

  it("gives the kernel core methods their fixed ids", () => {
    expect(interfaces["ossys:kernel/core@0.7.0"]!.funcs.map((f) => f.name)).toEqual(["lookup", "bind", "close", "exit", "first", "all"]);
  });
});
