import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gunzipSync } from "node:zlib";
import { BUNDLE_UP_TO, buildImage, collect, PACK_FROM } from "../src/build.ts";
import { imageTime } from "../src/version.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("image builder", () => {
  it("writes a manifest and content-addressed blobs, deterministically", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const inputs = [
      { path: "etc/motd", data: enc("hi\n"), mode: 0o644 },
      { path: "bin/a", data: enc("same"), mode: 0o755 },
      { path: "bin/b", data: enc("same"), mode: 0o755 },
    ];
    const manifest = buildImage(inputs, out);
    expect(Object.keys(manifest.files)).toEqual(["bin/a", "bin/b", "etc/motd"]);
    expect(manifest.files["etc/motd"]).toEqual({ hash: createHash("sha256").update("hi\n").digest("hex"), size: 3, mode: 0o644 });
    // Identical contents share one blob.
    expect(manifest.files["bin/a"]!.hash).toBe(manifest.files["bin/b"]!.hash);
    expect(readdirSync(join(out, "blobs")).filter((f) => f !== "FORMAT")).toHaveLength(2);
    expect(readFileSync(join(out, "blobs", manifest.files["etc/motd"]!.hash), "utf8")).toBe("hi\n");

    const first = readFileSync(join(out, "manifest.json"), "utf8");
    buildImage([...inputs].reverse(), out);
    expect(readFileSync(join(out, "manifest.json"), "utf8")).toBe(first);
  });

  it("keeps a large blob gzipped when that makes it smaller, and keeps the blobs of the last build", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const big = enc("compiler ".repeat(PACK_FROM / 4));
    let x = 2463534242;
    const noise = new Uint8Array(PACK_FROM).map(() => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 255; });
    const manifest = buildImage([{ path: "big", data: big, mode: 0o755 }, { path: "noise", data: noise, mode: 0o644 }], out);
    const hash = createHash("sha256").update(big).digest("hex");
    expect(manifest.files["big"]).toMatchObject({ hash, size: big.length });
    expect(manifest.files["big"]!.packed).toBeLessThan(big.length / 10);
    expect(gunzipSync(readFileSync(join(out, "blobs", `${hash}.gzip`)))).toEqual(Buffer.from(big));
    // What gzip does not shrink is kept as it is.
    expect(manifest.files["noise"]!.packed).toBeUndefined();
    expect(readdirSync(join(out, "blobs")).sort()).toEqual([`${hash}.gzip`, "FORMAT", manifest.files["noise"]!.hash].sort());
    // One that fails leaves the last image whole: its manifest, and every blob it names.
    const before = readFileSync(join(out, "manifest.json"), "utf8");
    expect(() => buildImage([{ path: "big", data: enc("other"), mode: 0o755 }, { path: "a", link: "nowhere" }], out)).toThrow(/does not lead/);
    expect([readFileSync(join(out, "manifest.json"), "utf8"), existsSync(join(out, "blobs", `${hash}.gzip`)), existsSync(join(out, "blobs", manifest.files["noise"]!.hash))]).toEqual([before, true, true]);
    // A later build without "noise" removes its blob and leaves the other.
    const again = buildImage([{ path: "big", data: big, mode: 0o755 }], out);
    expect(again.files["big"]).toEqual(manifest.files["big"]);
    expect(readdirSync(join(out, "blobs")).sort()).toEqual([`${hash}.gzip`, "FORMAT"].sort());
  });

  it("bundles a named directory's small files into one blob, each content once, in path order", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const large = new Uint8Array(BUNDLE_UP_TO + 1).fill(7);
    const manifest = buildImage([
      { path: "inc/b.h", data: enc("bbb"), mode: 0o644 },
      { path: "inc/sub/a.h", data: enc("aa"), mode: 0o644 },
      { path: "inc/a.h", data: enc("aa"), mode: 0o644 },
      { path: "inc/large", data: large, mode: 0o644 },
      { path: "other/c.h", data: enc("c"), mode: 0o644 },
    ], out, ["inc", "missing"]);
    expect(Object.keys(manifest.bundles)).toEqual(["inc"]);
    expect(manifest.files["inc/a.h"]!.bundle).toBe("inc");
    expect(manifest.files["inc/sub/a.h"]!.bundle).toBe("inc");
    expect(manifest.files["inc/large"]!.bundle).toBeUndefined();
    expect(manifest.files["other/c.h"]!.bundle).toBeUndefined();
    // inc/a.h, inc/b.h, inc/sub/a.h: "aa" once, then "bbb".
    const bundle = manifest.bundles["inc"]!;
    expect(bundle).toEqual({ hash: createHash("sha256").update("aabbb").digest("hex"), size: 5 });
    expect(readFileSync(join(out, "blobs", bundle.hash), "utf8")).toBe("aabbb");
    // Each file still has a blob of its own, for a reader that knows no bundles.
    expect(readFileSync(join(out, "blobs", manifest.files["inc/b.h"]!.hash), "utf8")).toBe("bbb");
  });

  it("lists a large directory in a piece of its own, named by its hash in the list above it, but not where boot reads (format 5)", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string, text = path) => ({ path, data: enc(text), mode: 0o644 });
    const many = (dir: string, n: number) => Array.from({ length: n }, (_, i) => f(`${dir}/f${i}`));
    const manifest = buildImage([
      f("etc/motd"), ...many("bin", 5), ...many("usr/share/data", 4), ...many("usr/share/data/deep", 6), f("usr/share/x"),
      ...many("apps/!App", 3), ...many("apps/!App/data", 4), ...many("inc/sub", 5), { path: "usr/share/data/up", link: "../x" },
    ], out, ["inc"], ["bin"], { from: 4, upTo: 8 });
    // usr/share/data (12 entries) is more than 8: deep is a piece of its own first, then the rest of data.
    // bin is kept, !App is an application, inc/sub is inside a bundle's directory: only inc may be a piece.
    expect(Object.keys(manifest.pieces)).toEqual(["apps/!App/data", "inc", "usr/share/data", "usr/share/data/deep"]);
    const top = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(top.format).toBe(5);
    expect(top.whole).toEqual({ entries: 30, bytes: manifest.whole.bytes });
    expect(Object.keys(top.pieces)).toEqual(["apps/!App/data", "inc", "usr/share/data"]);
    expect(Object.keys(top.files)).toEqual(["apps/!App/f0", "apps/!App/f1", "apps/!App/f2", ...many("bin", 5).map((i) => i.path), "etc/motd", "usr/share/x"]);
    expect(top.bundles).toEqual({});
    const piece = (dir: string) => {
      const blob = readFileSync(join(out, "blobs", manifest.pieces[dir]!.hash));
      expect(createHash("sha256").update(blob).digest("hex")).toBe(manifest.pieces[dir]!.hash);
      return JSON.parse(blob.toString("utf8"));
    };
    const data = piece("usr/share/data");
    expect(data).toMatchObject({ format: 5, piece: "usr/share/data", links: { "usr/share/data/up": "../x" }, pieces: { "usr/share/data/deep": manifest.pieces["usr/share/data/deep"] } });
    expect(Object.keys(data.files)).toHaveLength(4);
    expect(Object.keys(piece("usr/share/data/deep").files)).toHaveLength(6);
    expect(piece("inc").bundles).toEqual({ inc: manifest.bundles["inc"] });
  });

  it("lets a directory holding applications below one of `viewed` be a piece, never an application's own", () => {
    const f = (path: string) => ({ path, data: enc(path), mode: 0o644 });
    const many = (dir: string, n: number) => Array.from({ length: n }, (_, i) => f(`${dir}/f${i}`));
    const inputs = [...many("sys/!Boot", 2), ...many("sys/Cat/!A", 3), ...many("sys/Cat/!B", 3), ...many("sys/Cat/!B/Res", 5), ...many("other/Cat/!C", 9)];
    const rules = { from: 4, upTo: 8 };
    expect(Object.keys(buildImage(inputs, mkdtempSync(join(tmpdir(), "img-")), [], [], rules).pieces)).toEqual(["sys/Cat/!B/Res"]);
    expect(Object.keys(buildImage(inputs, mkdtempSync(join(tmpdir(), "img-")), [], [], { ...rules, viewed: ["sys"] }).pieces)).toEqual(["sys/Cat", "sys/Cat/!B/Res"]);
  });

  it("makes a group's directory a piece of its own, and maps the blobs only it names to the group", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string, text = path) => ({ path, data: enc(text), mode: 0o644 });
    const inputs = [f("etc/motd"), f("pub/same", "shared"), f("groups/research/notes"), f("groups/research/same", "shared"),
      ...Array.from({ length: 5 }, (_, i) => f(`groups/research/big/f${i}`)), f("groups/research/inc/h")];
    const built = buildImage(inputs, out, ["groups/research/inc"], ["etc"], { from: 4, upTo: 8 }, { "groups/research": { group: "research" } });
    // Small as it is, the group's directory is a piece; big inside it is one by the usual rule.
    expect(Object.keys(built.pieces)).toEqual(["groups/research", "groups/research/big"]);
    const top = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(top.pieces["groups/research"]).toMatchObject({ group: "research", mode: 0o750 });
    expect(Object.keys(top.files)).toEqual(["etc/motd", "pub/same"]);
    // Its piece, the piece in it, its bundle and its own files' blobs are the group's; the content the rest shares is not.
    const h = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(built.groupMap.blobs).toEqual(Object.fromEntries([
      built.pieces["groups/research"]!.hash, built.pieces["groups/research/big"]!.hash, built.bundles["groups/research/inc"]!.hash,
      h("groups/research/notes"), h("groups/research/inc/h"), ...Array.from({ length: 5 }, (_, i) => h(`groups/research/big/f${i}`)),
    ].sort().map((hash) => [hash, ["research"]])));
    expect(built.groupMap.blobs[h("shared")]).toBeUndefined();
    // Where it cannot be: in a bundle's directory, where boot reads, in an application, nowhere, or with a bad name.
    expect(() => buildImage(inputs, out, ["groups"], [], {}, { "groups/research": { group: "research" } })).toThrow(/bundle/);
    expect(() => buildImage(inputs, out, [], ["groups"], {}, { "groups/research": { group: "research" } })).toThrow(/boot reads/);
    expect(() => buildImage([...inputs, f("apps/!A/g/x")], out, [], [], {}, { "apps/!A/g": { group: "research" } })).toThrow(/boot reads/);
    // An application's directory itself may be one: a piece of its own beside the applications that stay in the list.
    const app = buildImage([...inputs, f("apps/U/!A/!Run"), f("apps/U/!B/!Boot"), f("apps/U/!B/!Sprites/!b.svg")], out, [], [], {}, { "apps/U/!B": { group: "research" } });
    expect([Object.keys(app.pieces), app.groupMap.blobs[h("apps/U/!B/!Sprites/!b.svg")]]).toEqual([["apps/U/!B"], ["research"]]);
    expect(() => buildImage(inputs, out, [], [], {}, { "groups/art": { group: "art" } })).toThrow(/not a directory/);
    expect(() => buildImage(inputs, out, [], [], {}, { "groups/research": { group: "Research" } })).toThrow(/name/);
    // /usr/systems/<name> is the group <name>'s, and nothing deeper or otherwise named.
    const sys = [...inputs, f("usr/systems/riscos/Modules/Index"), f("usr/systems/dos/x/y")];
    expect(buildImage(sys, out, [], [], {}, { "usr/systems/riscos": { group: "riscos" } }).pieces["usr/systems/riscos"]).toMatchObject({ group: "riscos" });
    expect(() => buildImage(sys, out, [], [], {}, { "usr/systems/riscos": { group: "research" } })).toThrow(/usr\/systems/);
    expect(() => buildImage(sys, out, [], [], {}, { "usr/systems/dos/x": { group: "dos" } })).toThrow(/usr\/systems/);
    // A directory holding only a group's directory is not made a piece for it (a non-member would find it empty), nor
    // is a small one around it taken whole, which would leave the group's directory inside a piece of another's.
    const three = ["a", "b", "c"].map((n) => f(`usr/systems/riscos/${n}`));
    expect(Object.keys(buildImage([f("etc/motd"), ...three], out, [], [], { from: 2, upTo: 8 }, { "usr/systems/riscos": { group: "riscos" } }).pieces)).toEqual(["usr", "usr/systems/riscos"]);
  });

  it("writes a program's start list as a blob the manifest names by the program's hash, and the build's time", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string, text: string | Uint8Array = path) => ({ path, data: typeof text === "string" ? enc(text) : text, mode: 0o644 });
    const h = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
    const inputs = [f("bin/prog"), f("bin/same", "bin/prog"), f("etc/a"), f("inc/x.h"), f("big", new Uint8Array(BUNDLE_UP_TO + 1)),
      ...Array.from({ length: 5 }, (_, i) => f(`usr/data/f${i}`)), f("usr/x"), f("g/secret"), f("g/prog"), f("apps/!A/prog"), ...Array.from({ length: 4 }, (_, i) => f(`apps/!A/d/f${i}`))];
    const lists = {
      "bin/prog": ["bin/prog", "etc/a", "inc/x.h", "usr/data/", "usr/data/f1", "big", "gone", "g/secret", "etc/a"],
      "g/prog": ["etc/a"], "apps/!A/prog": ["apps/!A/d/", "etc/a"],
    };
    const built = buildImage(inputs, out, ["inc"], ["bin", "etc"], { from: 4, upTo: 6 }, { g: { group: "g" } }, { built: 1_798_000_000, along: lists });
    const top = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(top.built).toBe(1_798_000_000);
    // One list for each program outside a group (bin/same is bin/prog: one entry), by the first 16 digits of its hash.
    expect(Object.keys(top.along)).toEqual([h("bin/prog").slice(0, 16), h("apps/!A/prog").slice(0, 16)].sort());
    const list = (program: string) => JSON.parse(readFileSync(join(out, "blobs", top.along[h(program).slice(0, 16)]), "utf8"));
    // In order, each blob once: a file's, a bundled file's bundle, a piece; not the program, a large blob, a missing path or a group's.
    expect(list("bin/prog")).toEqual({ format: 1, blobs: [[h("etc/a"), 5], [built.bundles["inc"]!.hash, 7], [built.pieces["usr/data"]!.hash, built.pieces["usr/data"]!.size], [h("usr/data/f1"), 11]] });
    // A piece the program is inside is read before it, and is left out.
    expect(Object.keys(built.pieces)).toContain("apps/!A/d");
    expect(list("apps/!A/prog").blobs).toEqual([[built.pieces["apps/!A/d"]!.hash, built.pieces["apps/!A/d"]!.size], [h("etc/a"), 5]]);
    // Without lists or a time, the manifest is as before.
    buildImage(inputs, out, ["inc"], ["bin", "etc"], { from: 4, upTo: 6 }, { g: { group: "g" } });
    expect(Object.keys(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")))).not.toContain("along");
  });

  it("never packs a start list, however long (along names it by its hash alone); the image's time is the same build to build", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const many = Array.from({ length: 1000 }, (_, i) => ({ path: `usr/f${i}`, data: enc(`file ${i}`), mode: 0o644 }));
    const top = buildImage([{ path: "bin/prog", data: enc("prog"), mode: 0o755 }, ...many], out, [], [], {}, {}, { along: { "bin/prog": many.map((m) => m.path) } });
    const name = top.along![createHash("sha256").update("prog").digest("hex").slice(0, 16)]!;
    const list = readFileSync(join(out, "blobs", name));
    expect(list.length).toBeGreaterThan(PACK_FROM);
    expect(JSON.parse(list.toString()).blobs).toHaveLength(1000);
    expect(readdirSync(join(out, "blobs"))).not.toContain(`${name}.gzip`);
    // (SOURCE_DATE_EPOCH when set; else, here in a repository, the last commit's time, not the clock's.)
    expect(imageTime({ SOURCE_DATE_EPOCH: "1798000000" }).built).toBe(1_798_000_000);
    expect(imageTime({})).toEqual(imageTime({}));
    expect(imageTime({}).from).toBe("the last commit");
  });

  it("rejects bad and duplicate paths", () => {
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string) => ({ path, data: enc("x"), mode: 0o644 });
    for (const bad of ["/abs", "a//b", "a/../b", "trailing/", ""]) expect(() => buildImage([f(bad)], out)).toThrow(/bad path/);
    expect(() => buildImage([f("a"), f("a")], out)).toThrow(/included twice/);
  });

  it("carries symbolic links, and refuses one that leads out of the image or to nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "src-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "usr/bin"), { recursive: true });
    writeFileSync(join(dir, "bin/env"), "e", { mode: 0o755 });
    symlinkSync("../../bin/env", join(dir, "usr/bin/env"));
    const inputs = collect(dir);
    expect(inputs).toContainEqual({ path: "usr/bin/env", link: "../../bin/env" });
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const file = (path: string) => ({ path, data: enc("x"), mode: 0o644 });
    const manifest = buildImage([...inputs, { path: "lib", link: "usr" }, { path: "via", link: "/lib/bin/env" }, { path: "top", link: "/" }], out);
    expect(manifest.format).toBe(5);
    expect(manifest.links).toEqual({ lib: "usr", top: "/", "usr/bin/env": "../../bin/env", via: "/lib/bin/env" });
    expect(Object.keys(manifest.files)).toEqual(["bin/env"]);
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).links["usr/bin/env"]).toBe("../../bin/env");
    for (const target of ["/home/x", "../../../etc", "nothing", "a", "/bin/env/x"]) {
      expect(() => buildImage([file("bin/env"), { path: "a", link: target }], out), target).toThrow(/does not lead/);
    }
    expect(() => buildImage([{ path: "a", link: "b" }, { path: "b", link: "a" }], out)).toThrow(/does not lead/);
  });

  it("collects a directory tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "src-"));
    mkdirSync(join(dir, "etc"));
    writeFileSync(join(dir, "etc/motd"), "m");
    writeFileSync(join(dir, "top"), "t", { mode: 0o755 });
    expect(collect(dir, "sys").map((i) => `${i.path}:${"mode" in i ? i.mode.toString(8) : "link"}`)).toEqual(["sys/etc/motd:644", "sys/top:755"]);
  });
});

describe("the help pages (packages/apps/Docs)", () => {
  it("link only to pages beside them, and to ids those pages have; hold no script and no style", () => {
    const dir = new URL("../../apps/Docs/", import.meta.url).pathname;
    const pages = new Map(readdirSync(dir).filter((f) => f.endsWith(".html")).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    expect(pages.size).toBeGreaterThan(1);
    const ids = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const [name, html] of pages) {
      expect(html, name).not.toMatch(/<script|<style|\sstyle\s*=|\son[a-z]+\s*=/i);
      for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) {
        const [page = "", id] = href!.split("#");
        const target = page ? pages.get(page) : html;
        expect(target, `${name}: ${href}`).toBeDefined();
        if (id !== undefined) expect(ids(target!).has(id), `${name}: ${href}`).toBe(true);
      }
    }
  });
});
