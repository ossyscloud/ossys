// The part of QuickJS's `qjs:os` the `ossys` modules use (shared/toolbox.ts: a FileInfo's size and date), for a Node
// program: over its own fs.
import { sync } from "../fs.ts";

/** A file's size and modification time (milliseconds), and 0; or an errno. */
export function stat(path: string): [{ size: number; mtime: number }, number] {
  try {
    const st = sync.statSync(path) as { size: number; mtimeMs: number };
    return [{ size: st.size, mtime: st.mtimeMs }, 0];
  } catch (e) {
    return [{ size: 0, mtime: 0 }, Math.abs(Number((e as { errno?: number }).errno)) || 5];
  }
}
export const now = (): number => performance.now();
