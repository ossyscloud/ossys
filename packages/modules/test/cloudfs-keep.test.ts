// Changes the storage cannot take now, kept in this browser and sent later (ADR 0102), for Dropbox, Google Drive and
// OneDrive, where Configure's choice turns it on: each provider's "try later" answers taken as waiting can cure (a rate
// limit, full, a server's error), never a permission; and Dropbox with the choice on takes writes offline and sends
// them when it is back, while with it off it is read-only offline, as before. (The journal itself: cloudfs-s3.test.ts.)
import { CloudError, DROPBOX, Dropbox, GoogleDrive, OneDrive, FsOpenFlags as F, type Caller, type CloudProvider, type FsDescriptorImpl } from "@ossys/abi";
import { afterEach, describe, expect, it } from "vitest";
import { CloudDir, CloudTree, curable, type CloudCache, type SavedTree, type Waiting } from "../src/cloudfs.ts";
import { FakeDropbox } from "./fake-dropbox.ts";

const caller: Caller = { id: 7, kind: "process", name: "sh", onInterrupt: () => () => {} };
const value = async <T>(r: unknown): Promise<T> => { const x = await (r as Promise<{ ok: boolean; value?: T; error?: string }>); if (!x.ok) throw new Error(x.error); return x.value as T; };
const errorOf = async (r: unknown) => { const x = await (r as Promise<{ ok: boolean; error?: string }>); return x.ok ? "ok" : x.error; };
const settle = (ms = 10) => new Promise((done) => setTimeout(done, ms));

const made: CloudTree[] = [];
afterEach(() => { for (const t of made.splice(0)) t.close(); });

/** Every request answered so: `status` and a JSON body. */
const answering = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const ends = { authorize: "https://cloud.test/authorize", api: "https://cloud.test", token: "https://cloud.test/token" };

async function refusal(p: CloudProvider): Promise<CloudError> {
  try { await p.upload("/a.txt", new Uint8Array([1]), "add", 0); } catch (e) { if (e instanceof CloudError) return e; throw e; }
  throw new Error("not refused");
}
const token = async () => "t";
const none = async () => {};

describe("each provider's answers to try later", () => {
  it("Dropbox: 429 and 503 busy, path/insufficient_space full; a permission is not cured", async () => {
    const d = (status: number, body: unknown) => new Dropbox(answering(status, body), { ...DROPBOX, api: "https://api.test", content: "https://content.test" }, token, none);
    expect(curable(await refusal(d(429, { error_summary: "too_many_requests/.." })), "Dropbox").kind).toBe("busy");
    expect(curable(await refusal(d(503, {})), "Dropbox").kind).toBe("busy");
    const full = curable(await refusal(d(409, { error_summary: "path/insufficient_space/..", error: { ".tag": "path" } })), "Dropbox");
    expect([full.kind, full.summary]).toEqual(["busy", expect.stringMatching(/^over_limit: Dropbox is full/)]);
    expect(curable(await refusal(d(409, { error_summary: "path/no_write_permission/.." })), "Dropbox").kind).toBe("call");
  });

  it("Google Drive: 403 rateLimitExceeded busy, storageQuotaExceeded full, 500 after its tries busy; 403 forbidden is not cured", async () => {
    const g = (status: number, reason: string) => new GoogleDrive(answering(status, { error: { code: status, message: reason, errors: [{ reason }] } }), ends, token, none);
    expect(curable(await refusal(g(403, "userRateLimitExceeded")), "Google Drive").kind).toBe("busy");
    expect(curable(await refusal(g(403, "storageQuotaExceeded")), "Google Drive").summary).toMatch(/^over_limit: Google Drive is full/);
    expect(curable(await refusal(g(500, "backendError")), "Google Drive").kind).toBe("busy");
    expect(curable(await refusal(g(403, "forbidden")), "Google Drive").kind).toBe("call");
  });

  it("OneDrive: 429 busy, 507 quotaLimitReached full; 403 accessDenied is not cured", async () => {
    const o = (status: number, code: string) => new OneDrive(answering(status, { error: { code, message: code } }), { ...ends, api: "https://cloud.test/v1.0" }, token, none);
    expect(curable(await refusal(o(429, "activityLimitReached")), "OneDrive").kind).toBe("busy");
    expect(curable(await refusal(o(507, "quotaLimitReached")), "OneDrive").summary).toMatch(/^over_limit: OneDrive is full/);
    expect(curable(await refusal(o(403, "accessDenied")), "OneDrive").kind).toBe("call");
  });
});

function memoryCache(): CloudCache & { waiting: Map<string, Waiting> } {
  const trees = new Map<string, SavedTree>(), blobs = new Map<string, Uint8Array>(), waiting = new Map<string, Waiting>(), kept = new Map<string, Uint8Array>();
  return {
    waiting,
    loadTree: async (a) => trees.get(a) ?? null,
    saveTree: async (a, t) => { trees.set(a, structuredClone(t)); },
    get: async (_a, h) => blobs.get(h) ?? null,
    put: async (_a, h, d) => { blobs.set(h, d); },
    keep: async () => {},
    forget: async (a) => { trees.delete(a); },
    loadWaiting: async (a) => structuredClone(waiting.get(a) ?? null),
    getWaiting: async (_a, n) => kept.get(n) ?? null,
    putWaiting: async (_a, n, d) => { kept.set(n, d.slice()); },
    saveWaiting: async (a, w) => { if (w) waiting.set(a, structuredClone(w)); else waiting.delete(a); },
  };
}

function setUp(dropbox: FakeDropbox, keeps: boolean) {
  const clock = { t: 1_000_000 };
  const endpoints = { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
  const cache = memoryCache();
  const tree: CloudTree = new CloudTree({
    fetch: dropbox.fetch, cache, log: () => {}, now: () => clock.t, sleep: async () => {}, keeps: () => keeps,
    post: (m) => { if (m.op === "token-please") queueMicrotask(() => tree.receive({ op: "token", token: "good-token", account: "dbid:fake", name: "Ann", endpoints })); },
  });
  made.push(tree);
  const root: FsDescriptorImpl = new CloudDir(tree, tree.root);
  const write = async (path: string, text: string) => {
    const f = await value<FsDescriptorImpl>(root.openAt(path, F.write | F.create | F.truncate, 0o644, caller));
    await value(f.write(new TextEncoder().encode(text), caller));
    await f.drop?.();
  };
  return { tree, root, clock, cache, write };
}

describe("Dropbox with the choice made", () => {
  it("off: read-only offline, as before; on: a write offline is taken, kept in this browser, and sent when it is back", async () => {
    const off = new FakeDropbox();
    off.touch("/here.txt", "here");
    const a = setUp(off, false);
    await value(a.root.readDir(caller));
    off.down = true;
    // (Twice: the first may join a look the longpoll started before the network went.)
    for (let i = 0; i < 3 && a.tree.state !== "offline"; i++) { a.clock.t += 300_000; await a.root.openAt("here.txt", F.read, 0, caller); await settle(); }
    expect(a.tree.state).toBe("offline");
    expect(await errorOf(a.root.openAt("x.txt", F.write | F.create, 0o644, caller))).toBe("rofs");

    const dropbox = new FakeDropbox();
    dropbox.touch("/here.txt", "here");
    const b = setUp(dropbox, true);
    await value(b.root.readDir(caller));
    dropbox.down = true;
    for (let i = 0; i < 3 && b.tree.state !== "offline"; i++) { b.clock.t += 300_000; await b.root.openAt("here.txt", F.read, 0, caller); await settle(); }
    expect(b.tree.state).toBe("offline");
    await b.write("offline.txt", "written offline\n");
    for (let i = 0; i < 100 && !b.cache.waiting.has("dbid:fake"); i++) await settle();
    expect(b.cache.waiting.get("dbid:fake")?.files.map((f) => f[0])).toEqual(["/offline.txt"]);
    dropbox.down = false;
    const told = await b.tree.syncNow();
    expect(told).toMatch(/^Sent 1 change\. Nothing waits\./);
    expect(dropbox.text("/offline.txt")).toBe("written offline\n");
    for (let i = 0; i < 100 && b.cache.waiting.has("dbid:fake"); i++) await settle();
    expect(b.cache.waiting.has("dbid:fake")).toBe(false);
  });

  it("Discard waiting changes: what waits is dropped, in the page and in this browser's storage, and the files are the provider's again", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/here.txt", "here");
    const t = setUp(dropbox, true);
    await value(t.root.readDir(caller));
    dropbox.down = true;
    for (let i = 0; i < 3 && t.tree.state !== "offline"; i++) { t.clock.t += 300_000; await t.root.openAt("here.txt", F.read, 0, caller); await settle(); }
    await t.write("new.txt", "made here\n");
    await t.write("here.txt", "changed here\n");
    for (let i = 0; i < 100 && t.cache.waiting.get("dbid:fake")?.files.length !== 2; i++) await settle();
    expect(t.tree.waitingList()).toMatch(/\/here\.txt\tchanged/);
    dropbox.down = false;
    expect(await t.tree.discardWaiting()).toMatch(/^Discarded 2 changes\. Brought up to date with Dropbox\.$/);
    expect(t.tree.waitingList()).toBe("");
    expect(t.cache.waiting.has("dbid:fake")).toBe(false);
    expect(await errorOf(t.root.openAt("new.txt", F.read, 0, caller))).toBe("noent");
    const f = await value<FsDescriptorImpl>(t.root.openAt("here.txt", F.read, 0, caller));
    expect(new TextDecoder().decode(await value<Uint8Array>(f.read(100, caller)))).toBe("here");
    expect(dropbox.text("/new.txt")).toBeUndefined();
  });
});
