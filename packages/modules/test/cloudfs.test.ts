// CloudFS against a stand-in for Dropbox: /home as the app folder, brought up to date before use,
// saved behind on close, conflicts kept beside, offline read-only from the copy kept here, a token renewed when
// Dropbox refuses it, a second visit that asks only for what changed, fsync waiting for the save, changes made
// elsewhere told as they happen (longpoll), Disconnect forgetting what the browser kept, and deletes made here at once
// and in Dropbox behind, combined, never losing or bringing back a file.
import { DROPBOX, spaceOf, FsChangeKinds as K, FsOpenFlags as F, type Caller, type Client, type CloudFilesPort, type FromCloudFs, type FsChange, type FsCloud, type FsDescriptorImpl, type FsFileswitch, type FsFsStat, type ToCloudFs } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import { afterEach, describe, expect, it } from "vitest";
import cloudfs, { CloudDir, CloudTree, FRESH_MS, POLL_MS, SPACE_FRESH_MS, type CloudCache, type SavedTree } from "../src/cloudfs.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import { FakeDropbox } from "./fake-dropbox.ts";
import { FakeGDrive, FakeOneDrive } from "./fake-clouds.ts";
import { IdIndex } from "@ossys/abi";

const caller: Caller = { id: 7, kind: "process", name: "sh", onInterrupt: () => () => {} };
const utf8 = new TextEncoder();
const value = async <T>(r: unknown): Promise<T> => { const x = await (r as Promise<{ ok: boolean; value?: T; error?: string }>); if (!x.ok) throw new Error(x.error); return x.value as T; };
const errorOf = async (r: unknown) => { const x = await (r as Promise<{ ok: boolean; error?: string }>); return x.ok ? "ok" : x.error; };

const made: CloudTree[] = [];
afterEach(() => { for (const t of made.splice(0)) t.close(); });

/**
 * A tree on `dropbox` (or a stand-in for another provider: `provider`, its endpoints), with a clock the test moves, a
 * page that hands out tokens, and (optionally) a cache in memory.
 */
function setUp(dropbox: { fetch: FakeDropbox["fetch"] }, cache: CloudCache | null = null, provider?: string, pollMs?: number) {
  const clock = { t: 1_000_000 };
  const said: FromCloudFs[] = [];
  let token = "good-token";
  const endpoints = provider ? { authorize: "https://cloud.test/authorize", api: provider === "onedrive" ? "https://cloud.test/v1.0" : "https://cloud.test", token: "https://cloud.test/token" }
    : { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
  const tree: CloudTree = new CloudTree({
    fetch: dropbox.fetch, cache, log: () => {}, now: () => clock.t, sleep: async () => {}, ...(pollMs ? { pollMs } : {}),
    post: (m) => {
      said.push(m);
      // The page: a token when asked (a fresh one if the last was refused).
      if (m.op === "token-please") queueMicrotask(async () => {
        if (m.stale) token = (await (await dropbox.fetch(provider ? endpoints.token! : `${endpoints.api}/oauth2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: "x" }) })).json() as { access_token: string }).access_token;
        tree.receive({ op: "token", token, account: "dbid:fake", name: "Ann", endpoints, ...(provider ? { provider } : {}) });
      });
    },
  });
  made.push(tree);
  const root: FsDescriptorImpl = new CloudDir(tree, tree.root);
  const write = async (path: string, data: string, flags = F.write | F.create | F.truncate) => {
    const f = await value<FsDescriptorImpl>(root.openAt(path, flags, 0o644, caller));
    await value(f.write(utf8.encode(data), caller));
    await f.drop?.();
  };
  const read = async (path: string) => {
    const f = await value<FsDescriptorImpl>(root.openAt(path, F.read, 0, caller));
    const pieces = new TextDecoder();
    let out = "";
    for (;;) { const piece = await value<Uint8Array>(f.read(1 << 20, caller)); if (!piece.length) break; out += pieces.decode(piece, { stream: true }); }
    await f.drop?.();
    return out + pieces.decode();
  };
  const names = async (path = ".") => (await value<{ name: string }[]>((await value<FsDescriptorImpl>(root.openAt(path, F.read | F.directory, 0, caller))).readDir(caller))).map((e) => e.name).sort();
  const later = () => { clock.t += FRESH_MS + 1; };
  const rm = (path: string) => value(root.unlinkAt(path, caller));
  const rmdir = (path: string) => value(root.removeDirAt(path, caller));
  const deletes = () => (dropbox as FakeDropbox).calls.filter((c) => c.startsWith("files/delete"));
  return { tree, root, clock, said, write, read, names, later, rm, rmdir, deletes };
}

/** A cache in memory, as OPFS keeps one. */
function memoryCache(): CloudCache & { trees: Map<string, SavedTree>; blobs: Map<string, Uint8Array> } {
  const trees = new Map<string, SavedTree>(), blobs = new Map<string, Uint8Array>();
  return {
    trees, blobs,
    loadTree: async (a) => trees.get(a) ?? null,
    saveTree: async (a, t) => { trees.set(a, structuredClone(t)); },
    get: async (_a, h) => blobs.get(h) ?? null,
    put: async (_a, h, d) => { blobs.set(h, d); },
    keep: async (_a, hs) => { for (const h of [...blobs.keys()]) if (!hs.has(h)) blobs.delete(h); },
    forget: async (a) => { trees.delete(a); blobs.clear(); },
  };
}

describe("CloudFS", () => {
  it("lists the app folder, reads, and saves a file behind its closing", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/Notes/plan.txt", "from elsewhere");
    const { tree, root, write, read, names } = setUp(dropbox);
    expect(await names()).toEqual(["Notes"]);
    // Names are found in any case, and kept as Dropbox has them.
    expect(await read("notes/PLAN.txt")).toBe("from elsewhere");
    await write("Notes/new.txt", "written here");
    expect(dropbox.text("/Notes/new.txt")).toBeUndefined(); // (not yet: saved behind)
    expect(tree.pending).toBe(1);
    expect(await tree.flush()).toBe(0);
    expect(dropbox.text("/Notes/new.txt")).toBe("written here");
    // An empty directory made here is made there; Dropbox's ignored names are refused.
    await value(root.createDirAt("Empty", 0o755, caller));
    await tree.flush();
    expect(dropbox.folders.has("/empty")).toBe(true);
    expect(await errorOf(root.openAt("desktop.ini", F.write | F.create, 0o644, caller))).toBe("inval");
  });

  it("is brought up to date before use, and renames a file never saved without saving it twice", async () => {
    const dropbox = new FakeDropbox();
    const { tree, write, read, names, later } = setUp(dropbox);
    tree.close(); // (no longpoll: the look every FRESH_MS is what brings changes)
    await write("index", "one");
    await tree.flush();
    // A lock file written and put in place at once (as git does) goes up once, over the old file.
    await write("index.lock", "two");
    await value(new CloudDir(tree, tree.root).renameAt("index.lock", "index"));
    await tree.flush();
    expect(dropbox.calls.filter((c) => c === "files/upload")).toHaveLength(2);
    expect(dropbox.text("/index")).toBe("two");
    expect(dropbox.files.has("/index.lock")).toBe(false);
    // A change elsewhere is seen once the listing is more than FRESH_MS old (or sooner, when the longpoll hears of it).
    dropbox.touch("/index", "three");
    dropbox.touch("/other.txt", "new");
    later();
    expect(await read("index")).toBe("three");
    expect(await names()).toEqual(["index", "other.txt"]);
    dropbox.removeElsewhere("/other.txt");
    later();
    expect(await names()).toEqual(["index"]);
  });

  it("keeps a change made here beside one made elsewhere meanwhile", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/doc.txt", "base");
    const { tree, write, names, later } = setUp(dropbox);
    expect(await names()).toEqual(["doc.txt"]);
    dropbox.touch("/doc.txt", "theirs");
    await write("doc.txt", "mine");
    await tree.flush();
    expect(dropbox.text("/doc.txt")).toBe("theirs");
    const copy = [...dropbox.files.values()].find((f) => f.path.includes("(conflict "))!;
    expect(new TextDecoder().decode(copy.data)).toBe("mine");
    expect(tree.takeFailures()[0]).toMatch(/changed elsewhere/);
    later();
    expect((await names()).length).toBe(2);
  });

  it("asks the page for a new token when Dropbox refuses one, and is read-only offline", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/a.txt", "a");
    const { tree, said, write, read, later, root } = setUp(dropbox);
    expect(await read("a.txt")).toBe("a");
    dropbox.expire();
    later();
    await write("b.txt", "b");
    await tree.flush();
    expect(said.some((m) => m.op === "token-please" && m.stale === "good-token")).toBe(true);
    expect(dropbox.text("/b.txt")).toBe("b");
    // Offline: what was listed (and read) is still there; nothing may be changed.
    dropbox.down = true;
    later();
    expect(await read("a.txt")).toBe("a");
    // (Once more: the first may have joined a look the longpoll started before the network went.)
    later();
    expect(await read("a.txt")).toBe("a");
    expect(tree.state).toBe("offline");
    expect(said.some((m) => m.op === "state" && m.state === "offline")).toBe(true);
    expect(await errorOf(root.openAt("c.txt", F.write | F.create, 0o644, caller))).toBe("rofs");
  });

  it("starts a second visit from the listing kept here, asking only for what changed", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/kept.txt", "kept");
    const cache = memoryCache();
    const first = setUp(dropbox, cache);
    expect(await first.read("kept.txt")).toBe("kept");
    await new Promise((done) => setTimeout(done, 2100)); // (the listing is kept two seconds after it changes)
    expect(cache.trees.get("dbid:fake")?.entries.length).toBe(1);
    dropbox.calls.length = 0;
    dropbox.touch("/new.txt", "new");
    first.tree.close();
    const second = setUp(dropbox, cache);
    expect(await second.names()).toEqual(["kept.txt", "new.txt"]);
    // Read from the copy kept here (the listing names that very content), with no download.
    expect(await second.read("kept.txt")).toBe("kept");
    expect(dropbox.calls).toEqual(["files/list_folder/continue"]);
  });

  it("fsync waits for the save, even while the file is open; Disconnect forgets what was kept here", async () => {
    const dropbox = new FakeDropbox();
    const cache = memoryCache();
    const { tree, root, clock, write, read } = setUp(dropbox, cache);
    const f = await value<FsDescriptorImpl>(root.openAt("log.txt", F.write | F.create, 0o644, caller));
    await value(f.write(utf8.encode("line"), caller));
    await value(f.sync!(false, caller));
    expect(dropbox.text("/log.txt")).toBe("line");
    // Dropbox unreachable: fsync says so (EIO in the POSIX layer) rather than waiting.
    dropbox.down = true;
    await value(f.write(utf8.encode(" two"), caller));
    expect(await errorOf(f.sync!(false, caller))).toBe("io");
    dropbox.down = false;
    await f.drop?.();
    clock.t += 10_001; // (offline, Dropbox is asked again after ten seconds)
    await write("kept.txt", "kept");
    await tree.flush();
    expect(await read("kept.txt")).toBe("kept");
    await new Promise((done) => setTimeout(done, 2100));
    expect(cache.trees.has("dbid:fake") && cache.blobs.size > 0).toBe(true);
    await tree.forget();
    expect(cache.trees.size + cache.blobs.size).toBe(0);
  });

  it("hears of a change made elsewhere without being asked, and tells the watches", async () => {
    const dropbox = new FakeDropbox();
    const { root, names } = setUp(dropbox);
    expect(await names()).toEqual([]);
    const watch = await value<FsDescriptorImpl>(root.watchAt!("", K.create | K.modify, caller));
    dropbox.touch("/from-phone.txt", "hello");
    // (No call from here, and the test's clock has not moved: only the longpoll can have brought it.)
    const changes = await Promise.race([value<FsChange[]>(watch.takeChanges!(4096, true, caller)), new Promise<FsChange[]>((done) => setTimeout(() => done([]), 3000))]);
    expect(changes.map((c) => c.name)).toContain("from-phone.txt");
    expect(await names()).toEqual(["from-phone.txt"]);
    expect(dropbox.polls).toBeGreaterThan(0);
  });
  it("reports Dropbox's space (a team's shared space and a member's own limit too), kept a minute and asked again behind", async () => {
    const GiB = 2 ** 30, block = 4096n;
    const dropbox = new FakeDropbox();
    dropbox.touch("/a.txt", "x".repeat(10_000));
    const { root, clock, names } = setUp(dropbox);
    const space = async () => { const s = await value<FsFsStat>(root.statFs!(caller)); return { size: s.blocks * block, free: s.free * block }; };
    const asked = () => dropbox.calls.filter((c) => c === "users/get_space_usage").length;
    await names();
    // The first asks Dropbox (and waits for it): the allocation, and what is left of it.
    expect(await space()).toEqual({ size: 2n * BigInt(GiB), free: BigInt(Math.floor((2 * GiB - 10_000) / 4096)) * block });
    // Kept for a minute: no new question.
    dropbox.allocation = { ".tag": "individual", allocated: 4 * GiB };
    expect((await space()).size).toBe(2n * BigInt(GiB));
    expect(asked()).toBe(1);
    // Older than that: the last figures at once, and Dropbox asked behind.
    clock.t += SPACE_FRESH_MS;
    expect((await space()).size).toBe(2n * BigInt(GiB));
    await new Promise((done) => setTimeout(done, 20));
    expect(asked()).toBe(2);
    expect((await space()).size).toBe(4n * BigInt(GiB));
    // Offline: the last figures.
    dropbox.down = true;
    clock.t += SPACE_FRESH_MS;
    expect((await space()).size).toBe(4n * BigInt(GiB));
    await new Promise((done) => setTimeout(done, 20));
    expect((await space()).size).toBe(4n * BigInt(GiB));

    // A team: the shared space left; a member's own limit that stops syncing holds them to what is left of it, one that
    // only warns does not; an allocation Dropbox does not say is not known (size 0, which df and Free... show as such).
    const team = { ".tag": "team", used: 10 * GiB, allocated: 15 * GiB, user_within_team_space_allocated: 3 * GiB, user_within_team_space_used_cached: GiB };
    expect(spaceOf({ used: GiB, allocation: { ...team, user_within_team_space_limit_type: { ".tag": "stop_sync" } } })).toEqual({ used: GiB, free: 2 * GiB, total: 3 * GiB, team: true });
    expect(spaceOf({ used: GiB, allocation: { ...team, user_within_team_space_limit_type: { ".tag": "alert_only" } } })).toEqual({ used: GiB, free: 5 * GiB, total: 6 * GiB, team: true });
    expect(spaceOf({ used: GiB, allocation: { ...team, user_within_team_space_allocated: 0, user_within_team_space_limit_type: { ".tag": "off" } } }).free).toBe(5 * GiB);
    expect(spaceOf({ used: GiB, allocation: { ".tag": "other" } })).toEqual({ used: GiB, free: 0, total: 0, team: false });
    const other = new FakeDropbox();
    other.allocation = { ...team, used: 14 * GiB, user_within_team_space_limit_type: { ".tag": "off" } };
    const t = setUp(other);
    await t.names();
    const s = await value<FsFsStat>(t.root.statFs!(caller));
    expect([s.blocks * block, s.free * block]).toEqual([BigInt(GiB), BigInt(GiB)]);
    // None ever known, offline: unknown.
    const down = new FakeDropbox();
    down.down = true;
    const u = setUp(down);
    await u.names().catch(() => {});
    expect((await value<FsFsStat>(u.root.statFs!(caller))).blocks).toBe(0n);
  });
});


describe("CloudFS's deletes, made here at once and in Dropbox behind", () => {
  const tree3 = (dropbox: FakeDropbox) => { for (const d of ["d0", "d1"]) for (const f of ["a", "b"]) dropbox.touch(`/t/${d}/${f}.txt`, f); };

  it("combines them: a folder removed with all it held is one delete, loose files one batch; nothing for what Dropbox never had", async () => {
    const dropbox = new FakeDropbox();
    tree3(dropbox);
    for (const f of ["a", "b", "c"]) dropbox.touch(`/loose/${f}.txt`, f);
    const { tree, root, write, names, rm, rmdir, deletes } = setUp(dropbox);
    const watch = await value<FsDescriptorImpl>(root.watchAt!("loose", K.delete, caller));
    await write("t/d0/new.txt", "never saved");
    for (const d of ["d0", "d1"]) { for (const f of ["a", "b"]) await rm(`T/${d.toUpperCase()}/${f.toUpperCase()}.TXT`); }
    await rm("t/d0/new.txt");
    for (const d of ["d0", "d1"]) await rmdir(`t/${d}`);
    await rmdir("t");
    await rm("loose/a.txt");
    await rm("loose/b.txt");
    // Gone here at once (and told), still in Dropbox, and waiting.
    expect(await names()).toEqual(["loose"]);
    expect((await value<FsChange[]>(watch.takeChanges!(4096, false, caller))).map((c) => c.name)).toEqual(["a.txt", "b.txt"]);
    expect(dropbox.files.size).toBe(7);
    expect(tree.pending).toBeGreaterThan(0);
    expect(await tree.flush()).toBe(0);
    // One batch of three (the folder /t, a.txt, b.txt), asked after once; the never-saved file cost nothing.
    expect(deletes()).toEqual(["files/delete_batch", "files/delete_batch/check"]);
    expect([...dropbox.files.keys()]).toEqual(["/loose/c.txt"]);
    expect([...dropbox.folders.keys()]).toEqual(["/loose"]);
    // One alone goes by delete_v2.
    await rm("loose/c.txt");
    await tree.flush();
    expect(deletes().slice(2)).toEqual(["files/delete_v2"]);
    expect(dropbox.files.size).toBe(0);
  });

  it("a reload while they wait neither brings the files back nor forgets their deletes", async () => {
    const dropbox = new FakeDropbox();
    tree3(dropbox);
    const cache = memoryCache();
    const first = setUp(dropbox, cache);
    await first.rm("t/d0/a.txt");
    await first.rm("t/d0/b.txt");
    await first.rmdir("t/d0");
    await new Promise((done) => setTimeout(done, 2100)); // (the listing is kept two seconds after it changes)
    first.tree.close();
    expect(dropbox.files.size).toBe(4);
    // (A cursor Dropbox no longer knows: the whole listing again, which still names what was removed.)
    cache.trees.get("dbid:fake")!.cursor = "999";
    const second = setUp(dropbox, cache);
    expect(await second.names("t")).toEqual(["d1"]);
    expect(second.tree.pending).toBe(3); // (the folder and its two files: one delete when sent)
    expect(await second.tree.flush()).toBe(0);
    expect(dropbox.folders.has("/t/d0") || dropbox.files.has("/t/d0/a.txt")).toBe(false);
    expect(dropbox.files.size).toBe(2);
  });

  it("removed, then made again at the same name: a file replaces the file; otherwise the delete goes first", async () => {
    const dropbox = new FakeDropbox();
    for (const f of ["f", "g", "d/x"]) dropbox.touch(`/${f}`, "old");
    const { tree, root, write, rm, rmdir, deletes, names, later } = setUp(dropbox);
    await value(root.createDirAt("h", 0o755, caller));
    await tree.flush();
    await rm("f");
    await write("f", "new"); // file → file: the delete is given up; an update of the revision removed
    await rm("g");
    await value(root.createDirAt("g", 0o755, caller)); // file → directory
    await rmdir("h");
    await write("h", "now a file"); // directory → file
    await rm("d/x");
    await rmdir("d");
    await value(root.createDirAt("d", 0o755, caller)); // a directory made again, with a new file
    await write("d/y", "y");
    expect(await tree.flush()).toBe(0);
    expect(deletes()).toEqual(["files/delete_batch", "files/delete_batch/check"]); // (g, h and d: f's was given up)
    expect(dropbox.text("/f")).toBe("new");
    expect(dropbox.folders.has("/g") && !dropbox.files.has("/g")).toBe(true);
    expect(dropbox.text("/h")).toBe("now a file");
    expect(dropbox.text("/d/y")).toBe("y");
    expect(dropbox.files.has("/d/x")).toBe(false);
    // fsync of a file in a directory made again: the old directory's delete goes first, not after.
    await rm("d/y");
    await rmdir("d");
    await value(root.createDirAt("d", 0o755, caller));
    const log = await value<FsDescriptorImpl>(root.openAt("d/log", F.write | F.create, 0o644, caller));
    await value(log.write(utf8.encode("kept"), caller));
    await value(log.sync!(false, caller));
    await log.drop?.();
    expect(await tree.flush()).toBe(0);
    expect(dropbox.text("/d/log")).toBe("kept");


    expect([...dropbox.files.values()].some((f) => f.path.includes("conflict"))).toBe(false);
    // A directory made again after its delete went, then told of that delete: the new one stays, and is made.
    tree.close(); // (no longpoll to hear of the delete before the directory is made again)
    await rmdir("g");
    await tree.flush();
    await value(root.createDirAt("G", 0o755, caller));
    later();
    expect(await names()).toContain("G");
    await tree.flush();
    expect(dropbox.folders.has("/g")).toBe(true);
  });

  it("a rename waits for the deletes at its names: onto a name removed, and a folder some of whose files were removed", async () => {
    const dropbox = new FakeDropbox();
    for (const f of ["a", "b", "D/x", "D/y"]) dropbox.touch(`/${f}`, f);
    const { tree, root, rm, names } = setUp(dropbox);
    await rm("a");
    await value(root.renameAt("b", "a", caller));
    await rm("D/x");
    await value(root.renameAt("D", "E", caller));
    expect(await tree.flush()).toBe(0);
    expect(dropbox.text("/a")).toBe("b");
    expect([...dropbox.files.keys()].sort()).toEqual(["/a", "/e/y"]);
    expect(await names("E")).toEqual(["y"]);
  });

  it("what changed elsewhere since it was removed here is kept, and shown again", async () => {
    const dropbox = new FakeDropbox();
    for (const f of ["f", "g", "D/x"]) dropbox.touch(`/${f}`, "old");
    const { tree, rm, rmdir, names } = setUp(dropbox);
    await rm("f");
    await rm("D/x");
    await rmdir("D");
    // Heard of before the delete goes: f's delete, and the folder's, are given up (D/x's own still goes).
    dropbox.touch("/f", "theirs");
    dropbox.touch("/D/new", "theirs");
    await new Promise((done) => setTimeout(done, 30)); // (the longpoll hears of them)
    expect(await names()).toEqual(["D", "f", "g"]);
    expect(await names("D")).toEqual(["new"]);
    await tree.flush();
    expect(dropbox.text("/f")).toBe("theirs");
    expect([...dropbox.files.keys()].sort()).toEqual(["/d/new", "/f", "/g"]);
    // Not heard of before it goes: the delete is on condition of the revision removed, so Dropbox refuses it.
    tree.close(); // (no longpoll to hear of it first)
    await rm("g");
    dropbox.touch("/g", "theirs");
    await tree.flush();
    expect(dropbox.text("/g")).toBe("theirs");
    expect(tree.takeFailures()).toEqual([expect.stringMatching(/^\/g: not deleted in Dropbox .*shown again/)]);
    expect(await names()).toEqual(["D", "f", "g"]);
  });

  it("refused: said, and shown again; offline: kept until Dropbox answers; already gone: done; an upload under way ends first", async () => {
    const dropbox = new FakeDropbox();
    for (const f of ["keep", "a", "b", "c"]) dropbox.touch(`/${f}`, f);
    const { tree, clock, write, rm, names } = setUp(dropbox);
    dropbox.refuse.set("/keep", "path_write/disallowed_name");
    await rm("keep");
    await rm("c");
    dropbox.removeElsewhere("/c");
    expect(await tree.flush()).toBe(0);
    expect(tree.takeFailures()).toEqual([expect.stringMatching(/^\/keep: not deleted in Dropbox \(path_write\/disallowed_name\)/)]);
    expect(await names()).toEqual(["a", "b", "keep"]);
    // Offline: the delete waits, counted, and goes when Dropbox answers again.
    await rm("a");
    dropbox.down = true;
    expect(await tree.flush()).toBe(1);
    expect(tree.state).toBe("offline");
    dropbox.down = false;
    clock.t += 10_001;
    expect(await names()).toEqual(["b", "keep"]);
    expect(await tree.flush()).toBe(0);
    expect(dropbox.files.has("/a")).toBe(false);
    // Removed while its upload is under way: what reached Dropbox is deleted, nothing brought back.
    await write("up", "up");
    const flushing = tree.flush();
    await rm("up");
    await flushing;
    await tree.flush();
    expect(dropbox.files.has("/up")).toBe(false);
    expect([...dropbox.files.keys()].sort()).toEqual(["/b", "/keep"]);
  });
});

describe("CloudFS trusting the longpoll", () => {
  it("makes no look before use while a longpoll is out; with none, one every 2 s; a change told late still conflicts", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/doc.txt", "base");
    const { tree, write, read, names, later } = setUp(dropbox);
    const looks = () => dropbox.calls.filter((c) => c === "files/list_folder/continue").length;
    const settle = () => new Promise((done) => setTimeout(done, 30));
    expect(await names()).toEqual(["doc.txt"]);
    await settle(); // (the longpoll is made after the first listing)
    dropbox.calls.length = 0;
    later();
    expect(await names()).toEqual(["doc.txt"]);
    expect(looks()).toBe(0);
    // A change elsewhere is still seen at once: the longpoll answers and the changes are fetched.
    dropbox.touch("/new.txt", "new");
    await settle();
    expect(await names()).toEqual(["doc.txt", "new.txt"]);
    expect(looks()).toBe(1);
    // Told late (the longpoll has not answered yet): a write here is still conditional on the revision, and conflicts.
    dropbox.late = true;
    dropbox.touch("/doc.txt", "theirs");
    later();
    await write("doc.txt", "mine");
    await tree.flush();
    expect(dropbox.text("/doc.txt")).toBe("theirs");
    expect([...dropbox.files.values()].some((f) => f.path.includes("(conflict ") && new TextDecoder().decode(f.data) === "mine")).toBe(true);
    // A file read before the longpoll tells of its change is read whole as Dropbox has it now, not cut to the old size.
    dropbox.touch("/new.txt", "newer still");
    expect(await read("new.txt")).toBe("newer still");
    dropbox.tell();
    await settle();
    // With no longpoll (stopped, failed, backing off), the look every 2 s holds.
    tree.close();
    dropbox.calls.length = 0;
    await names();
    expect(looks()).toBe(0);
    later();
    await names();
    expect(looks()).toBe(1);
  });
});

describe("CloudFS saving small files as a batch", () => {
  const conflicts = (dropbox: FakeDropbox) => [...dropbox.files.values()].filter((f) => f.path.includes("(conflict "));

  it("sends each as a closed session and commits them at once; each entry fares alone; deletes go first", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/a.txt", "base");
    dropbox.touch("/q", "a file, to become a directory");
    const { tree, root, write, rm, names } = setUp(dropbox);
    await names();
    for (const d of ["x", "y"]) { await value(root.createDirAt(d, 0o755, caller)); for (let i = 0; i < 10; i++) await write(`${d}/${i}.txt`, `${d}${i}`); }
    await value(root.createDirAt("empty", 0o755, caller));
    // One changed elsewhere meanwhile, one Dropbox refuses, one behind a delete.
    dropbox.touch("/a.txt", "theirs");
    await write("a.txt", "mine");
    dropbox.refuse.set("/x/9.txt", "path/disallowed_name");
    await rm("q");
    await value(root.createDirAt("q", 0o755, caller));
    await write("q/in.txt", "in");
    dropbox.calls.length = 0;
    expect(await tree.flush()).toBe(0);
    const count = (c: string) => dropbox.calls.filter((x) => x === c).length;
    expect(dropbox.calls.indexOf("files/delete_v2")).toBeLessThan(dropbox.calls.indexOf("files/upload_session/start")); // (q's delete first)
    expect(count("files/upload_session/finish_batch_v2")).toBe(1);
    expect(count("files/upload_session/start")).toBe(22);
    expect(count("files/upload")).toBe(1); // (the conflict copy)
    expect(dropbox.text("/x/0.txt")).toBe("x0");
    expect(dropbox.text("/y/9.txt")).toBe("y9");
    expect(dropbox.text("/q/in.txt")).toBe("in");
    expect(dropbox.folders.has("/empty")).toBe(true);
    expect(dropbox.text("/a.txt")).toBe("theirs");
    expect(conflicts(dropbox).map((f) => new TextDecoder().decode(f.data))).toEqual(["mine"]);
    expect(dropbox.files.has("/x/9.txt")).toBe(false);
    expect(tree.takeFailures().join("\n")).toMatch(/\/x\/9\.txt: path\/disallowed_name[^]*\/a\.txt: changed elsewhere|\/a\.txt: changed elsewhere[^]*\/x\/9\.txt: path\/disallowed_name/);
  });

  it("offline, waits and goes once when Dropbox answers; with the namespace's lock, no write is refused", async () => {
    const dropbox = new FakeDropbox();
    const { tree, clock, write, names } = setUp(dropbox);
    await names();
    for (let i = 0; i < 3; i++) await write(`o${i}`, `o${i}`);
    dropbox.down = true;
    expect(await tree.flush()).toBe(3);
    dropbox.down = false;
    clock.t += 10_001;
    await names();
    expect(await tree.flush()).toBe(0);
    expect([...dropbox.files.keys()].sort()).toEqual(["/o0", "/o1", "/o2"]);
    // Writes one at a time at Dropbox, each held a while, and refused past a short wait: a batch is one write.
    Object.assign(dropbox, { latency: 5, lockMs: 20, lockWaitMs: 30 });
    for (let i = 0; i < 40; i++) await write(`l${i}`, `l${i}`);
    expect(await tree.flush()).toBe(0);
    expect(dropbox.refusedWrites).toBe(0);
    expect(dropbox.files.size).toBe(43);
    expect(conflicts(dropbox)).toEqual([]);
  });
});

describe("CloudFS reading ahead", () => {
  it("fetches the next small files of a directory being read through, each once; two files read fetch two more at most", async () => {
    const dropbox = new FakeDropbox();
    for (let i = 0; i < 20; i++) dropbox.touch(`/t/f${String(i).padStart(2, "0")}`, `file ${i}`);
    dropbox.touch("/t/big", "x".repeat(2 * 1024 * 1024)); // (larger than is fetched ahead)
    const downloads = () => dropbox.calls.filter((c) => c === "files/download").length;
    const settle = () => new Promise((done) => setTimeout(done, 30));
    const cache = memoryCache();
    const { read, tree } = setUp(dropbox, cache);
    for (let i = 0; i < 2; i++) expect(await read(`t/f0${i}`)).toBe(`file ${i}`);
    await settle();
    expect(downloads()).toBe(4); // (the reader stopping here wastes two)
    for (let i = 2; i < 20; i++) expect(await read(`t/f${String(i).padStart(2, "0")}`)).toBe(`file ${i}`);
    await settle();
    expect(downloads()).toBe(20); // (each once, the big one never)
    tree.close();
    // What was fetched ahead is kept as what is read is: a second visit reads it all with no download.
    await new Promise((done) => setTimeout(done, 2100));
    dropbox.calls.length = 0;
    const again = setUp(dropbox, cache);
    for (let i = 0; i < 20; i++) await again.read(`t/f${String(i).padStart(2, "0")}`);
    expect(downloads()).toBe(0);
  });
});

describe("CloudFS copying in Dropbox", () => {
  it("copies a saved large file there, into the empty file made for it; anything else is the caller's to copy", async () => {
    const dropbox = new FakeDropbox();
    const big = "b".repeat(2 * 1024 * 1024);
    dropbox.touch("/big", big);
    dropbox.touch("/small", "small");
    dropbox.touch("/d/old", "old");
    const { tree, root, write, read, rm, rmdir, names } = setUp(dropbox);
    await names();
    const copy = (from: string, to: string) => errorOf(root.copyAt!(from, to, caller));
    const transfers = () => dropbox.calls.filter((c) => /download|upload/.test(c));
    // Into an empty file a program has open, as cp does: filled in place, nothing sent from here; and to a new name.
    const out = await value<FsDescriptorImpl>(root.openAt("copy", F.write | F.create | F.truncate, 0o644, caller));
    dropbox.calls.length = 0;
    expect(await copy("big", "copy")).toBe("ok");
    expect(dropbox.calls.filter((c) => !c.includes("list_folder"))).toEqual(["files/copy_v2"]);
    expect(await value<{ size: bigint }>(out.stat(caller))).toMatchObject({ size: BigInt(big.length) });
    await out.drop?.();
    expect(await copy("big", "new")).toBe("ok");
    expect(await tree.flush()).toBe(0);
    expect(transfers()).toEqual([]);
    expect(dropbox.text("/copy")).toBe(big);
    expect(await read("new")).toBe(big);
    // A target behind a queued delete: the delete goes first.
    await rm("d/old");
    await rmdir("d");
    await value(root.createDirAt("d", 0o755, caller));
    dropbox.calls.length = 0;
    expect(await copy("big", "d/c")).toBe("ok");
    expect(dropbox.calls.indexOf("files/delete_v2")).toBeLessThan(dropbox.calls.indexOf("files/copy_v2"));
    expect(dropbox.files.has("/d/old")).toBe(false);
    expect(dropbox.text("/d/c")).toBe(big);
    // Left to the caller: a small file, one changed here and not yet saved, a target of contents, a directory, and a
    // name taken in Dropbox and not yet seen here.
    expect(await copy("small", "s2")).toBe("notsup");
    await write("big", "changed here");
    expect(await copy("big", "c2")).toBe("notsup");
    expect(await tree.flush()).toBe(0);
    dropbox.touch("/big", big);
    await write("full", "something");
    dropbox.calls.length = 0;
    await names();
    expect(await copy("big", "full")).toBe("notsup");
    expect(await copy("d", "d2")).toBe("notsup");
    dropbox.touch("/taken", "theirs");
    expect(await copy("copy", "taken")).toBe("notsup");
    expect(await tree.flush()).toBe(0);
    expect(dropbox.text("/taken")).toBe("theirs");
    expect(dropbox.text("/full")).toBe("something");
    expect(dropbox.calls.filter((c) => c.includes("copy"))).toEqual(["files/copy_v2"]); // (refused, at "taken")
  });

  it("a remove or rename of the folder a copy goes in waits for Dropbox's copy, which then goes with the folder", async () => {
    const dropbox = new FakeDropbox();
    const big = "b".repeat(2 * 1024 * 1024);
    dropbox.touch("/big", big);
    const { tree, root, rm, rmdir, names } = setUp(dropbox);
    await names();
    for (const d of ["m", "r", "n"]) await value(root.createDirAt(d, 0o755, caller));
    dropbox.latency = 30;
    const soon = () => new Promise((done) => setTimeout(done, 5));
    // Renamed while Dropbox copies into it: the copy is in the folder as renamed, here and there.
    const copied = errorOf(root.copyAt!("big", "m/c", caller));
    await soon();
    expect(await errorOf(root.renameAt("m", "m2", caller))).toBe("ok");
    expect(await copied).toBe("ok");
    expect(await names("m2")).toEqual(["c"]);
    // Removed with what is in it (rm -r: the empty file cp made, then the folder): both wait, and go.
    const out = await value<FsDescriptorImpl>(root.openAt("r/c", F.write | F.create | F.truncate, 0o644, caller));
    const into = errorOf(root.copyAt!("big", "r/c", caller));
    await soon();
    await rm("r/c");
    await rmdir("r");
    expect(await into).toBe("ok");
    await out.drop?.();
    // A folder that looked empty when the copy began is not empty once it is done.
    const late = errorOf(root.copyAt!("big", "n/c", caller));
    await soon();
    expect(await errorOf(root.removeDirAt("n", caller))).toBe("notempty");
    expect(await late).toBe("ok");
    expect(await tree.flush()).toBe(0);
    expect(dropbox.text("/m2/c")).toBe(big);
    expect(dropbox.files.has("/m/c")).toBe(false);
    expect(dropbox.folders.has("/r") || dropbox.files.has("/r/c")).toBe(false);
    expect(dropbox.text("/n/c")).toBe(big);
    expect(await names()).toEqual(["big", "m2", "n"]);
  });
});

// The same tree on Google Drive and on OneDrive (stand-ins written to their documentation): files by id under /home's
// folder (made at the first use), changes by id told as paths, writes on a revision's condition, folders made for the
// files saved in them, renames and deletes, a copy made there, the space from the quota, a second visit that takes its
// ids back and asks only for what changed, and a change elsewhere heard without a use.
describe.each([["gdrive", () => new FakeGDrive()], ["onedrive", () => new FakeOneDrive()]] as const)("CloudFS on %s", (provider, fake) => {
  it("lists, reads, saves behind, renames, deletes, copies and keeps a conflict beside, as on Dropbox", async () => {
    const cloud = fake();
    cloud.touch("/Notes/plan.txt", "from elsewhere");
    const cache = memoryCache();
    const { tree, root, write, read, names, later, rm, clock } = setUp(cloud, cache, provider);
    expect(await names()).toEqual(["Notes"]);
    expect(await read("notes/PLAN.txt")).toBe("from elsewhere");
    // A file in a folder not yet there: the folder is made for it, once, though two files go at once.
    await value(root.createDirAt("New", 0o755, caller));
    await write("New/a.txt", "a");
    await write("New/b.txt", "b");
    expect(cloud.text("/New/a.txt")).toBeUndefined();
    expect(await tree.flush()).toBe(0);
    expect([cloud.text("/New/a.txt"), cloud.text("/New/b.txt")]).toEqual(["a", "b"]);
    expect(cloud.kids(cloud.at("")!.id).filter((i) => i.name === "New")).toHaveLength(1);
    // Larger than one request takes: in pieces.
    const big = "x".repeat(11 * 1024 * 1024);
    await write("big.bin", big);
    await tree.flush();
    expect(cloud.at("/big.bin")?.data.length).toBe(big.length);
    // Renamed and moved there; deleted (into the bin), a folder with what it held as one.
    await value(root.renameAt("New/a.txt", "Notes/moved.txt", caller));
    expect(cloud.text("/Notes/moved.txt")).toBe("a");
    await rm("New/b.txt");
    await value(root.removeDirAt("New", caller));
    await tree.flush();
    expect(cloud.at("/New")).toBeNull();
    // A copy made there: nothing sent from here.
    const before = cloud.calls.length;
    await value((root as CloudDir).copyAt("big.bin", "big2.bin"));
    expect(cloud.at("/big2.bin")?.data.length).toBe(big.length);
    expect(cloud.calls.slice(before).some((c) => /upload|content|session/.test(c))).toBe(false);
    // Changed elsewhere meanwhile: what is written here goes beside it.
    later();
    expect(await read("Notes/plan.txt")).toBe("from elsewhere");
    cloud.touch("/Notes/plan.txt", "theirs");
    await write("Notes/plan.txt", "mine");
    await tree.flush();
    expect(cloud.text("/Notes/plan.txt")).toBe("theirs");
    expect(cloud.kids(cloud.at("/Notes")!.id).some((i) => i.name.includes("(conflict ") && new TextDecoder().decode(i.data) === "mine")).toBe(true);
    // Changes made elsewhere are seen at the next look: a new file, one removed, a folder renamed.
    cloud.touch("/other.txt", "new");
    cloud.removeElsewhere("/big2.bin");
    Object.assign(cloud.at("/Notes")!, { name: "Papers" });
    cloud.put(cloud.at("/Papers")!);
    later();
    expect(await names()).toEqual(["Papers", "big.bin", "other.txt"]);
    expect(await read("Papers/moved.txt")).toBe("a");
    // The space: the quota's.
    const s = await value<FsFsStat>(root.statFs!(caller));
    expect([s.blocks * 4096n, s.free * 4096n]).toEqual([2n ** 31n, BigInt(Math.floor((2 ** 31 - cloud.used()) / 4096)) * 4096n]);
    // A second visit: from what was kept here (the ids too), asking only for what changed.
    await new Promise((done) => setTimeout(done, 2100));
    tree.close();
    cloud.touch("/later.txt", "later");
    cloud.calls.length = 0;
    clock.t += 1;
    const second = setUp(cloud, cache, provider);
    expect(await second.names()).toEqual(["Papers", "big.bin", "later.txt", "other.txt"]);
    expect(await second.read("Papers/moved.txt")).toBe("a");
    expect(cloud.calls.filter((c) => !/token/.test(c))).toEqual(provider === "gdrive" ? ["GET /drive/v3/changes"] : ["GET /me/drive/root/delta"]);
  });

  it("hears of a change made elsewhere without a use, every POLL_MS", async () => {
    expect(POLL_MS).toBe(30_000);
    const cloud = fake();
    const { root, names } = setUp(cloud, null, provider, 50);
    expect(await names()).toEqual([]);
    const watch = await value<FsDescriptorImpl>(root.watchAt!("", K.create, caller));
    cloud.touch("/from-phone.txt", "hello");
    // (No call from here, and the test's clock has not moved: only the poll can have brought it.)
    const changes = await Promise.race([value<FsChange[]>(watch.takeChanges!(4096, true, caller)), new Promise<FsChange[]>((done) => setTimeout(() => done([]), 3000))]);
    expect(changes.map((c) => c.name)).toContain("from-phone.txt");
  });
});

describe("CloudFS's providers side by side", () => {
  it("/home in Dropbox and /home/abc a Google Drive folder: each its own tree, the second connected only when its folder is wanted", async () => {
    const dropbox = new FakeDropbox(), drive = new FakeGDrive();
    const ends = {
      dropbox: { ...DROPBOX, api: "https://api.test", content: "https://content.test" },
      gdrive: { authorize: "https://cloud.test/auth", api: "https://cloud.test", token: "https://cloud.test/token" },
    };
    // The page: Dropbox is remembered for /home; Google Drive is not, until the user connects it for the folder.
    const heard: FromCloudFs[] = [];
    const port: CloudFilesPort = { onMessage: null, post: (m) => { heard.push(m); queueMicrotask(() => page(m)); } };
    const say = (m: ToCloudFs) => port.onMessage!(m);
    const token = (provider: "dropbox" | "gdrive") => say({ op: "token", token: "good-token", account: `${provider}:ann`, name: "Ann", endpoints: ends[provider], ...(provider === "gdrive" ? { provider, folders: true } : {}) });
    const page = (m: FromCloudFs) => {
      if (m.op === "connect" && m.remembered && !m.folders) token("dropbox");
      else if (m.op === "connect" && m.folders && m.remembered) say({ op: "no-token", why: "none", account: "", endpoints: ends.gdrive, provider: "gdrive", folders: true });
      else if (m.op === "connect" && m.folders) token("gdrive");
      else if (m.op === "token-please") token(m.provider === "gdrive" ? "gdrive" : "dropbox");
    };
    const host = Object.assign(createTestHost(), { cloud: port, net: { fetch: (url: string, init?: RequestInit) => (new URL(url).hostname === "cloud.test" ? drive : dropbox).fetch(url, init) } });
    const kernel = new Kernel(host as never);
    await kernel.install(fileswitch);
    await kernel.install(memfs);
    await kernel.install({ ...cloudfs, manifest: { ...cloudfs.manifest, isolation: "kernel" } });
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:fs/cloud@0.2"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    try {
      const fs = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
      const cloud = await client.lookupAsync<FsCloud>("ossys:fs/cloud@0.2");
      const put = async (path: string, text: string) => {
        const top = await value<{ openAtAsync(p: string, f: number, m: number): Promise<unknown>; dropAsync(): Promise<void> }>(fs.rootAsync());
        const f = await value<{ writeAsync(d: Uint8Array): Promise<unknown>; dropAsync(): Promise<void> }>(top.openAtAsync(path, F.write | F.create | F.truncate, 0o644));
        await value(f.writeAsync(utf8.encode(text)));
        await f.dropAsync();
        await top.dropAsync();
      };
      const top = await value<{ createDirAtAsync(p: string, m: number): Promise<unknown>; dropAsync(): Promise<void> }>(fs.rootAsync());
      await top.createDirAtAsync("home", 0o755);
      await top.dropAsync();
      say({ op: "hello", suggested: "", ready: ["dropbox", "gdrive"], guest: false });
      const devOf = async (path: string) => {
        const t = await value<{ statAtAsync(p: string): Promise<{ ok: boolean; value?: { dev: bigint } }>; dropAsync(): Promise<void> }>(fs.rootAsync());
        const st = await t.statAtAsync(path);
        await t.dropAsync();
        return st.ok ? st.value!.dev : null;
      };
      await expect.poll(() => devOf("home/."), { timeout: 5000 }).toBe(7n);
      await put("home/note.txt", "in dropbox");
      await expect.poll(() => dropbox.text("/note.txt"), { timeout: 5000 }).toBe("in dropbox");
      // (Nothing of Google Drive's is asked while no folder wants it.)
      expect(drive.calls).toEqual([]);
      say({ op: "folders", list: [{ path: "/home/abc", kind: "gdrive", source: "/abc", writable: true, name: "", allowed: true }] });
      // Not remembered in this browser: it waits for the user's Connect, which /home does not.
      await expect.poll(() => heard.some((m) => m.op === "connect" && m.folders && m.remembered), { timeout: 5000 }).toBe(true);
      expect(await cloud.connectFoldersAsync("gdrive")).toBe(true);
      // (Its own tree, its own device beside /home's.)
      await expect.poll(() => devOf("home/abc/."), { timeout: 5000 }).toBe(10n);
      await put("home/abc/x.txt", "in drive");
      await put("home/y.txt", "beside");
      await expect.poll(() => drive.text("/abc/x.txt"), { timeout: 5000 }).toBe("in drive");
      await expect.poll(() => dropbox.text("/y.txt"), { timeout: 5000 }).toBe("beside");
      expect([dropbox.text("/abc/x.txt"), (await cloud.statusAsync()).provider]).toEqual([undefined, "dropbox"]);
      // Disconnected by the user: unmounted, its provider not forgotten, so it is connected again by what is remembered.
      const abc = { path: "/home/abc", kind: "gdrive", source: "/abc", writable: true, name: "", allowed: true };
      say({ op: "folders", list: [{ ...abc, off: true }] });
      await expect.poll(() => devOf("home/abc/."), { timeout: 5000 }).toBe(null);
      const asked = () => heard.filter((m) => m.op === "connect" && m.folders && m.remembered).length;
      const before = asked();
      say({ op: "folders", list: [abc] });
      await expect.poll(asked, { timeout: 5000 }).toBe(before + 1);
      token("gdrive");
      await expect.poll(() => devOf("home/abc/."), { timeout: 5000 }).toBe(10n);
      expect(heard.some((m) => m.op === "disconnect")).toBe(false);
      // No folder names it any more: saved, forgotten, and the page told to forget it; /home stays Dropbox.
      say({ op: "folders", list: [] });
      await expect.poll(() => heard.some((m) => m.op === "disconnect" && m.provider === "gdrive"), { timeout: 5000 }).toBe(true);
      expect(heard.some((m) => m.op === "disconnect" && m.provider !== "gdrive")).toBe(false);
    } finally {
      await kernel.kill("CloudFS");
    }
  }, 30_000);
});

describe("IdIndex (the paths of a provider that names files by id)", () => {
  it("tells apart two of one name in a folder, and turns changes by id into paths", () => {
    const ids = new IdIndex();
    ids.reset("R");
    ids.set({ id: "d1", parent: "R", name: "Docs", folder: true });
    ids.set({ id: "f1", parent: "d1", name: "a.txt", folder: false, rev: "1" });
    ids.set({ id: "f2abcdef", parent: "d1", name: "A.txt", folder: false, rev: "1" });
    expect([ids.pathOf("f1"), ids.pathOf("f2abcdef"), ids.idOf("/docs/A (abcdef).TXT")]).toEqual(["/Docs/a.txt", "/Docs/A (abcdef).txt", "f2abcdef"]);
    // A folder renamed: what it held is deleted at the old paths and told at the new; one moved out is gone.
    const { entries } = ids.apply([{ id: "d1", parent: "R", name: "Papers", folder: true }, { id: "f1", parent: "elsewhere", name: "a.txt", folder: false }]);
    expect(entries.map((e) => `${e.tag} ${e.path}`)).toEqual(["deleted /Docs", "deleted /Docs/a.txt", "deleted /Docs/A (abcdef).txt", "folder /Papers", "file /Papers/A (abcdef).txt"]);
  });
});
