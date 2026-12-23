// Start lists: what a program reads from the image as it starts, recorded once (scripts/start-lists.ts) and checked
// in, which the image builder turns into a blob per program (build.ts, ImageExtras' `along`) that a first visit
// fetches side by side with the program (packages/abi/src/image.ts).
//
// The base's are packages/image/start-lists.json and packages/image/start-lists/<name>.list; a component's, for its own
// programs, <its directory>/start-lists.json and <its directory>/start-lists/<name>.list (a component that is absent
// has none, and the base's name none of a component's programs). start-lists.json names each list and how to start
// its program; a .list holds a line for each blob, in the order the program first read them: a file's path, "dir/*" for
// a bundle, "dir/" for a piece of the list (lines starting with "#" are comments).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * How a list is recorded. `program`: the file whose blob, not kept, starts the list (an application's !RunImage, a
 * script, /bin/bash). `argv`: what is started (argv[0] a path). `until`: when it has started: "exit" (it ends), "window"
 * (a window of the desktop opens), "quiet" (at once), or text it writes; then it is given `settle` ms more without a
 * fetch (default 3000).
 * `wimp`: the Wimp is loaded first. `cwd`, `env`: as for any start.
 */
export interface StartListSpec { program: string; argv: string[]; until: string; settle?: number; wimp?: boolean; cwd?: string; env?: Record<string, string> }

/** The specs of the lists in `dir` (a component's directory, or packages/image), by name; none if it has no start-lists.json. */
export function startListSpecs(dir: string): Record<string, StartListSpec> {
  const file = join(dir, "start-lists.json");
  if (!existsSync(file)) return {};
  return (JSON.parse(readFileSync(file, "utf8")) as { lists: Record<string, StartListSpec> }).lists;
}

/** The lists recorded in `dir`, by their program's path in the image: each its lines. A list not yet recorded is left out. */
export function readStartLists(dir: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, spec] of Object.entries(startListSpecs(dir))) {
    const file = join(dir, "start-lists", `${name}.list`);
    if (!existsSync(file)) continue;
    out[spec.program] = readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  }
  return out;
}
