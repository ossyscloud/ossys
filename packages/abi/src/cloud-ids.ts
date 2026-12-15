// The paths of a provider that names its files by id (Google Drive, OneDrive): which id each path is, and what a list of
// changes by id means for paths, which is what CloudFS takes. Each item is kept with its parent's id and its name;
// a path is found by walking names (in any case) from the folder that is "" (`root`). Two items of one folder whose
// names differ only in case, or are the same (Drive allows that), are told apart: the first keeps its name, each other
// is shown as "name (<end of its id>).ext", which is the path CloudFS and programs use for it.
import type { CloudEntry } from "./cloud-provider.ts";

/** An item as the provider describes it: its folder's id, its name, and (a file's) revision, size, hash and time. */
export interface IdItem { id: string; parent: string; name: string; folder: boolean; rev?: string; size?: number; hash?: string; modified?: number }
/** A change: the item as it is now, or its id gone (deleted, trashed, or not one CloudFS shows). */
export type IdChange = IdItem | { id: string; removed: true };

type Kept = IdItem & { shown: string };
const lower = (s: string) => s.toLowerCase();
const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** "a.txt" told apart from another of its name in its folder: "a (1b2c3d).txt". */
export function apart(name: string, id: string): string {
  const dot = name.lastIndexOf("."), tag = id.replace(/[^\w-]/g, "").slice(-6);
  return dot > 0 ? `${name.slice(0, dot)} (${tag})${name.slice(dot)}` : `${name} (${tag})`;
}

export class IdIndex {
  /** The id of the folder that is /home's root (the path ""). */
  root = "";
  readonly #items = new Map<string, Kept>();
  /** Each folder's children: their shown names in lower case, to their ids. */
  readonly #kids = new Map<string, Map<string, string>>();

  reset(root: string): void { this.root = root; this.#items.clear(); this.#kids.clear(); }
  get size(): number { return this.#items.size; }
  item(id: string): IdItem | undefined { return this.#items.get(id); }

  /** Takes an item in (new, or changed: renamed, moved, a new revision). */
  set(item: IdItem): void {
    const was = this.#items.get(item.id);
    if (was && was.parent === item.parent && was.name === item.name) { Object.assign(was, item); return; }
    if (was) this.#unplace(was);
    let kids = this.#kids.get(item.parent);
    if (!kids) this.#kids.set(item.parent, kids = new Map());
    let shown = item.name;
    if (kids.has(lower(shown))) shown = apart(item.name, item.id);
    const kept: Kept = { ...item, shown };
    kids.set(lower(shown), item.id);
    this.#items.set(item.id, kept);
  }
  #unplace(k: Kept): void {
    const kids = this.#kids.get(k.parent);
    if (kids?.get(lower(k.shown)) === k.id) kids.delete(lower(k.shown));
  }
  /** Takes an item out, with everything under it. */
  delete(id: string): void {
    const k = this.#items.get(id);
    if (!k) return;
    for (const child of [...(this.#kids.get(id)?.values() ?? [])]) this.delete(child);
    this.#kids.delete(id);
    this.#unplace(k);
    this.#items.delete(id);
  }

  /** An item's path ("" for the root), or null if it is not under the root. */
  pathOf(id: string): string | null {
    const parts: string[] = [];
    for (let at = id, n = 0; at !== this.root; n++) {
      const k = this.#items.get(at);
      if (!k || n > 512) return null;
      parts.unshift(k.shown);
      at = k.parent;
    }
    return parts.length ? `/${parts.join("/")}` : "";
  }
  /** The id at a path (in any case), or null. */
  idOf(path: string): string | null {
    let at = this.root;
    for (const part of path.split("/").filter(Boolean)) {
      const next = this.#kids.get(at)?.get(lower(part));
      if (!next) return null;
      at = next;
    }
    return at;
  }
  /** Ids under an item, at any depth. */
  under(id: string, out: string[] = []): string[] {
    for (const child of this.#kids.get(id)?.values() ?? []) { out.push(child); this.under(child, out); }
    return out;
  }
  entryOf(id: string, path: string): CloudEntry {
    const k = this.#items.get(id)!;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (k.folder) return { tag: "folder", path, name };
    return { tag: "file", path, name, ...(k.rev ? { rev: k.rev } : {}), ...(k.size !== undefined ? { size: k.size } : {}), ...(k.hash ? { hash: k.hash } : {}), ...(k.modified !== undefined ? { modified: k.modified } : {}) };
  }
  /** Every item under the root as an entry, folders before what they hold. */
  entries(): CloudEntry[] {
    const out: CloudEntry[] = [];
    for (const id of this.under(this.root)) { const p = this.pathOf(id); if (p) out.push(this.entryOf(id, p)); }
    return out;
  }

  /**
   * A list of changes taken in, as entries by path: a deleted entry for each path that is no longer (an item removed,
   * or renamed or moved: and so what was under it), then an entry for each item at its path now (an item changed, and
   * what is under one renamed or moved), folders first. Items of folders not under the root are left out; an item
   * moved out of it is removed. `arrived`: folders newly under the root that were not known, whose contents the
   * provider lists (moved in from elsewhere).
   */
  apply(changes: IdChange[]): { entries: CloudEntry[]; arrived: string[] } {
    const before = new Map<string, string | null>();
    const note = (id: string) => { if (!before.has(id)) before.set(id, this.pathOf(id)); };
    const changed = new Set<string>(), arrived: string[] = [];
    for (const c of changes) if (this.#items.has(c.id)) { note(c.id); for (const u of this.under(c.id)) note(u); }
    let waiting: IdItem[] = [];
    for (const c of changes) {
      if (c.id === this.root) continue;
      if ("removed" in c) { this.delete(c.id); changed.delete(c.id); continue; }
      waiting.push(c);
    }
    // (A folder's children may come before it: those whose folder is not known yet wait for it, once round again.)
    for (let progress = true; waiting.length && progress;) {
      progress = false;
      const left: IdItem[] = [];
      for (const it of waiting) {
        if (it.parent === this.root || this.#items.has(it.parent)) {
          if (it.folder && !this.#items.has(it.id)) arrived.push(it.id);
          this.set(it);
          changed.add(it.id);
          progress = true;
        } else left.push(it);
      }
      waiting = left;
    }
    // (Moved out of the root, or into a folder that is not under it: gone.)
    for (const it of waiting) if (this.#items.has(it.id)) this.delete(it.id);
    for (const id of [...changed]) for (const u of this.under(id)) { if (!before.has(u)) before.set(u, null); }
    const gone: CloudEntry[] = [], now: CloudEntry[] = [];
    for (const [id, was] of before) {
      const is = this.#items.has(id) ? this.pathOf(id) : null;
      if (was && was !== is) gone.push({ tag: "deleted", path: was, name: was.slice(was.lastIndexOf("/") + 1) });
      if (is && (is !== was || changed.has(id))) now.push(this.entryOf(id, is));
    }
    for (const id of changed) if (!before.has(id)) { const is = this.pathOf(id); if (is) now.push(this.entryOf(id, is)); }
    const depth = (e: CloudEntry) => e.path.split("/").length;
    now.sort((a, b) => depth(a) - depth(b));
    return { entries: [...gone, ...now], arrived: arrived.filter((id) => this.pathOf(id) !== null && !this.under(id).length) };
  }

  /** What is kept between visits: the root and each item. */
  saved(): { root: string; items: [string, string, string, number, string?, number?, string?, number?][] } {
    return { root: this.root, items: [...this.#items.values()].map((k) => [k.id, k.parent, k.name, k.folder ? 1 : 0, k.rev, k.size, k.hash, k.modified]) };
  }
  restore(state: unknown): boolean {
    const s = state as ReturnType<IdIndex["saved"]> | null;
    if (!s || typeof s.root !== "string" || !Array.isArray(s.items)) return false;
    this.reset(s.root);
    // (Parents before children is not needed: an item is placed by its parent's id, whether or not that is known yet.)
    for (const [id, parent, name, folder, rev, size, hash, modified] of s.items) {
      this.set({ id, parent, name, folder: folder === 1, ...(rev ? { rev } : {}), ...(size !== undefined && size !== null ? { size } : {}), ...(hash ? { hash } : {}), ...(modified !== undefined && modified !== null ? { modified } : {}) });
    }
    return true;
  }
}

export { dirOf };
