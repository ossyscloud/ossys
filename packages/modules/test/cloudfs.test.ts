// CloudFS against a stand-in for Dropbox: /home as the app folder, brought up to date before use,
// saved behind on close, conflicts kept beside, offline read-only from the copy kept here, a token renewed when
// Dropbox refuses it, a second visit that asks only for what changed, fsync waiting for the save, changes made
// elsewhere told as they happen (longpoll), and Disconnect forgetting what the browser kept.
import { DROPBOX, spaceOf, FsChangeKinds as K, FsOpenFlags as F, type Caller, type FromCloudFs, type FsChange, type FsDescriptorImpl, type FsFsStat } from "@ossys/abi";
import { afterEach, describe, expect, it } from "vitest";
import { CloudDir, CloudTree, FRESH_MS, SPACE_FRESH_MS, type CloudCache, type SavedTree } from "../src/cloudfs.ts";
import { FakeDropbox } from "./fake-dropbox.ts";

const caller: Caller = { id: 7, kind: "process", name: "sh", onInterrupt: () => () => {} };
const utf8 = new TextEncoder(), text = new TextDecoder();
const value = async <T>(r: unknown): Promise<T> => { const x = await (r as Promise<{ ok: boolean; value?: T; error?: string }>); if (!x.ok) throw new Error(x.error); return x.value as T; };
const errorOf = async (r: unknown) => { const x = await (r as Promise<{ ok: boolean; error?: string }>); return x.ok ? "ok" : x.error; };

const made: CloudTree[] = [];
afterEach(() => { for (const t of made.splice(0)) t.close(); });

/** A tree on `dropbox`, with a clock the test moves, a page that hands out tokens, and (optionally) a cache in memory. */
function setUp(dropbox: FakeDropbox, cache: CloudCache | null = null) {
  const clock = { t: 1_000_000 };
  const said: FromCloudFs[] = [];
  let token = "good-token";
  const endpoints = { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
  const tree: CloudTree = new CloudTree({
    fetch: dropbox.fetch, cache, log: () => {}, now: () => clock.t, sleep: async () => {},
    post: (m) => {
      said.push(m);
      // The page: a token when asked (a fresh one if the last was refused).
      if (m.op === "token-please") queueMicrotask(async () => {
        if (m.stale) token = (await (await dropbox.fetch(`${endpoints.api}/oauth2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: "x" }) })).json() as { access_token: string }).access_token;
        tree.receive({ op: "token", token, account: "dbid:fake", name: "Ann", endpoints });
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
    const out: number[] = [];
    for (;;) { const piece = await value<Uint8Array>(f.read(1 << 20, caller)); if (!piece.length) break; out.push(...piece); }
    await f.drop?.();
    return text.decode(new Uint8Array(out));
  };
  const names = async (path = ".") => (await value<{ name: string }[]>((await value<FsDescriptorImpl>(root.openAt(path, F.read | F.directory, 0, caller))).readDir(caller))).map((e) => e.name).sort();
  const later = () => { clock.t += FRESH_MS + 1; };
  return { tree, root, clock, said, write, read, names, later };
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
