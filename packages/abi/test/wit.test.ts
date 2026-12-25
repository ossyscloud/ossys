import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generate, generateBoth } from "../tools/gen.ts";
import { parseWit } from "../tools/wit.ts";

describe("WIT parser", () => {
  it("parses interfaces, types, resources and functions", () => {
    const [types, api] = parseWit(`
      package demo:pkg@1.2.3;
      interface types {
        enum colour { red, green }
        flags perms { read, write }
        record point { x: s32, y: s32 }
        /// A thing.
        resource thing {
          /// Does it.
          poke: func(n: u32) -> result<_, colour>;
        }
      }
      interface api {
        use types.{thing, point as pt};
        use other:pkg/stuff@0.1.0.{widget};
        type bytes = list<u8>;
        make: func(at: pt, data: bytes, opt: option<string>) -> result<thing, string>;
        lend: func(t: borrow<thing>, pair: tuple<u8, bool>);
      }
    `);
    expect(types!.id).toBe("demo:pkg/types@1.2.3");
    expect(types!.types.map((t) => `${t.k} ${t.name}`)).toEqual(["enum colour", "flags perms", "record point", "resource thing"]);
    const thing = types!.types[3]!;
    expect(thing.k === "resource" && thing.methods[0]).toMatchObject({
      name: "poke", docs: "Does it.", result: { k: "result", ok: null, err: { k: "ref", name: "colour" } },
    });
    expect(api!.uses).toEqual([
      { from: "demo:pkg/types@1.2.3", names: [{ name: "thing", as: "thing" }, { name: "point", as: "pt" }] },
      { from: "other:pkg/stuff@0.1.0", names: [{ name: "widget", as: "widget" }] },
    ]);
    expect(api!.funcs.map((f) => f.name)).toEqual(["make", "lend"]);
    expect(api!.funcs[1]!.params[0]!.type).toEqual({ k: "borrow", t: { k: "ref", name: "thing" } });
    expect(api!.funcs[1]!.result).toBeNull();
  });

  it("accepts %-escaped names", () => {
    const [i] = parseWit("package a:b@0.1.0; interface i { f: func(%flags: u8); }");
    expect(i!.funcs[0]!.params[0]!.name).toBe("flags");
  });

  it("rejects what it does not support, with a line number", () => {
    expect(() => parseWit("package a:b@0.1.0;\ninterface i {\n  variant v { a, b }\n}", "x.wit")).toThrow(/x\.wit:3: 'variant' is not supported/);
    expect(() => parseWit("package a:b@0.1.0;\nworld w {}")).toThrow(/only interfaces/);
    expect(() => parseWit("interface i {}")).toThrow(/expected 'package'/);
  });
});

describe("bindings generator", () => {
  const dir = new URL("../wit/", import.meta.url);
  const sources = readdirSync(dir).filter((f) => f.endsWith(".wit")).sort()
    .map((f) => ({ file: `wit/${f}`, text: readFileSync(new URL(f, dir), "utf8") }));

  it("generates ASCII only: one other character makes the whole source two-byte for every process that loads it", () => {
    expect(generate(sources)).not.toMatch(/[^\t\n -~]/);
  });

  it("matches the checked-in generated/abi.ts and abi-runtime.ts", () => {
    expect(generate(sources)).toBe(readFileSync(new URL("../generated/abi.ts", import.meta.url), "utf8"));
    expect(generateBoth(sources).runtime).toBe(readFileSync(new URL("../generated/abi-runtime.ts", import.meta.url), "utf8"));
  });

  it("reports unknown types and interfaces", () => {
    expect(() => generate([{ file: "a.wit", text: "package a:b@0.1.0; interface i { f: func(x: nope); }" }])).toThrow(/unknown type 'nope'/);
    expect(() => generate([{ file: "a.wit", text: "package a:b@0.1.0; interface i { use c:d/e@0.1.0.{t}; f: func(x: t); }" }])).toThrow(/unknown interface/);
  });
});
