// Confined trees: which processes belong to which. The kernel gives each entry into a confined personality a
// confinement of its own, which every process it makes keeps (`Caller.confined`, the same object), so a process belongs
// to a caller's tree when it, or a process above it, has called here with the caller's. The kernel's list does not say
// it. FileSwitch notes every confined process as it walks a path, which its personality's program does before anything of
// a stranger's runs in it; FileSwitch and the terminals (tty.ts) ask. Nothing here is touched for a caller that is not
// confined.
import type { Caller, KernelProcessInfo } from "@ossys/abi";

/** The processes as they are now, and which of them are a confined caller's tree's. */
export interface Tree { list: KernelProcessInfo[]; pids: Set<number>; me: KernelProcessInfo | undefined }

export class Trees {
  /** Confined processes as they have called, by pid, with their confinement (process ids are not used again). */
  readonly #seen = new Map<number, object>();
  /** The process group each tree was started in (0 until known): the one group it may share with processes outside it. */
  readonly #entered = new WeakMap<object, number>();
  /** The kernel's list of processes; FileSwitch says how it is asked for. */
  list: () => Promise<KernelProcessInfo[]> = () => Promise.resolve([]);

  /** Notes a confined process. For the first call of a tree, a promise to wait for: its group is looked up. */
  note(caller: Caller): Promise<void> | null {
    const tree = caller.confined;
    if (!tree || caller.kind !== "process") return null;
    this.#seen.set(caller.id, tree);
    if (this.#entered.has(tree)) return null;
    this.#entered.set(tree, 0);
    return this.list().then((list) => { this.#entered.set(tree, list.find((p) => p.pid === caller.id)?.group ?? 0); });
  }
  /** The group a confined caller's tree was started in, or 0. */
  entered(caller: Caller): number { return this.#entered.get(caller.confined!) ?? 0; }

  /** A confined caller's tree among `list`. */
  of(caller: Caller, list: KernelProcessInfo[]): Tree {
    const by = new Map(list.map((p) => [p.pid, p]));
    const pids = new Set<number>();
    for (const p of list) {
      for (let q: KernelProcessInfo | undefined = p, hops = 0; q && hops < 256; q = by.get(q.ppid), hops++) {
        if (this.#seen.get(q.pid) === caller.confined) { pids.add(p.pid); break; }
      }
    }
    if (caller.kind === "process") pids.add(caller.id);
    if (this.#seen.size > 4096) for (const pid of this.#seen.keys()) if (!by.has(pid)) this.#seen.delete(pid);
    return { list, pids, me: caller.kind === "process" ? by.get(caller.id) : undefined };
  }
}

const all = new WeakMap<object, Trees>();
/** The trees of the system whose modules share `host` (their context's host). */
export function treesOf(host: object): Trees {
  let t = all.get(host);
  if (!t) all.set(host, (t = new Trees()));
  return t;
}
