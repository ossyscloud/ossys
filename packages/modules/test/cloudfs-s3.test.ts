// CloudFS on an S3-compatible bucket, against a stand-in that checks every request's signature (fake-s3.ts): files
// saved behind and read back, the whole folder listed once and then a directory when it is used, a second visit that
// lists only what is used, conflicts kept beside (with conditional writes honoured, and with them refused), a wrong key,
// a store over its cap holding what waits and saying why, a multipart upload, a directory renamed and deleted, pages of
// a listing, a clock that differs, change times kept only for changes made here; and Test. Then each data loss an
// independent review found, by its own sequence: an update of a file deleted elsewhere (D1), a capped bucket without
// conditional writes whose HEAD refusal has no body (D2), a bucket that passes over If-Match (D3), a folder holding keys
// OSSys does not show (D4), Disconnect with kept changes (D5), kept changes that have lost their place (D6), and a listing
// that crosses a save (W1); keys of every kind; and the stand-in's own signer held to AWS's examples.
import { FsOpenFlags as F, type Caller, type FromCloudFs, type FsDescriptorImpl } from "@ossys/abi";
import { probeBucket, S3_FRESH_MS, S3Bucket } from "@ossys/abi/s3";
import { afterEach, describe, expect, it } from "vitest";
import { CloudDir, CloudTree, opfsCache, type CloudCache, type SavedTree, type Waiting } from "../src/cloudfs.ts";
import { FakeS3, sigV4Of } from "./fake-s3.ts";

const caller: Caller = { id: 7, kind: "process", name: "sh", onInterrupt: () => () => {} };
const utf8 = new TextEncoder();
const value = async <T>(r: unknown): Promise<T> => { const x = await (r as Promise<{ ok: boolean; value?: T; error?: string }>); if (!x.ok) throw new Error(x.error); return x.value as T; };
const errorOf = async (r: unknown) => { const x = await (r as Promise<{ ok: boolean; error?: string }>); return x.ok ? "ok" : x.error; };
const settle = (ms = 30) => new Promise((done) => setTimeout(done, ms));

const made: CloudTree[] = [];
afterEach(() => { for (const t of made.splice(0)) t.close(); });

const at = "http://localhost:4194";
const settingsOf = (o: Record<string, unknown> = {}) => JSON.stringify({ endpoint: at, region: "us-east-1", bucket: "ossys-test", prefix: "home", keyId: "AKIDTEST", secret: "secret/test+key", ...o });

function memoryCache(): CloudCache & { trees: Map<string, SavedTree>; waiting: Map<string, Waiting>; kept: Map<string, Uint8Array>; full: boolean } {
  const trees = new Map<string, SavedTree>(), blobs = new Map<string, Uint8Array>(), waiting = new Map<string, Waiting>(), kept = new Map<string, Uint8Array>();
  const c = {
    trees, waiting, kept, full: false,
    loadWaiting: async (a: string) => structuredClone(waiting.get(a) ?? null),
    getWaiting: async (_a: string, n: string) => kept.get(n) ?? null,
    putWaiting: async (_a: string, n: string, d: Uint8Array) => { if (c.full) throw new Error("QuotaExceededError"); kept.set(n, d.slice()); },
    saveWaiting: async (a: string, w: Waiting | null) => {
      if (c.full) throw new Error("QuotaExceededError");
      if (!w) { waiting.delete(a); kept.clear(); return; }
      waiting.set(a, structuredClone(w));
      for (const n of [...kept.keys()]) if (!w.files.some((f) => f[4] === n)) kept.delete(n);
    },
    loadTree: async (a: string) => trees.get(a) ?? null,
    saveTree: async (a: string, t: SavedTree) => { trees.set(a, structuredClone(t)); },
    get: async (_a: string, h: string) => blobs.get(h) ?? null,
    put: async (_a: string, h: string, d: Uint8Array) => { blobs.set(h, d); },
    keep: async () => {},
    // (As the browser's store does: the contents and listing, never what waits.)
    forget: async (a: string) => { trees.delete(a); blobs.clear(); },
  };
  return c as typeof c & CloudCache;
}
const until = async (ok: () => boolean, clock?: { t: number }, step = 0) => { for (let i = 0; i < 400 && !ok(); i++) { if (clock) clock.t += step; await settle(10); } return ok(); };

function setUp(s3: FakeS3, settings = settingsOf(), cache: CloudCache | null = null, fetch: (url: string, init?: RequestInit) => Promise<Response> = s3.fetch) {
  const clock = { t: Date.now() };
  const said: FromCloudFs[] = [];
  const logged: string[] = [];
  const tree: CloudTree = new CloudTree({
    fetch, cache, log: (m) => logged.push(m), now: () => clock.t, sleep: async () => {}, provider: "s3",
    post: (m) => {
      said.push(m);
      if (m.op === "token-please") queueMicrotask(() => tree.receive({ op: "token", token: settings, account: "s3:test", name: "test", endpoints: { authorize: "", api: at }, provider: "s3" }));
    },
  });
  made.push(tree);
  const root: FsDescriptorImpl = new CloudDir(tree, tree.root);
  const write = async (path: string, data: string | Uint8Array) => {
    const f = await value<FsDescriptorImpl>(root.openAt(path, F.write | F.create | F.truncate, 0o644, caller));
    await value(f.write(typeof data === "string" ? utf8.encode(data) : data, caller));
    await f.drop?.();
  };
  const read = async (path: string) => {
    const f = await value<FsDescriptorImpl>(root.openAt(path, F.read, 0, caller));
    let out = "";
    for (;;) { const piece = await value<Uint8Array>(f.read(1 << 20, caller)); if (!piece.length) break; out += new TextDecoder().decode(piece); }
    await f.drop?.();
    return out;
  };
  const names = async (path = ".") => (await value<{ name: string }[]>((await value<FsDescriptorImpl>(root.openAt(path, F.read | F.directory, 0, caller))).readDir(caller))).map((e) => e.name).sort();
  const saved = async () => { for (let i = 0; i < 300 && tree.pending > 0; i++) { clock.t += 500; await settle(10); } };
  const later = () => { clock.t += S3_FRESH_MS + 1; };
  return { tree, root, clock, said, logged, write, read, names, saved, later };
}

describe("CloudFS on an S3-compatible bucket", () => {
  it("saves behind, reads back, lists once, then a directory when it is used; a second visit lists only what is used", async () => {
    const s3 = new FakeS3();
    s3.touch("home/a/old.txt", "from before\n");
    s3.touch("home/empty/", "");
    s3.touch("outside.txt", "not ours\n");
    const cache = memoryCache();
    const { write, read, names, saved, later, clock, root } = setUp(s3, settingsOf(), cache);
    expect(await names()).toEqual(["a", "empty"]);
    expect(await read("a/old.txt")).toBe("from before\n");
    await value(root.createDirAt("b", 0o755, caller));
    await write("b/new.txt", "made here\n");
    await saved();
    expect(s3.text("home/b/new.txt")).toBe("made here\n");
    // (The whole folder listed once; uses within the freshness time list nothing more.)
    expect(s3.calls.filter((c) => c === "GET ?list")).toHaveLength(1);
    await names("a");
    expect(s3.calls.filter((c) => c === "GET ?list")).toHaveLength(1);
    // Made elsewhere, seen once the directory's listing is older than its freshness time, and only that directory listed.
    s3.touch("home/a/there.txt", "elsewhere\n");
    s3.removeElsewhere("home/a/old.txt");
    expect(await names("a")).toEqual(["old.txt"]);
    later();
    s3.calls.length = 0;
    expect(await names("a")).toEqual(["there.txt"]);
    // (Its parent's, where its name is, and its own.)
    expect(s3.calls).toEqual(["GET ?list", "GET ?list"]);
    // A second visit: the listing kept here, so the first use of a directory lists it alone, never the whole bucket.
    await settle(2100);
    const again = setUp(s3, settingsOf(), cache);
    again.clock.t = clock.t;
    s3.calls.length = 0;
    expect(await again.read("b/new.txt")).toBe("made here\n");
    expect(s3.calls.filter((c) => c === "GET ?list")).toHaveLength(1);
  });

  for (const mode of ["yes", "refuse"] as const) {
    it(`keeps both when a file changed elsewhere meanwhile (conditional writes ${mode === "yes" ? "honoured" : "refused: a look first"})`, async () => {
      const s3 = new FakeS3();
      s3.conditional = mode;
      s3.touch("home/doc.txt", "one\n");
      const { write, read, names, saved, tree, logged } = setUp(s3);
      expect(await read("doc.txt")).toBe("one\n");
      s3.touch("home/doc.txt", "changed elsewhere\n");
      await write("doc.txt", "changed here\n");
      await saved();
      expect(s3.text("home/doc.txt")).toBe("changed elsewhere\n");
      const copy = [...s3.objects.keys()].find((k) => k.includes("(conflict "));
      expect(copy).toMatch(/^home\/doc \(conflict \d{4}-\d\d-\d\d\)\.txt$/);
      expect(s3.text(copy!)).toBe("changed here\n");
      expect((await names()).some((n) => n.startsWith("doc (conflict"))).toBe(true);
      // (What the page is told, in a box, with the next "saving" message.)
      expect(tree.takeFailures()).toEqual([expect.stringMatching(/^\/doc\.txt: changed elsewhere meanwhile; what was written here is saved as \/doc \(conflict /)]);
      if (mode === "refuse") expect(logged.some((l) => /refuses If-Match on writes/.test(l))).toBe(true);
    });
  }

  it("a wrong key is refused, and says why", async () => {
    const s3 = new FakeS3();
    const { root, tree, logged } = setUp(s3, settingsOf({ secret: "wrong" }));
    expect(await errorOf(root.openAt("x.txt", F.read, 0, caller))).toBe("access");
    expect(tree.state).toBe("reconnect");
    expect(logged.join("\n")).toMatch(/the key is not accepted \(SignatureDoesNotMatch\)/);
    expect(logged.join("\n")).not.toContain("wrong");
  });

  it("over its cap: what waits stays here, the page is told why, and it is saved once the cap lifts", async () => {
    const s3 = new FakeS3();
    const { write, names, tree, said, clock } = setUp(s3);
    await names();
    s3.capped = true;
    await write("held.txt", "wait for me\n");
    for (let i = 0; i < 100 && !said.some((m) => m.op === "saving" && m.held); i++) { clock.t += 400; await settle(10); }
    const last = said.filter((m) => m.op === "saving").at(-1) as Extract<FromCloudFs, { op: "saving" }>;
    expect(last.pending).toBe(1);
    expect(last.held).toMatch(/full or over its limit for today .*Transaction cap exceeded/);
    expect(tree.state).toBe("online");
    // (Nothing more is asked of the bucket during the hold.)
    const asked = s3.calls.length;
    await settle(200);
    expect(s3.calls.length).toBe(asked);
    // (A flush is answered at once while held: nothing more can be done now.)
    expect(await tree.flush()).toBe(1);
    s3.capped = false;
    clock.t += 61_000;
    void tree.flush();
    for (let i = 0; i < 300 && tree.pending > 0; i++) { clock.t += 1000; await settle(10); }
    expect(s3.text("home/held.txt")).toBe("wait for me\n");
    expect((said.filter((m) => m.op === "saving").at(-1) as { held?: string }).held).toBeUndefined();
  });

  it("over its cap with a browser to keep what waits: kept, read back after a reload, and sent in order when it lifts, a change elsewhere kept beside", async () => {
    const s3 = new FakeS3();
    s3.touch("home/doc.txt", "one\n");
    s3.touch("home/old.txt", "old\n");
    s3.touch("home/gone.txt", "gone\n");
    const cache = memoryCache();
    const first = setUp(s3, settingsOf(), cache);
    expect(await first.names()).toEqual(["doc.txt", "gone.txt", "old.txt"]);
    expect(await first.read("old.txt")).toBe("old\n");
    s3.capped = true;
    await first.write("new.txt", "wait for me\n");
    expect(await until(() => first.said.some((m) => m.op === "saving" && m.held), first.clock, 400)).toBe(true);
    // The rest while held: kept as they are made, in order (a rename as a delete and a new file; a delete; a change; a folder).
    await value(first.root.renameAt("old.txt", "renamed.txt", caller));
    await value(first.root.unlinkAt("gone.txt", caller));
    await first.write("doc.txt", "changed here\n");
    await value(first.root.createDirAt("dir", 0o755, caller));
    expect(await first.read("renamed.txt")).toBe("old\n");
    expect(await until(() => (first.said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept === true)).toBe(true);
    const kept = cache.waiting.get("s3:test")!;
    expect(kept.files.map((f) => f[0]).sort()).toEqual(["/doc.txt", "/new.txt", "/renamed.txt"]);
    expect(kept.deletes.map((d) => d[0]).sort()).toEqual(["/gone.txt", "/old.txt"]);
    expect(kept.folders).toEqual(["/dir"]);
    expect(first.tree.waitingList()).toMatch(/Transaction cap exceeded.*\tkept\n/);
    expect(first.logged.join("\n")).toMatch(/kept in this browser and sent by themselves/);
    expect([...s3.objects.keys()].sort()).toEqual(["home/doc.txt", "home/gone.txt", "home/old.txt"]);
    // A reload: what was kept is read back here (still capped), and changed elsewhere meanwhile.
    first.tree.close();
    const again = setUp(s3, settingsOf(), cache);
    again.clock.t = first.clock.t;
    expect(await again.read("new.txt")).toBe("wait for me\n");
    expect(await again.read("doc.txt")).toBe("changed here\n");
    expect(await again.names()).toEqual(expect.arrayContaining(["dir", "doc.txt", "new.txt", "renamed.txt"]));
    expect(await again.names()).not.toContain("gone.txt");
    s3.touch("home/doc.txt", "changed elsewhere\n");
    s3.capped = false;
    again.clock.t += 61 * 60_000;
    expect(await until(() => again.tree.pending === 0, again.clock, 1000)).toBe(true);
    expect(s3.text("home/new.txt")).toBe("wait for me\n");
    expect(s3.text("home/renamed.txt")).toBe("old\n");
    expect(s3.objects.has("home/old.txt")).toBe(false);
    expect(s3.objects.has("home/gone.txt")).toBe(false);
    expect(s3.objects.has("home/dir/")).toBe(true);
    expect(s3.text("home/doc.txt")).toBe("changed elsewhere\n");
    const copy = [...s3.objects.keys()].find((k) => k.includes("(conflict "));
    expect(s3.text(copy!)).toBe("changed here\n");
    // (Taken by the bucket: nothing is kept here any more.)
    expect(await until(() => !cache.waiting.has("s3:test"))).toBe(true);
    expect(cache.kept.size).toBe(0);
  });

  it("Sync now sends what waits at once, whatever the pause; a browser whose storage is full keeps it in the page alone", async () => {
    const s3 = new FakeS3();
    const cache = memoryCache();
    const { write, names, tree, said, clock, logged } = setUp(s3, settingsOf(), cache);
    await names();
    s3.capped = true;
    await write("a.txt", "a\n");
    expect(await until(() => said.some((m) => m.op === "saving" && m.held), clock, 400)).toBe(true);
    expect(await until(() => (said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept === true)).toBe(true);
    // The browser's storage full: what waits is said to be in the page alone again (a reload is held for it).
    cache.full = true;
    await write("b.txt", "b\n");
    expect(await until(() => logged.some((l) => /will not keep what waits/.test(l)))).toBe(true);
    expect((said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept).toBeUndefined();
    cache.full = false;
    s3.capped = false;
    // (The bucket's pause after the cap is an hour away at most: Sync now does not wait for it.)
    const told = await tree.syncNow();
    expect(told).toMatch(/^Sent 2 changes\. Nothing waits\. Brought up to date/);
    expect(s3.text("home/a.txt")).toBe("a\n");
    expect(s3.text("home/b.txt")).toBe("b\n");
    expect(await until(() => !cache.waiting.has("s3:test"))).toBe(true);
  });

  it("a large file goes as a multipart upload; a directory renamed and removed", async () => {
    const s3 = new FakeS3();
    const { write, root, saved, names, read } = setUp(s3);
    await names();
    const big = new Uint8Array(20 * 1024 * 1024).map((_, i) => i % 251);
    await value(root.createDirAt("d", 0o755, caller));
    await value(root.createDirAt("d/e", 0o755, caller));
    await write("d/big.bin", big);
    await write("d/e/small.txt", "small\n");
    await saved();
    expect(s3.objects.get("home/d/big.bin")?.etag).toMatch(/-3$/);
    expect(s3.objects.get("home/d/big.bin")?.data.length).toBe(big.length);
    await value(root.renameAt("d", "moved", caller));
    expect([...s3.objects.keys()].filter((k) => k.startsWith("home/")).sort()).toEqual(["home/moved/big.bin", "home/moved/e/small.txt"]);
    expect(await read("moved/e/small.txt")).toBe("small\n");
    await value(root.unlinkAt("moved/e/small.txt", caller));
    await value(root.removeDirAt("moved/e", caller));
    await value(root.unlinkAt("moved/big.bin", caller));
    await value(root.removeDirAt("moved", caller));
    await saved();
    expect([...s3.objects.keys()].filter((k) => k.startsWith("home/"))).toEqual([]);
  });

  it("a folder removed here keeps what was put in it elsewhere meanwhile", async () => {
    const s3 = new FakeS3();
    s3.touch("home/f/a.txt", "a\n");
    const { root, names, saved } = setUp(s3);
    expect(await names("f")).toEqual(["a.txt"]);
    await value(root.unlinkAt("f/a.txt", caller));
    await value(root.removeDirAt("f", caller));
    s3.touch("home/f/new.txt", "made elsewhere\n");
    await saved();
    expect(s3.text("home/f/new.txt")).toBe("made elsewhere\n");
    expect(s3.objects.has("home/f/a.txt")).toBe(false);
  });

  it("takes a listing in pages, and a clock that differs", async () => {
    const s3 = new FakeS3();
    s3.pageSize = 2;
    s3.skew = 20 * 60_000;
    for (const n of ["1", "2", "3", "4", "5"]) s3.touch(`home/p/${n}.txt`, n);
    const { names, logged } = setUp(s3);
    expect(await names("p")).toEqual(["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]);
    expect(logged.join("\n")).toMatch(/clock and this computer's differ by 1200 s/);
  });

  it("keeps a change time only for changes made in the session, as the other providers do; blocks from the size", async () => {
    const s3 = new FakeS3();
    s3.touch("home/c/x.txt", "x\n");
    const { root, names, clock } = setUp(s3);
    await names("c");
    const st = async (p: string) => value<{ mtimeNs: bigint; ctimeNs?: bigint; blocks?: bigint }>(root.statAt(p, caller));
    expect((await st("c/x.txt")).ctimeNs).toBeUndefined();
    expect((await st("c/x.txt")).blocks).toBeUndefined();
    expect((await st("c")).ctimeNs).toBeUndefined();
    clock.t += 5000;
    await value(root.setModeAt("c/x.txt", 0o600, caller));
    const after = await st("c/x.txt");
    expect(after.ctimeNs).toBe(BigInt(clock.t) * 1_000_000n);
    expect(after.ctimeNs).not.toBe(after.mtimeNs);
  });

  it("refuses unused DeleteObjects gracefully: deletes go one by one", async () => {
    const s3 = new FakeS3();
    s3.multiDelete = false;
    s3.touch("home/g/1", "1");
    s3.touch("home/g/2", "2");
    const b = new S3Bucket(s3.fetch, async () => settingsOf(), async () => {});
    await b.remove("/g", null);
    expect([...s3.objects.keys()]).toEqual([]);
  });
});

describe("Test", () => {
  it("finds whether writes may be conditional, and says what is wrong", async () => {
    const s3 = new FakeS3();
    expect(await probeBucket(s3.fetch, settingsOf())).toMatchObject({ ok: true, conditional: true, ifMatch: true, ifNoneMatch: true });
    s3.conditional = "refuse";
    const refused = await probeBucket(s3.fetch, settingsOf());
    expect(refused).toMatchObject({ ok: true, conditional: false, ifMatch: false, ifNoneMatch: false });
    expect(refused.report).toMatch(/Conditional writes: no/);
    s3.conditional = "ignore";
    expect(await probeBucket(s3.fetch, settingsOf())).toMatchObject({ ok: true, conditional: false, ifMatch: false, ifNoneMatch: false });
    // (One honoured, the other passed over: each found apart.)
    s3.conditional = "ignore-match";
    const half = await probeBucket(s3.fetch, settingsOf());
    expect(half).toMatchObject({ ok: true, conditional: false, ifMatch: false, ifNoneMatch: true });
    expect(half.report).toMatch(/If-None-Match only.*ignores If-Match/);
    s3.conditional = "yes";
    // (This site's own address is never an endpoint.)
    expect((await probeBucket(s3.fetch, settingsOf(), Date.now, [at])).report).toMatch(/not this site's own/);
    expect([...s3.objects.keys()]).toEqual([]);
    expect((await probeBucket(s3.fetch, settingsOf({ secret: "nope" }))).report).toMatch(/key is not accepted \(SignatureDoesNotMatch\)/);
    expect((await probeBucket(s3.fetch, settingsOf({ keyId: "AKIDOTHER" }))).report).toMatch(/InvalidAccessKeyId/);
    expect((await probeBucket(s3.fetch, settingsOf({ bucket: "other-bucket" }))).report).toMatch(/no bucket named other-bucket/);
    const noCors = await probeBucket(() => Promise.reject(new TypeError("Failed to fetch")), settingsOf());
    expect(noCors.report).toMatch(/endpoint or the region is not the bucket's.*does not allow this site: add the CORS rule/);
    s3.capped = true;
    expect((await probeBucket(s3.fetch, settingsOf())).report).toMatch(/over its limit for today/);
  });
});

describe("what the review found", () => {
  it("the stand-in's own signer gives AWS's examples (get-vanilla, and the S3 documentation's GET test.txt)", () => {
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(sigV4Of({ method: "GET", rawPath: "/", rawQuery: "", headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" }, signed: ["host", "x-amz-date"], payloadHash: empty, date: "20150830T123600Z", region: "us-east-1", service: "service", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }))
      .toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(sigV4Of({ method: "GET", rawPath: "/test.txt", rawQuery: "", headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": empty, "x-amz-date": "20130524T000000Z" }, signed: ["host", "range", "x-amz-content-sha256", "x-amz-date"], payloadHash: empty, date: "20130524T000000Z", region: "us-east-1", service: "s3", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }))
      .toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("keys with spaces, +, %, Unicode and ~ are signed as AWS reads them; keys with // are passed over; names differing in case show once; nothing cached or credentialed", async () => {
    const s3 = new FakeS3();
    const inits: RequestInit[] = [];
    const { write, read, names, saved, root } = setUp(s3, settingsOf({ prefix: "my home+%" }), null, (url, init) => { inits.push(init ?? {}); return s3.fetch(url, init); });
    s3.touch("my home+%/odd/x//y.txt", "hidden\n");
    s3.touch("my home+%/odd/Case.txt", "one\n");
    s3.touch("my home+%/odd/case.txt", "two\n");
    await write("odd/a b+c%d é~日本.txt", "odd\n");
    await saved();
    expect(s3.text("my home+%/odd/a b+c%d é~日本.txt")).toBe("odd\n");
    const listed = await names("odd");
    expect(listed.filter((n) => n.toLowerCase() === "case.txt")).toHaveLength(1);
    expect(listed).toContain("a b+c%d é~日本.txt");
    expect(listed.some((n) => n === "" || n === "y.txt")).toBe(false);
    expect(await read("odd/a b+c%d é~日本.txt")).toBe("odd\n");
    await value(root.unlinkAt("odd/a b+c%d é~日本.txt", caller));
    await saved();
    expect(s3.objects.has("my home+%/odd/a b+c%d é~日本.txt")).toBe(false);
    expect(s3.text("my home+%/odd/x//y.txt")).toBe("hidden\n");
    expect(inits.length).toBeGreaterThan(3);
    for (const i of inits) expect(i).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "manual" });
  });

  it("D1: an update of a file deleted elsewhere is saved again as a new file, kept in the browser or not, never dropped", async () => {
    const s3 = new FakeS3();
    s3.touch("home/doc.txt", "one\n");
    const a = setUp(s3);
    expect(await a.read("doc.txt")).toBe("one\n");
    s3.removeElsewhere("home/doc.txt");
    await a.write("doc.txt", "changed here\n");
    await a.saved();
    expect(s3.text("home/doc.txt")).toBe("changed here\n");
    expect(a.tree.takeFailures()).toEqual([]);
    expect([...s3.objects.keys()].some((k) => k.includes("conflict"))).toBe(false);
    // Kept in the browser over a cap, deleted elsewhere meanwhile, sent after a reload.
    s3.touch("home/doc.txt", "two\n");
    const cache = memoryCache();
    const first = setUp(s3, settingsOf(), cache);
    expect(await first.read("doc.txt")).toBe("two\n");
    s3.capped = true;
    await first.write("doc.txt", "kept here\n");
    expect(await until(() => (first.said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept === true, first.clock, 400)).toBe(true);
    first.tree.close();
    s3.removeElsewhere("home/doc.txt");
    s3.capped = false;
    const again = setUp(s3, settingsOf(), cache);
    again.clock.t = first.clock.t + 61 * 60_000;
    expect(await again.read("doc.txt")).toBe("kept here\n");
    expect(await until(() => again.tree.pending === 0, again.clock, 1000)).toBe(true);
    expect(s3.text("home/doc.txt")).toBe("kept here\n");
    expect(again.tree.takeFailures()).toEqual([]);
    expect(await until(() => !cache.waiting.has("s3:test"))).toBe(true);
  });

  it("D2: a bucket without conditional writes over its cap (a HEAD refused with no body): the save is kept and sent later, never dropped as no permission", async () => {
    const s3 = new FakeS3();
    s3.conditional = "refuse";
    s3.touch("home/doc.txt", "one\n");
    const cache = memoryCache();
    const { write, read, tree, said, clock } = setUp(s3, settingsOf({ conditional: false }), cache);
    expect(await read("doc.txt")).toBe("one\n");
    // (Its reads capped alone: the look before the write is a listing, and the save goes.)
    s3.cappedMethods = new Set(["HEAD"]);
    await write("doc.txt", "two\n");
    expect(await until(() => s3.text("home/doc.txt") === "two\n", clock, 400)).toBe(true);
    // Capped for everything: held and kept, with the cap's own words.
    s3.capped = true;
    await write("doc.txt", "three\n");
    expect(await until(() => (said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept === true, clock, 400)).toBe(true);
    expect((said.filter((m) => m.op === "saving").at(-1) as { held?: string }).held).toMatch(/Transaction cap exceeded/);
    expect(tree.takeFailures()).toEqual([]);
    expect(cache.waiting.get("s3:test")?.files.map((f) => f[0])).toEqual(["/doc.txt"]);
    s3.capped = false;
    s3.cappedMethods.clear();
    clock.t += 61 * 60_000;
    void tree.flush();
    expect(await until(() => tree.pending === 0, clock, 1000)).toBe(true);
    expect(s3.text("home/doc.txt")).toBe("three\n");
  });

  it("D3: a bucket that passes over If-Match: with what Test found, an update looks first and keeps a change made elsewhere", async () => {
    const s3 = new FakeS3();
    s3.conditional = "ignore-match";
    const found = await probeBucket(s3.fetch, settingsOf());
    s3.touch("home/doc.txt", "one\n");
    const { write, read, saved } = setUp(s3, settingsOf({ ifMatch: found.ifMatch, ifNoneMatch: found.ifNoneMatch }));
    expect(await read("doc.txt")).toBe("one\n");
    s3.touch("home/doc.txt", "changed elsewhere\n");
    await write("doc.txt", "changed here\n");
    await saved();
    expect(s3.text("home/doc.txt")).toBe("changed elsewhere\n");
    expect(s3.text([...s3.objects.keys()].find((k) => k.includes("(conflict "))!)).toBe("changed here\n");
  });

  it("D4: a folder removed here that holds keys OSSys does not show is kept, with them, and shown again", async () => {
    const s3 = new FakeS3();
    s3.touch("home/f/a.txt", "a\n");
    s3.touch("home/f//hidden.txt", "another tool's\n");
    const { root, names, saved, tree } = setUp(s3);
    expect(await names("f")).toEqual(["a.txt"]);
    await value(root.unlinkAt("f/a.txt", caller));
    await value(root.removeDirAt("f", caller));
    await saved();
    expect(s3.text("home/f//hidden.txt")).toBe("another tool's\n");
    expect(s3.objects.has("home/f/a.txt")).toBe(false);
    expect(tree.takeFailures().join("\n")).toMatch(/\/f: not deleted .*OSSys does not show/);
    expect(await names()).toContain("f");
  });

  it("D5: the browser's store forgets an account's contents and listing on Disconnect, never what waits; two folders of a bucket never share a directory", async () => {
    // (A stand-in for the browser's private storage: directories and files in memory, as OPFS's handles give them.)
    type Dir = { kind: "directory"; entries: Map<string, Dir | { kind: "file"; data: Uint8Array }> };
    const dirOf = (d: Dir): unknown => ({
      kind: "directory",
      getDirectoryHandle: async (name: string, o?: { create?: boolean }) => {
        let e = d.entries.get(name);
        if (!e && o?.create) d.entries.set(name, e = { kind: "directory", entries: new Map() });
        if (e?.kind !== "directory") throw new DOMException("not found", "NotFoundError");
        return dirOf(e);
      },
      getFileHandle: async (name: string, o?: { create?: boolean }) => {
        let e = d.entries.get(name);
        if (!e && o?.create) d.entries.set(name, e = { kind: "file", data: new Uint8Array(0) });
        if (e?.kind !== "file") throw new DOMException("not found", "NotFoundError");
        const f = e;
        return { createWritable: async () => { let held = new Uint8Array(0); return { write: async (x: Uint8Array | string) => { held = typeof x === "string" ? utf8.encode(x) : x.slice(); }, close: async () => { f.data = held; } }; }, getFile: async () => ({ arrayBuffer: async () => f.data.slice().buffer }) };
      },
      removeEntry: async (name: string) => { if (!d.entries.delete(name)) throw new DOMException("not found", "NotFoundError"); },
      keys: async function* () { yield* [...d.entries.keys()]; },
    });
    const top: Dir = { kind: "directory", entries: new Map() };
    const was = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { storage: { getDirectory: async () => dirOf(top) } }, configurable: true });
    try {
      const store = (await opfsCache())!;
      await store.saveTree("s3:h/b/a/b", { cursor: "s3", entries: [] });
      await store.put("s3:h/b/a/b", "tag", utf8.encode("kept by content"));
      await store.putWaiting!("s3:h/b/a/b", "n1", utf8.encode("waits"));
      await store.saveWaiting!("s3:h/b/a/b", { at: 0, why: "", files: [["/x", null, 0, 0o644, "n1", 5]], folders: [], deletes: [] });
      // (Another folder of the same bucket whose name the old naming made the same.)
      expect(await store.loadTree("s3:h/b/a_b")).toBeNull();
      await store.forget("s3:h/b/a/b");
      expect(await store.loadTree("s3:h/b/a/b")).toBeNull();
      expect(await store.get("s3:h/b/a/b", "tag")).toBeNull();
      expect((await store.loadWaiting!("s3:h/b/a/b"))?.files.map((f) => f[0])).toEqual(["/x"]);
      expect(new TextDecoder().decode((await store.getWaiting!("s3:h/b/a/b", "n1"))!)).toBe("waits");
    } finally {
      if (was) Object.defineProperty(globalThis, "navigator", was); else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("D5: Disconnect keeps the changes kept in this browser, even when they cannot be written again; a tree never started leaves them unread", async () => {
    const s3 = new FakeS3();
    const cache = memoryCache();
    const first = setUp(s3, settingsOf(), cache);
    await first.names();
    s3.capped = true;
    await first.write("held.txt", "held\n");
    expect(await until(() => (first.said.filter((m) => m.op === "saving").at(-1) as { kept?: boolean }).kept === true, first.clock, 400)).toBe(true);
    cache.full = true;
    await first.tree.forget();
    cache.full = false;
    expect(cache.waiting.get("s3:test")?.files.map((f) => f[0])).toEqual(["/held.txt"]);
    expect(cache.kept.size).toBe(1);
    // (Never started: disconnected unread, and nothing of what waits goes.)
    const idle = setUp(s3, settingsOf(), cache);
    await idle.tree.forget();
    expect(cache.kept.size).toBe(1);
    s3.capped = false;
    const again = setUp(s3, settingsOf(), cache);
    again.clock.t = first.clock.t + 61 * 60_000;
    expect(await again.read("held.txt")).toBe("held\n");
    expect(await until(() => s3.text("home/held.txt") === "held\n", again.clock, 1000)).toBe(true);
  });

  it("D6: kept changes that have lost their place go beside under a conflict name; bytes shorter than kept stay kept, never deleted", async () => {
    const s3 = new FakeS3();
    s3.touch("home/d", "a file now\n");
    const cache = memoryCache();
    const t0 = Date.now();
    cache.trees.set("s3:test", { cursor: "s3", entries: [["/d", "file", s3.objects.get("home/d")!.etag, s3.objects.get("home/d")!.etag, 11, t0]] });
    cache.waiting.set("s3:test", { at: t0, why: "", files: [["/d/x.txt", null, t0, 0o644, "n1", 4], ["/short.txt", null, t0, 0o644, "n2", 10]], folders: [], deletes: [] });
    cache.kept.set("n1", utf8.encode("abc\n"));
    cache.kept.set("n2", utf8.encode("abc"));
    const { names, saved, logged } = setUp(s3, settingsOf(), cache);
    expect((await names()).some((n) => /^x \(conflict \d{4}-\d\d-\d\d\)\.txt$/.test(n))).toBe(true);
    await saved();
    expect(s3.text([...s3.objects.keys()].find((k) => /^home\/x \(conflict /.test(k))!)).toBe("abc\n");
    expect(s3.text("home/d")).toBe("a file now\n");
    expect(logged.join("\n")).toMatch(/short\.txt: .* shorter than it was \(3 of 10 bytes\).*kept in this browser's storage as n2/);
    expect(await until(() => cache.waiting.get("s3:test")?.files.length === 1)).toBe(true);
    expect(cache.kept.get("n2")).toBeDefined();
  });

  it("W1: a directory's listing that crosses a save neither loses the file just saved nor shows it as it was", async () => {
    const s3 = new FakeS3();
    s3.touch("home/d/old.txt", "old\n");
    let hold: Promise<void> | null = null;
    let release = () => {};
    const { write, read, names, saved, later, root } = setUp(s3, settingsOf(), null, async (url, init) => {
      const answer = await s3.fetch(url, init);
      if (hold && /prefix=home%2Fd%2F(&|$)/.test(url)) await hold;
      return answer;
    });
    expect(await names("d")).toEqual(["old.txt"]);
    await write("d/new.txt", "new\n");
    await write("d/old.txt", "changed\n");
    // The directory listed (its answer made now, before the saves), and held while the saves would go.
    later();
    hold = new Promise((done) => { release = done; });
    const listing = names("d");
    await settle(800);
    release();
    hold = null;
    expect(await listing).toEqual(["new.txt", "old.txt"]);
    await saved();
    expect(s3.text("home/d/new.txt")).toBe("new\n");
    expect(s3.text("home/d/old.txt")).toBe("changed\n");
    later();
    expect(await names("d")).toEqual(["new.txt", "old.txt"]);
    expect(await read("d/old.txt")).toBe("changed\n");
    expect([...s3.objects.keys()].some((k) => k.includes("conflict"))).toBe(false);
    expect(await errorOf(root.openAt("d/new.txt", F.read, 0, caller))).toBe("ok");
  });

  it("a copy answered 200 with an error in its body is tried again, and nothing is lost", async () => {
    const s3 = new FakeS3();
    s3.touch("home/a.txt", "a\n");
    const { root, names } = setUp(s3);
    await names();
    s3.copyErrors = 1;
    expect(await errorOf(root.renameAt("a.txt", "b.txt", caller))).toBe("again");
    expect(s3.text("home/a.txt")).toBe("a\n");
    expect(await errorOf(root.renameAt("a.txt", "b.txt", caller))).toBe("ok");
    expect(s3.text("home/b.txt")).toBe("a\n");
    expect(s3.objects.has("home/a.txt")).toBe(false);
  });
});
