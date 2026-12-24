import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { AHEAD_AT_ONCE, AHEAD_BYTES, FAR_AT_ONCE, FsOpenFlags, SESSION_CHANNEL, SignedOutError, TRUSTED_KEPT } from "@ossys/abi";
import { HttpFs, type BlobCache } from "../src/httpfs.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** A fake image server plus a cache, with counters. */
function world(files: Record<string, string>) {
  const manifest = { format: 1, files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, { hash: hash(c), size: enc(c).length, mode: 0o644 }])) };
  const blobs = new Map(Object.values(files).map((c) => [hash(c), c]));
  const state = { online: true, fetched: [] as string[], corrupt: false, logs: [] as string[], signedOut: false };
  const fetcher = (async (url: URL | string) => {
    const path = new URL(url).pathname;
    if (!state.online) throw new TypeError("network down");
    state.fetched.push(path);
    if (path === "/img/manifest.json") return new Response(JSON.stringify(manifest));
    if (state.signedOut) return new Response("", { status: 401 });
    const body = blobs.get(path.replace("/img/blobs/", ""));
    return body === undefined ? new Response("", { status: 404 }) : new Response(state.corrupt ? `${body}!` : body);
  }) as typeof fetch;
  const store = new Map<string, Uint8Array>();
  const cache: BlobCache = { get: async (n) => store.get(n) ?? null, put: async (n, d) => { store.set(n, d); } };
  const make = () => new HttpFs({ base: "http://img.test/img/", cache, fetch: fetcher, log: (m) => state.logs.push(m) });
  return { state, store, make };
}

describe("HttpFs", () => {
  it("fetches a blob only when a file is first read, then serves it from memory", async () => {
    const w = world({ "bin/hello": "HELLO", "etc/motd": "welcome" });
    const fs = w.make();
    await fs.load();
    expect(w.state.fetched).toEqual(["/img/manifest.json"]);
    const file = (fs.root.entries.get("etc") as { entries: Map<string, { file: { hash: string; size: number; mode: number } }> }).entries.get("motd")!.file;
    expect(new TextDecoder().decode(await fs.blob(file))).toBe("welcome");
    await fs.blob(file);
    expect(w.state.fetched).toEqual(["/img/manifest.json", `/img/blobs/${hash("welcome")}`]);
  });

  it("boots from the cache when the network is gone", async () => {
    const w = world({ "etc/motd": "welcome", "etc/other": "never read" });
    const first = w.make();
    await first.load();
    const motd = { hash: hash("welcome"), size: 7, mode: 0o644 };
    await first.blob(motd);

    w.state.online = false;
    const second = w.make();
    await second.load();
    expect(second.offline).toBe(true);
    expect(w.state.logs).toEqual(["image server unreachable: using the cached image"]);
    expect(new TextDecoder().decode(await second.blob(motd))).toBe("welcome");
    // A file never read while online is not there to read offline.
    await expect(second.blob({ hash: hash("never read"), size: 10, mode: 0o644 })).rejects.toThrow("network down");
  });

  it("reads manifests of format 1 (an older image, cached) to 5, and refuses any other", async () => {
    const w = world({ "etc/motd": "welcome" });
    await expect(w.make().load()).resolves.toBeUndefined();
    const newer = new HttpFs({ base: "http://img.test/img/", cache: { get: async () => null, put: async () => {} }, fetch: (async () => new Response(JSON.stringify({ format: 6, files: {} }))) as typeof fetch, log: () => {} });
    await expect(newer.load()).rejects.toThrow(/unsupported image manifest/);
  });

  it("fails clearly with no network and no cache", async () => {
    const w = world({});
    w.state.online = false;
    await expect(w.make().load()).rejects.toThrow(/could not fetch the image manifest.*none is cached/);
  });

  it("says plainly that the session has ended when the sign-in gate refuses a blob, on the page's channel too", async () => {
    const w = world({ "etc/motd": "welcome" });
    const fs = w.make();
    await fs.load();
    w.state.signedOut = true;
    const heard = new Promise((resolve) => { const c = new BroadcastChannel(SESSION_CHANNEL); c.onmessage = (e) => { c.close(); resolve(e.data); }; });
    await expect(fs.blob({ hash: hash("welcome"), size: 7, mode: 0o644 })).rejects.toBeInstanceOf(SignedOutError);
    expect(await heard).toEqual({ type: "signed-out" });
    // Signed in again, the same read works.
    w.state.signedOut = false;
    expect(new TextDecoder().decode(await fs.blob({ hash: hash("welcome"), size: 7, mode: 0o644 }))).toBe("welcome");
  });

  it("rejects a blob that does not match its hash, and a damaged cache entry", async () => {
    const w = world({ "f": "content" });
    const file = { hash: hash("content"), size: 7, mode: 0o644 };
    w.state.corrupt = true;
    const fs = w.make();
    await fs.load();
    await expect(fs.blob(file)).rejects.toThrow(/do not match their hash/);
    w.state.corrupt = false;
    w.store.set(file.hash, enc("c0ntent"));
    expect(new TextDecoder().decode(await fs.blob(file))).toBe("content");
    expect(new TextDecoder().decode(w.store.get(file.hash)!)).toBe("content");
  });

  it("sweeps the cache of what the image no longer names, once per manifest, and a removed entry is only a miss (format 5)", async () => {
    const inner = JSON.stringify({ format: 5, piece: "lib", files: { "lib/a": { hash: hash("aa"), size: 2, mode: 0o644 } }, links: {}, bundles: {}, pieces: {} });
    const list = JSON.stringify({ format: 1, blobs: [[hash("t"), 1]] });
    const manifest = JSON.stringify({ format: 5, files: { top: { hash: hash("t"), size: 1, mode: 0o644 } }, pieces: { lib: { hash: hash(inner), size: inner.length } }, along: { [hash("t").slice(0, 16)]: hash(list) } });
    const blobs = new Map([[hash("t"), "t"], [hash("aa"), "aa"], [hash(inner), inner]]);
    const store = new Map<string, Uint8Array>();
    const fetched: string[] = [];
    const cache: BlobCache = { get: async (n) => store.get(n) ?? null, put: async (n, d) => { store.set(n, d); }, names: async () => [...store.keys()], remove: async (n) => { store.delete(n); } };
    const make = () => new HttpFs({ base: "http://img.test/img/", log: () => {}, cache, fetch: (async (url: URL) => {
      const path = new URL(url).pathname;
      fetched.push(path);
      if (path.endsWith("manifest.json")) return new Response(manifest);
      const body = blobs.get(path.replace("/img/blobs/", ""));
      return body === undefined ? new Response("", { status: 404 }) : new Response(body);
    }) as typeof fetch });
    // An earlier release's blob, and the piece's file kept by a release whose piece is not kept.
    store.set(hash("old"), enc("old"));
    store.set(hash("aa"), enc("aa"));
    store.set(hash("t"), enc("t"));
    store.set("manifest.json", enc("{}"));
    store.set(hash(list), enc(list));
    const fs = make();
    await fs.load();
    expect(await fs.sweep()).toBe(1);
    // (A start list's blob is named too.)
    expect([...store.keys()].sort()).toEqual([hash("aa"), hash(inner), hash("t"), hash(list), "manifest.json", "swept"].sort());
    // Same manifest again: nothing is listed or fetched.
    fetched.length = 0;
    const again = make();
    await again.load();
    fetched.length = 0;
    expect(await again.sweep()).toBe(-1);
    expect(fetched).toEqual([]);
    // A named blob that the browser took away is a miss: fetched again, never an error.
    store.delete(hash("aa"));
    expect(new TextDecoder().decode(await again.blob({ hash: hash("aa"), size: 2, mode: 0o644 }))).toBe("aa");
    // A failing piece stops a sweep with nothing removed.
    store.delete("swept");
    store.set(hash("old2"), enc("old2"));
    store.delete(hash(inner));
    blobs.delete(hash(inner));
    expect(await make().load().then(async () => { const f = make(); await f.load(); return f.sweep(); })).toBe(-1);
    expect(store.has(hash("old2"))).toBe(true);
  });

  it("fetches a bundled file with the rest of its bundle, in one request, keeps the bundle whole, and falls back to the file alone (format 4)", async () => {
    const files: Record<string, { hash: string; size: number; mode: number; bundle?: string }> = {
      "inc/a.h": { hash: hash("aa"), size: 2, mode: 0o644, bundle: "inc" },
      "inc/b.h": { hash: hash("bbb"), size: 3, mode: 0o644, bundle: "inc" },
      "inc/sub/c.h": { hash: hash("aa"), size: 2, mode: 0o644, bundle: "inc" },
      "lone": { hash: hash("x"), size: 1, mode: 0o644, bundle: "gone" },
    };
    const manifest = { format: 4, files, links: {}, bundles: { inc: { hash: hash("aabbb"), size: 5 } } };
    const blobs = new Map([[hash("aabbb"), "aabbb"], [hash("aa"), "aa"], [hash("bbb"), "bbb"], [hash("x"), "x"]]);
    const store = new Map<string, Uint8Array>();
    const fetched: string[] = [];
    const make = () => new HttpFs({
      base: "http://img.test/img/", log: () => {},
      cache: { get: async (n) => store.get(n) ?? null, put: async (n, d) => { store.set(n, d); } },
      fetch: (async (url: URL) => {
        const path = new URL(url).pathname;
        fetched.push(path);
        if (path.endsWith("manifest.json")) return new Response(JSON.stringify(manifest));
        const body = blobs.get(path.replace("/img/blobs/", ""));
        return body === undefined ? new Response("", { status: 404 }) : new Response(body);
      }) as typeof fetch,
    });
    const fs = make();
    await fs.load();
    const read = async (path: string) => new TextDecoder().decode(await fs.blob(files[path]!));
    expect(await Promise.all([read("inc/b.h"), read("inc/a.h"), read("inc/sub/c.h")])).toEqual(["bbb", "aa", "aa"]);
    expect(fetched).toEqual(["/img/manifest.json", `/img/blobs/${hash("aabbb")}`]);
    await new Promise((r) => setTimeout(r, 0));
    expect([...store.keys()].filter((k) => k !== "manifest.json")).toEqual([hash("aabbb")]);
    // A file naming a bundle the manifest lacks is fetched alone.
    expect(await read("lone")).toBe("x");
    // A later session reads the kept bundle: nothing but the manifest is fetched.
    fetched.length = 0;
    const later = make();
    await later.load();
    expect(new TextDecoder().decode(await later.blob(files["inc/b.h"]!))).toBe("bbb");
    expect(fetched).toEqual(["/img/manifest.json"]);
  });

  it("unpacks a packed blob (format 3: blobs/<hash>.gzip), checks it against the hash of what it holds, and keeps it unpacked", async () => {
    const text = "packed ".repeat(1000);
    const file = { hash: hash(text), size: text.length, mode: 0o644, packed: 0 };
    const packed = gzipSync(text);
    file.packed = packed.length;
    const store = new Map<string, Uint8Array>();
    const fetched: string[] = [];
    const fs = new HttpFs({
      base: "http://img.test/img/", log: () => {},
      cache: { get: async (n) => store.get(n) ?? null, put: async (n, d) => { store.set(n, d); } },
      fetch: (async (url: URL) => {
        const path = new URL(url).pathname;
        fetched.push(path);
        return path.endsWith("manifest.json") ? new Response(JSON.stringify({ format: 3, files: { f: file } })) : path.endsWith(`${file.hash}.gzip`) ? new Response(packed) : new Response("", { status: 404 });
      }) as typeof fetch,
    });
    await fs.load();
    expect(new TextDecoder().decode(await fs.blob(file))).toBe(text);
    expect(fetched).toEqual(["/img/manifest.json", `/img/blobs/${file.hash}.gzip`]);
    await new Promise((r) => setTimeout(r, 0));
    expect(new TextDecoder().decode(store.get(file.hash)!)).toBe(text);
    // A server that sends it with Content-Encoding has had it unpacked by the browser: taken as it is.
    const decoded = new HttpFs({
      base: "http://img.test/img/", log: () => {}, cache: { get: async () => null, put: async () => {} },
      fetch: (async (url: URL) => (new URL(url).pathname.endsWith("manifest.json") ? new Response(JSON.stringify({ format: 3, files: { f: file } })) : new Response(text))) as typeof fetch,
    });
    await decoded.load();
    expect(new TextDecoder().decode(await decoded.blob(file))).toBe(text);
  });

  it("takes a large kept blob of the right size as checked when it was kept, and fetches one of the wrong size", async () => {
    const big = "x".repeat(TRUSTED_KEPT);
    const w = world({ "big": big });
    const file = { hash: hash(big), size: big.length, mode: 0o644 };
    const fs = w.make();
    await fs.load();
    expect((await fs.blob(file)).length).toBe(big.length);
    expect(w.state.fetched).toEqual(["/img/manifest.json", `/img/blobs/${file.hash}`]);
    // A new session finds it kept and does not hash it: what is kept is what was checked (here, made so by hand).
    w.store.set(file.hash, enc(`y${big.slice(1)}`));
    const again = w.make();
    await again.load();
    expect(new TextDecoder().decode((await again.blob(file)).subarray(0, 1))).toBe("y");
    // One cut short is not taken.
    w.store.set(file.hash, enc(big.slice(1)));
    const third = w.make();
    await third.load();
    expect((await third.blob(file)).length).toBe(big.length);
    expect(w.state.fetched.filter((p) => p.includes("blobs/"))).toHaveLength(2);
  });
});

/**
 * An image with a program whose start list names `listed` (paths of `files`), served with a delay, counting the requests
 * under way at once and the cache's gets; `along: false` serves it without its list.
 */
function started(files: Record<string, string>, listed: string[], options: { along?: boolean; refuse?: (path: string) => number; hang?: (path: string, quiet: boolean) => boolean; aheadTimeout?: number } = {}) {
  const entries = Object.fromEntries(Object.entries(files).map(([p, c]) => [p, { hash: hash(c), size: enc(c).length, mode: 0o644 }]));
  const list = JSON.stringify({ format: 1, blobs: listed.map((p) => [entries[p]!.hash, entries[p]!.size]) });
  const manifest = { format: 5, files: entries, ...(options.along === false ? {} : { along: { [entries["bin/prog"]!.hash.slice(0, 16)]: hash(list) } }) };
  const blobs = new Map([...Object.values(files).map((c) => [hash(c), c] as const), [hash(list), list]]);
  const state = { fetched: [] as string[], now: 0, most: 0, gets: 0, quiet: [] as string[] };
  const store = new Map<string, Uint8Array>();
  const cache: BlobCache = { get: async (n) => { state.gets++; return store.get(n) ?? null; }, put: async (n, d) => { store.set(n, d); } };
  const fetcher = (async (url: URL, init?: RequestInit & { priority?: string }) => {
    const path = new URL(url).pathname;
    if (path.endsWith("manifest.json")) return new Response(JSON.stringify(manifest));
    const name = path.replace("/img/blobs/", "");
    state.fetched.push(name);
    if (init?.priority === "low") state.quiet.push(name);
    // (A request that never answers, nor heeds its signal: a connection that died under it.)
    if (options.hang?.(name, init?.priority === "low")) return new Promise<Response>(() => {});
    state.most = Math.max(state.most, ++state.now);
    await new Promise((r) => setTimeout(r, 5));
    state.now--;
    const status = options.refuse?.(name) ?? 200;
    return status !== 200 ? new Response("", { status }) : new Response(blobs.get(name) ?? "");
  }) as typeof fetch;
  const logs: string[] = [];
  const make = () => new HttpFs({ base: "http://img.test/img/", cache, fetch: fetcher, log: (m) => logs.push(m), ...(options.aheadTimeout ? { aheadTimeout: options.aheadTimeout } : {}) });
  const file = (path: string) => entries[path]!;
  // (Settled once nothing has been under way for 50 ms: between one fetch and the next the lane hashes and asks the cache.)
  const settled = async () => { for (let i = 0, quiet = 0; i < 1000 && quiet < 10; i++) { await new Promise((r) => setTimeout(r, 5)); quiet = state.now > 0 ? 0 : quiet + 1; } };
  return { state, store, logs, make, file, list: hash(list), settled };
}

describe("start lists", () => {
  const small = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`usr/f${i}`, `small file ${i}`]));
  const listed = Object.keys(small);

  it("on a miss of the program, reads its list's blobs ahead, side by side, joined with what is read on demand; a cached visit does nothing more", async () => {
    const w = started({ "bin/prog": "the program", ...small }, listed);
    const fs = w.make();
    await fs.load();
    // The program, and at once a read of the list's last file, which is still waiting its turn: had at once, once.
    const [prog, last] = await Promise.all([fs.blob(w.file("bin/prog")), fs.blob(w.file("usr/f11"))]);
    expect([new TextDecoder().decode(prog), new TextDecoder().decode(last)]).toEqual(["the program", "small file 11"]);
    await w.settled();
    const blobs = w.state.fetched.filter((n) => n !== w.list && n !== hash("the program"));
    expect(blobs.sort()).toEqual(listed.map((p) => w.file(p).hash).sort());
    expect(w.state.most).toBeLessThanOrEqual(AHEAD_AT_ONCE);
    expect(w.state.quiet.length).toBeGreaterThanOrEqual(listed.length - AHEAD_AT_ONCE);
    // Read later on demand: taken from what was read ahead, nothing fetched again.
    const before = w.state.fetched.length;
    for (const p of listed) expect(new TextDecoder().decode(await fs.blob(w.file(p)))).toBe(small[p]);
    expect(w.state.fetched.length).toBe(before);
    // A later visit, everything kept: one get a blob read, no fetch, the list never looked at.
    await new Promise((r) => setTimeout(r, 0));
    const again = w.make();
    await again.load();
    w.state.fetched.length = 0;
    w.state.gets = 0;
    await again.blob(w.file("bin/prog"));
    await again.blob(w.file("usr/f3"));
    await w.settled();
    expect([w.state.fetched, w.state.gets]).toEqual([[], 2]);
  });

  it("leaves one of six requests free beside readers', and never holds more than AHEAD_BYTES", async () => {
    const big = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`usr/b${i}`, `${i}`.padEnd(250 * 1024, ".")]));
    const w = started({ "bin/prog": "the program", ...big }, Object.keys(big));
    const fs = w.make();
    await fs.load();
    await fs.blob(w.file("bin/prog"));
    await w.settled();
    expect(w.state.most).toBe(AHEAD_AT_ONCE - 1);
    expect(w.state.quiet.length - 1).toBe(Math.floor(AHEAD_BYTES / (250 * 1024)));
  });

  it("gives up a lane request that hangs: a reader of its blob asks for it itself, at a reader's priority, after a moment; the lane's places come back", async () => {
    const stuck = hash("small file 0");
    const w = started({ "bin/prog": "the program", ...small }, listed, { hang: (name, quiet) => quiet && name === stuck, aheadTimeout: 300 });
    const fs = w.make();
    await fs.load();
    await fs.blob(w.file("bin/prog"));
    await new Promise((r) => setTimeout(r, 30));
    expect(w.state.quiet).toContain(stuck);
    // (Before: the reader joined the lane's request and waited as long as it did, here for ever.)
    const at = Date.now();
    expect(new TextDecoder().decode(await fs.blob(w.file("usr/f0")))).toBe("small file 0");
    expect(Date.now() - at).toBeLessThan(250);
    expect(w.state.fetched.filter((n) => n === stuck)).toHaveLength(2);
    // Another hangs with no reader: given up in time, its place in the lane free again (before: held for good).
    const w2 = started({ "bin/prog": "the program", ...small }, listed, { hang: (name, quiet) => quiet && name === stuck, aheadTimeout: 300 });
    const fs2 = w2.make();
    await fs2.load();
    await fs2.blob(w2.file("bin/prog"));
    await new Promise((r) => setTimeout(r, 450));
    expect(fs2.underWay).toEqual({ lane: 0, readers: 0 });
    expect(w2.state.quiet.filter((n) => n !== w2.list).sort()).toEqual(listed.map((p) => w2.file(p).hash).sort());
  });

  it("fails silently: a refused blob is not told of, and the reader then asks for it itself and reports as ever", async () => {
    const w = started({ "bin/prog": "the program", ...small }, listed, { refuse: (name) => (name === hash("small file 2") ? 401 : name === hash("small file 3") ? 500 : 200) });
    const fs = w.make();
    await fs.load();
    let heard = 0;
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.onmessage = () => { heard++; };
    try {
      await fs.blob(w.file("bin/prog"));
      await w.settled();
      await new Promise((r) => setTimeout(r, 20));
      expect([heard, w.logs]).toEqual([0, []]);
      await expect(fs.blob(w.file("usr/f2"))).rejects.toBeInstanceOf(SignedOutError);
      await expect(fs.blob(w.file("usr/f3"))).rejects.toThrow(/HTTP 500/);
      await new Promise((r) => setTimeout(r, 20));
      expect(heard).toBe(1);
      expect(w.state.fetched.filter((n) => n === hash("small file 2") || n === hash("small file 3"))).toHaveLength(4);
    } finally { channel.close(); }
  });

  it("fetches ahead for an application's directory its program and its list's blobs, low and two at a time, keeping none; not a kept program; stops when told", async () => {
    const w = started({ "bin/prog": "the program", ...small }, listed);
    const fs = w.make();
    await fs.load();
    const planned = await fs.fetchAhead(["bin"], new AbortController().signal);
    expect(planned).toBe(enc("the program").length + listed.reduce((n, p) => n + w.file(p).size, 0));
    expect(w.state.fetched.sort()).toEqual([w.list, hash("the program"), ...listed.map((p) => w.file(p).hash)].sort());
    expect(w.state.quiet.length).toBe(w.state.fetched.length);
    expect(w.state.most).toBeLessThanOrEqual(FAR_AT_ONCE);
    expect([...w.store.keys()].filter((n) => n !== "manifest.json")).toEqual([w.list]);
    // Once a session; a program the cache keeps (its start reads nothing ahead) is passed over.
    w.state.fetched.length = 0;
    expect(await fs.fetchAhead(["bin"], new AbortController().signal)).toBe(0);
    const k = started({ "bin/prog": "the program", ...small }, listed);
    k.store.set(hash("the program"), enc("the program"));
    const kept = k.make();
    await kept.load();
    expect([await kept.fetchAhead(["bin"], new AbortController().signal), k.state.fetched]).toEqual([0, []]);
    // Stopped (the viewer closed, a start began): what was not yet asked for is never asked for.
    const s = started({ "bin/prog": "the program", ...small }, listed);
    const stopped = s.make();
    await stopped.load();
    const stop = new AbortController();
    const going = stopped.fetchAhead(["bin"], stop.signal);
    setTimeout(() => stop.abort(), 8);
    await going;
    await s.settled();
    expect(s.state.fetched.length).toBeLessThan(listed.length);
  });

  it("applies a piece read ahead only when a lookup asks for it: the tree's numbers are those of a visit without the list", async () => {
    const { buildImage } = await import("../../image/src/build.ts");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string) => ({ path, data: enc(path), mode: 0o644 });
    const inputs = [f("bin/prog"), f("usr/x"), ...[0, 1, 2, 3, 4].map((i) => f(`usr/a/f${i}`)), ...[0, 1, 2, 3, 4].map((i) => f(`usr/b/g${i}`))];
    buildImage(inputs, out, [], ["bin"], { from: 4, upTo: 6 }, {}, { along: { "bin/prog": ["usr/b/", "usr/b/g1", "usr/a/", "usr/a/f2"] } });
    const numbers = async (along: boolean) => {
      const fetched: string[] = [];
      const fs = new HttpFs({
        base: "http://img.test/img/", log: () => {}, cache: { get: async () => null, put: async () => {} },
        fetch: (async (url: URL) => {
          const path = new URL(url).pathname.replace("/img/", "");
          fetched.push(path);
          const body = readFileSync(join(out, path));
          if (path !== "manifest.json" || along) return new Response(body);
          const m = JSON.parse(body.toString());
          delete m.along;
          return new Response(JSON.stringify(m));
        }) as typeof fetch,
      });
      await fs.load();
      const node = (path: string) => path.split("/").reduce((n: { entries?: Map<string, unknown> } | undefined, p) => n?.entries?.get(p) as never, fs.root as never) as { ino: bigint; entries?: Map<string, unknown>; piece?: string };
      await fs.blob(fs.manifest.files["bin/prog"]!);
      await new Promise((r) => setTimeout(r, 30));
      const early = fetched.length;
      // The pieces in the order a program would look: a, then b (the list has them the other way round).
      for (const dir of ["usr/a", "usr/b"]) expect(await fs.open(node(dir) as never)).toEqual({ ok: true, value: true });
      const inos = ["usr", "usr/a", "usr/a/f0", "usr/a/f4", "usr/b", "usr/b/g0", "usr/b/g4", "usr/x"].map((p) => `${p} ${node(p).ino}`);
      return { inos, early, after: fetched.length - early };
    };
    const without = await numbers(false), withList = await numbers(true);
    expect(withList.inos).toEqual(without.inos);
    // With the list, both pieces (and the two files) came before any lookup, and the lookups fetched nothing.
    expect([without.after, withList.early - without.early, withList.after]).toEqual([2, 5, 0]);
  });
});

describe("HTTPFS module", () => {
  it("serves the image read-only through FileSwitch", async () => {
    const { Kernel } = await import("@ossys/kernel");
    const { createTestHost } = await import("@ossys/kernel/testing");
    const { default: fileswitch } = await import("../src/fileswitch.ts");
    const { default: httpfs } = await import("../src/httpfs.ts");
    const { vi } = await import("vitest");
    const files: Record<string, string> = { "bin/hello": "HELLO", "etc/motd": "welcome\n" };
    vi.stubGlobal("fetch", async (url: URL) => {
      const path = new URL(url).pathname;
      if (path.endsWith("manifest.json")) {
        const links = { "usr/bin/hi": "../../bin/hello", "usr/b": "/bin" };
        return new Response(JSON.stringify({ format: 2, files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, { hash: hash(c), size: c.length, mode: 0o644 }])), links }));
      }
      const hit = Object.values(files).find((c) => path.endsWith(hash(c)));
      return hit ? new Response(hit) : new Response("", { status: 404 });
    });
    try {
      const kernel = new Kernel(createTestHost());
      await kernel.install(fileswitch, null, "/=httpfs,ro");
      expect(await kernel.install(httpfs, null, "http://img.test/img")).toMatchObject({ ok: true });
      let client!: import("@ossys/abi").Client;
      await kernel.install({
        manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
        init: (ctx) => { client = ctx.client; return {}; },
      });
      const root = await (await client.lookupAsync<import("@ossys/abi").FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
      if (!root.ok) throw new Error("no root");
      expect(((await root.value.readDirAsync()) as { value: { name: string; kind: string }[] }).value.map((e) => `${e.name}:${e.kind}`)).toEqual(["bin:directory", "etc:directory", "usr:directory"]);
      // Symbolic links in the image (manifest format 2), which FileSwitch follows.
      const read = async (path: string) => {
        const o = await root.value.openAtAsync(path, FsOpenFlags.read, 0);
        return o.ok ? new TextDecoder().decode(((await o.value.readAsync(100)) as { value: Uint8Array }).value) : o.error;
      };
      expect(await read("usr/bin/hi")).toBe("HELLO");
      expect(await read("usr/b/hello")).toBe("HELLO");
      expect(await read("usr/b/../etc/motd")).toBe("welcome\n");
      expect(await root.value.lstatAtAsync("usr/bin/hi")).toMatchObject({ value: { kind: "symlink", size: 15n } });
      expect(await root.value.readLinkAtAsync("usr/b")).toMatchObject({ value: { target: "/bin" } });
      expect(await root.value.symlinkAtAsync("x", "usr/new")).toEqual({ ok: false, error: "rofs" });
      const f = await root.value.openAtAsync("etc/motd", FsOpenFlags.read, 0);
      if (!f.ok) throw new Error(f.error);
      expect(new TextDecoder().decode(((await f.value.readAsync(4)) as { value: Uint8Array }).value)).toBe("welc");
      expect(await f.value.seekAsync(-2n, "end")).toEqual({ ok: true, value: 6n });
      expect(new TextDecoder().decode(((await f.value.readAsync(100)) as { value: Uint8Array }).value)).toBe("e\n");
      // (An image from before `built`: its files are dated 1970.)
      expect(await f.value.statAsync()).toMatchObject({ value: { kind: "regular", size: 8n, mtimeNs: 0n } });
      // The image's size is its files' (13 bytes, one 4 KiB block); none of it is free.
      expect(await f.value.statAsync()).toMatchObject({ value: { dev: 2n } });
      expect(await f.value.statFsAsync()).toEqual({
        ok: true,
        value: { fsType: "httpfs", label: "image", dev: 2n, blockSize: 4096, blocks: 1n, free: 0n, available: 0n, files: 4n, filesFree: 0n, nameMax: 255, readOnly: true },
      });
      expect(await root.value.statFsAsync()).toMatchObject({ value: { fsType: "httpfs" } });
      expect(await root.value.openAtAsync("etc/motd", FsOpenFlags.write, 0)).toEqual({ ok: false, error: "rofs" });
      expect(await root.value.openAtAsync("etc/new", FsOpenFlags.write | FsOpenFlags.create, 0)).toEqual({ ok: false, error: "rofs" });
      expect(await root.value.statAtAsync("etc/motd/x")).toEqual({ ok: false, error: "notdir" });
      expect(await root.value.statAtAsync("nope")).toEqual({ ok: false, error: "noent" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads a piece of the list (format 5) only when a lookup or listing looks inside its directory, checked against its hash", async () => {
    const { Kernel } = await import("@ossys/kernel");
    const { createTestHost } = await import("@ossys/kernel/testing");
    const { default: fileswitch } = await import("../src/fileswitch.ts");
    const { default: httpfs } = await import("../src/httpfs.ts");
    const { buildImage } = await import("../../image/src/build.ts");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { vi } = await import("vitest");
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string) => ({ path, data: enc(path), mode: 0o644 });
    const built = buildImage([f("etc/motd"), f("usr/x"), ...[0, 1, 2, 3].map((i) => f(`usr/data/f${i}`)), ...[0, 1, 2, 3].map((i) => f(`usr/data/deep/g${i}`)), { path: "usr/data/up", link: "../x" }], out, [], ["etc"], { from: 4, upTo: 6 }, {}, { built: 1_798_000_000 });
    expect(Object.keys(built.pieces)).toEqual(["usr/data", "usr/data/deep"]);
    const fetched: string[] = [];
    let corrupt = false;
    vi.stubGlobal("fetch", async (url: URL) => {
      const path = new URL(url).pathname.replace("/img/", "");
      fetched.push(path);
      try { const body = readFileSync(join(out, path)); return new Response(corrupt ? Buffer.concat([body, Buffer.from(" ")]) : body); } catch { return new Response("", { status: 404 }); }
    });
    try {
      const kernel = new Kernel(createTestHost());
      await kernel.install(fileswitch, null, "/=httpfs,ro");
      expect(await kernel.install(httpfs, null, "http://img.test/img")).toMatchObject({ ok: true });
      let client!: import("@ossys/abi").Client;
      await kernel.install({
        manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
        init: (ctx) => { client = ctx.client; return {}; },
      });
      const root = await (await client.lookupAsync<import("@ossys/abi").FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
      if (!root.ok) throw new Error("no root");
      const read = async (path: string) => {
        const o = await root.value.openAtAsync(path, FsOpenFlags.read, 0);
        return o.ok ? new TextDecoder().decode(((await o.value.readAsync(100)) as { value: Uint8Array }).value) : o.error;
      };
      const names = async (path: string) => {
        const o = await root.value.openAtAsync(path, FsOpenFlags.read | FsOpenFlags.directory, 0);
        return o.ok ? ((await o.value.readDirAsync()) as { value: { name: string }[] }).value.map((e) => e.name).sort() : o.error;
      };
      const pieces = () => fetched.filter((p) => Object.values(built.pieces).some((r) => p.includes(r.hash)));
      // The whole image's figures come from manifest.json; a piece's directory is a directory, unread.
      expect(await root.value.statFsAsync()).toMatchObject({ value: { files: 11n } });
      // Files and links are dated when the image was built (`built`); directories 1970, as fontconfig's caches expect.
      expect(await root.value.statAtAsync("usr/data")).toMatchObject({ value: { kind: "directory", mtimeNs: 0n } });
      expect(await root.value.statAtAsync("etc/motd")).toMatchObject({ value: { mtimeNs: 1_798_000_000_000_000_000n } });
      expect(await names("usr")).toEqual(["data", "x"]);
      expect(pieces()).toEqual([]);
      // A corrupt piece is an error, and is tried again later.
      corrupt = true;
      expect(await read("usr/data/f1")).toBe("io");
      corrupt = false;
      expect(await read("usr/data/f1")).toBe("usr/data/f1");
      expect(await names("usr/data")).toEqual(["deep", "f0", "f1", "f2", "f3", "up"]);
      expect(await read("usr/data/up")).toBe("usr/x");
      expect(await root.value.lstatAtAsync("usr/data/up")).toMatchObject({ value: { kind: "symlink", mtimeNs: 1_798_000_000_000_000_000n } });
      expect(pieces()).toHaveLength(2);
      expect(await read("usr/data/deep/g3")).toBe("usr/data/deep/g3");
      expect(await root.value.statAtAsync("usr/data/deep/nope")).toEqual({ ok: false, error: "noent" });
      expect(pieces()).toHaveLength(3);
      // The page's reader of the same image: a listing or a read reaches through the pieces on its way.
      const { ImageStore } = await import("@ossys/abi");
      const page = new ImageStore({ base: "http://img.test/img/", cache: { get: async () => null, put: async () => {} }, fetch: (...a) => fetch(...a), log: () => {} });
      await page.load();
      expect(await page.list("usr/data/deep")).toEqual(["g0", "g1", "g2", "g3"]);
      expect(new TextDecoder().decode((await page.read("usr/data/f2"))!)).toBe("usr/data/f2");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives a group's directory its group by its device, and reads it only for a member", async () => {
    const { Kernel } = await import("@ossys/kernel");
    const { createTestHost } = await import("@ossys/kernel/testing");
    const { default: fileswitch } = await import("../src/fileswitch.ts");
    const { default: httpfs } = await import("../src/httpfs.ts");
    const { buildImage } = await import("../../image/src/build.ts");
    const { groupImageDev, NO_GROUP, parseGroups, userBits } = await import("@ossys/abi");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { vi } = await import("vitest");
    const out = mkdtempSync(join(tmpdir(), "img-"));
    const f = (path: string) => ({ path, data: enc(path), mode: 0o644 });
    const built = buildImage([f("etc/motd"), f("g/open"), f("g/research/notes"), f("g/research/sub/x"), f("h/only/y")], out, [], ["etc"], {}, { "g/research": { group: "research" }, "h/only": { group: "research" } });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      const path = new URL(url).pathname.replace("/img/", "");
      fetched.push(path);
      try { return new Response(readFileSync(join(out, path))); } catch { return new Response("", { status: 404 }); }
    });
    try {
      const as = async (groups: string) => {
        const kernel = new Kernel(createTestHost());
        await kernel.install(fileswitch, null, `/=httpfs,ro user=ann:1001:1001 ${groups}`);
        expect(await kernel.install(httpfs, null, `http://img.test/img ${groups}`)).toMatchObject({ ok: true });
        let client!: import("@ossys/abi").Client;
        await kernel.install({
          manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
          init: (ctx) => { client = ctx.client; return {}; },
        });
        const root = await (await client.lookupAsync<import("@ossys/abi").FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
        if (!root.ok) throw new Error("no root");
        const read = async (path: string) => {
          const o = await root.value.openAtAsync(path, FsOpenFlags.read, 0);
          return o.ok ? new TextDecoder().decode(((await o.value.readAsync(100)) as { value: Uint8Array }).value) : o.error;
        };
        const list = async (path: string) => {
          const d = await root.value.openAtAsync(path, FsOpenFlags.read | FsOpenFlags.directory, 0);
          return d.ok ? ((await d.value.readDirAsync()) as { value: { name: string }[] }).value.map((e) => e.name).sort() : d.error;
        };
        return { stat: (path: string) => root.value.statAtAsync(path), read, list, root: root.value };
      };
      const member = await as("groups=research.5000");
      expect(await member.stat("g/research")).toMatchObject({ value: { kind: "directory", mode: 0o550, dev: groupImageDev(5000) } });
      expect(await member.read("g/research/sub/x")).toBe("g/research/sub/x");
      expect(await member.stat("g/research/sub")).toMatchObject({ value: { dev: groupImageDev(5000) } });
      expect(userBits(0o550, groupImageDev(5000), "directory", undefined, [5000])).toBe(5);
      // /etc/group names the user's groups.
      const group = await member.root.openAtAsync("etc/group", FsOpenFlags.read, 0);
      expect(new TextDecoder().decode(((await (group as { value: import("@ossys/abi").FsDescriptor }).value.readAsync(200)) as { value: Uint8Array }).value)).toBe("root:x:0:\nann:x:1001:\nresearch:x:5000:ann\nnogroup:x:65534:\n");
      expect(await member.list("g")).toEqual(["open", "research"]);
      // Not a member: the directory is not there at all (nor one made only to hold it), and nothing of it is asked of the server.
      fetched.length = 0;
      const other = await as("groups=art.5001");
      expect(await other.list("g")).toEqual(["open"]);
      expect([await member.list(""), await other.list("")]).toEqual([["etc", "g", "h"], ["etc", "g"]]);
      for (const path of ["g/research", "g/research/notes", "g/research/sub/x", "h", "h/only"]) expect(await other.stat(path), path).toEqual({ ok: false, error: "noent" });
      expect(await other.read("g/research/notes")).toBe("noent");
      expect(fetched.filter((p) => p.includes(built.pieces["g/research"]!.hash))).toEqual([]);
      expect(userBits(0o550, groupImageDev(NO_GROUP), "directory", undefined, [])).toBe(0);
      // allusers is not counted among the 32 a user may be in, wherever the cookie puts it.
      const many = Array.from({ length: 33 }, (_, i) => `g${i}.${5001 + i}`).join("+");
      expect(parseGroups(`${many}+allusers.100`).map((g) => g.name)).toEqual([...Array.from({ length: 32 }, (_, i) => `g${i}`), "allusers"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
