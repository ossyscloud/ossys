// HostFS's filing system: sets brought in, downloads, and a connected folder (a stand-in for
// Chromium's directory handles), driven as FileSwitch drives a filing system.
import { FsOpenFlags as F, type FsDescriptorImpl, type Caller } from "@ossys/abi";
import { describe, expect, it } from "vitest";
import { HostDir, HostTree } from "../src/hostfs.ts";

const caller: Caller = { id: 7, kind: "process", name: "cp", onInterrupt: () => () => {} };
const utf8 = new TextEncoder(), text = new TextDecoder();
const value = async <T>(r: unknown): Promise<T> => { const x = await (r as Promise<{ ok: boolean; value?: T; error?: string }>); if (!x.ok) throw new Error(x.error); return x.value as T; };
const errorOf = async (r: unknown) => { const x = await (r as Promise<{ ok: boolean; error?: string }>); return x.ok ? "ok" : x.error; };
const readAll = async (f: FsDescriptorImpl) => {
  const out: number[] = [];
  for (;;) { const piece = await value<Uint8Array>(f.read(3, caller)); if (!piece.length) break; out.push(...piece); }
  return text.decode(new Uint8Array(out));
};

/** A directory handle as Chromium gives one, in memory: files are Blobs. */
class FakeDir {
  readonly kind = "directory";
  readonly items = new Map<string, FakeDir | FakeFile>();
  readonly name: string;
  constructor(name: string) { this.name = name; }
  async getDirectoryHandle(n: string, o?: { create?: boolean }) {
    const h = this.items.get(n);
    if (h instanceof FakeDir) return h;
    if (h) throw Object.assign(new Error(), { name: "TypeMismatchError" });
    if (!o?.create) throw Object.assign(new Error(), { name: "NotFoundError" });
    const d = new FakeDir(n); this.items.set(n, d); return d;
  }
  async getFileHandle(n: string, o?: { create?: boolean }) {
    const h = this.items.get(n);
    if (h instanceof FakeFile) return h;
    if (h) throw Object.assign(new Error(), { name: "TypeMismatchError" });
    if (!o?.create) throw Object.assign(new Error(), { name: "NotFoundError" });
    const f = new FakeFile(n, new Blob([])); this.items.set(n, f); return f;
  }
  async removeEntry(n: string) { if (!this.items.delete(n)) throw Object.assign(new Error(), { name: "NotFoundError" }); }
  async *entries() { yield* this.items.entries(); }
}
class FakeFile {
  readonly kind = "file";
  readonly name: string;
  blob: Blob;
  constructor(name: string, blob: Blob) { this.name = name; this.blob = blob; }
  async getFile() { return new File([this.blob], this.name, { lastModified: 1_000 }); }
  async createWritable(o?: { keepExistingData?: boolean }) {
    let bytes = o?.keepExistingData ? new Uint8Array(await this.blob.arrayBuffer()) : new Uint8Array(0);
    return {
      write: async (c: { type: string; position?: number; data?: Uint8Array; size?: number }) => {
        if (c.type === "truncate") { bytes = bytes.slice(0, c.size); return; }
        const end = c.position! + c.data!.length, grown = new Uint8Array(Math.max(end, bytes.length));
        grown.set(bytes); grown.set(c.data!, c.position!); bytes = grown;
      },
      close: async () => { this.blob = new Blob([bytes]); },
      abort: async () => {},
    };
  }
}

describe("HostFS", () => {
  it("shows what was brought in, read-only, by its path alone, and reads only what is asked for", async () => {
    const tree = new HostTree(() => {});
    const root: FsDescriptorImpl = new HostDir(tree, []);
    // (/host lists nothing.)
    expect((await value<{ name: string }[]>(root.readDir(caller))).map((e) => e.name)).toEqual([]);
    tree.add(1, [{ path: "notes.txt", file: new File(["hello host"], "notes.txt", { lastModified: 5_000 }) }, { path: "photos", file: null }, { path: "photos/a/b.txt", file: new Blob(["deep"]) }, { path: "../../evil", file: new Blob(["x"]) }]);
    expect((await value<{ name: string }[]>(root.readDir(caller))).length).toBe(0);
    const set = await value<FsDescriptorImpl>(root.openAt("dropped/1", F.read | F.directory, 0, caller));
    expect((await value<{ name: string }[]>(set.readDir(caller))).map((e) => e.name).sort()).toEqual(["evil", "notes.txt", "photos"]);
    const st = await value<{ size: bigint; mode: number; mtimeNs: bigint; dev: bigint }>(root.statAt("dropped/1/notes.txt", caller));
    expect([st.size, st.mode, st.mtimeNs, st.dev]).toEqual([10n, 0o444, 5_000_000_000n, 6n]);
    expect(await readAll(await value<FsDescriptorImpl>(root.openAt("dropped/1/photos/a/b.txt", F.read, 0, caller)))).toBe("deep");
    expect(await errorOf(root.openAt("dropped/1/notes.txt", F.write, 0, caller))).toBe("rofs");
    expect(await errorOf(root.unlinkAt("dropped/1/notes.txt", caller))).toBe("rofs");
    expect(await errorOf(set.openAt("../../..", F.read, 0, caller))).toBe("noent");
    // A set asked for before the page's word of it arrives is waited for.
    const later = root.statAt("dropped/2/x", caller);
    setTimeout(() => tree.add(2, [{ path: "x", file: new Blob(["1"]) }]), 20);
    expect(await errorOf(later)).toBe("ok");
  });

  it("makes a download of a file closed in /host/downloads, written from start to end; one closed in /host/print is to be printed", async () => {
    const got: [string, string, number][] = [];
    const printing: [string, string, boolean][] = [];
    const tree = new HostTree((name, blob, writer, _since, print) => void blob.text().then((t) => (print ? printing.push([name, t, print]) : got.push([name, t, writer]))));
    const root: FsDescriptorImpl = new HostDir(tree, []);
    const f = await value<FsDescriptorImpl & { drop(): void }>(root.openAt("downloads/report.txt", F.write | F.create | F.truncate, 0o644, caller));
    expect((await value<{ name: string }[]>(root.readDir(caller))).length).toBe(0);
    expect((await value<{ name: string }[]>((await value<FsDescriptorImpl>(root.openAt("downloads", F.read | F.directory, 0, caller))).readDir(caller))).map((e) => e.name)).toEqual(["report.txt"]);
    await value(f.write(utf8.encode("part one, "), caller));
    await value(f.write(utf8.encode("part two"), caller));
    expect(await errorOf(f.seek(0n, "set", caller))).toBe("spipe");
    expect(await errorOf(root.openAt("downloads/report.txt", F.read, 0, caller))).toBe("access");
    expect(await errorOf(root.createDirAt("downloads/dir", 0o755, caller))).toBe("perm");
    f.drop();
    await new Promise((r) => setTimeout(r, 10));
    expect(got).toEqual([["report.txt", "part one, part two", 7]]);
    expect(await errorOf(root.statAt("downloads/report.txt", caller))).toBe("noent");
    // (lpr writes its PDF to /host/print: a name of its own beside the downloads.)
    const job = await value<FsDescriptorImpl & { drop(): void }>(root.openAt("print/report.txt", F.write | F.create | F.truncate, 0o600, caller));
    expect(await errorOf(root.openAt("print/report.txt", F.write | F.create, 0o600, caller))).toBe("busy");
    await value(job.write(utf8.encode("%PDF-"), caller));
    job.drop();
    await new Promise((r) => setTimeout(r, 10));
    expect([got.length, printing]).toEqual([1, [["report.txt", "%PDF-", true]]]);
  });

  it("keeps the writer in its last close until the job is offered (lpr ends at once, and the Wimp looks at it and its parents)", async () => {
    let offered!: () => void;
    const tree = new HostTree(() => new Promise<void>((done) => { offered = done; }));
    const root = new HostDir(tree, []);
    const job = await value<FsDescriptorImpl & { drop(): void | Promise<void> }>(root.openAt("print/job.pdf", F.write | F.create | F.truncate, 0o600));
    await value(job.write(utf8.encode("%PDF-"), caller));
    let closed = false;
    const close = Promise.resolve(job.drop()).then(() => { closed = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(false);
    offered();
    await close;
    expect(closed).toBe(true);
  });

  it("reads a connected folder live, and writes it only when connected for writing", async () => {
    const tree = new HostTree(() => {});
    const root: FsDescriptorImpl = new HostDir(tree, []);
    const disk = new FakeDir("Work");
    (await disk.getDirectoryHandle("src", { create: true })).items.set("main.c", new FakeFile("main.c", new Blob(["int main;"])));
    tree.receive({ op: "connect", name: "Work", handle: disk, writable: false, allowed: true });
    expect((await value<{ name: string }[]>(root.readDir(caller))).map((e) => e.name)).toEqual(["Work"]);
    expect(await readAll(await value<FsDescriptorImpl>(root.openAt("Work/src/main.c", F.read, 0, caller)))).toBe("int main;");
    expect(await errorOf(root.openAt("Work/new.txt", F.write | F.create, 0o644, caller))).toBe("rofs");
    expect(await errorOf(root.statAt("Work/src/main.c/x", caller))).toBe("notdir");
    expect(await errorOf(root.setModeAt("Work/src/main.c", 0o755, caller))).toBe("rofs");
    tree.receive({ op: "connect", name: "Work", handle: disk, writable: true, allowed: true });
    const w = await value<FsDescriptorImpl & { drop(): Promise<void> }>(root.openAt("Work/new.txt", F.write | F.create | F.truncate, 0o644, caller));
    await value(w.write(utf8.encode("saved"), caller));
    await w.drop();
    expect(await readAll(await value<FsDescriptorImpl>(root.openAt("Work/new.txt", F.read, 0, caller)))).toBe("saved");
    // Modes are kept for the session (the browser keeps none): as made, as changed, until the file goes.
    const mode = async (path: string) => (await value<{ mode: number }>(root.statAt(path, caller))).mode;
    expect(await mode("Work/new.txt")).toBe(0o644);
    await value(root.setModeAt("Work/new.txt", 0o755, caller));
    expect([await mode("Work/new.txt"), await mode("Work/src/main.c")]).toEqual([0o755, 0o644]);
    await value(root.createDirAt("Work/out", 0o755, caller));
    await value(root.unlinkAt("Work/new.txt", caller));
    (await disk.getFileHandle("new.txt", { create: true }));
    expect(await mode("Work/new.txt")).toBe(0o644);
    await disk.removeEntry("new.txt");
    expect([...disk.items.keys()].sort()).toEqual(["out", "src"]);
    expect(await errorOf(root.renameAt("Work/src/main.c", "Work/out/main.c", caller))).toBe("xdev");
    tree.receive({ op: "disconnect", name: "Work" });
    expect(await errorOf(root.statAt("Work", caller))).toBe("noent");
  });
});
