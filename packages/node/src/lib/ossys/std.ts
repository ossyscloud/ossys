// The parts of QuickJS's `qjs:std` the `ossys` modules use (shared/templates.ts and toolbox.ts read Templates and Res
// files, and $APP), for a Node program: over its own fs and process.
import { sync } from "../fs.ts";
import { processObject } from "../process.ts";

/** A file's text, or null if it cannot be read. */
export function loadFile(path: string): string | null {
  try { return sync.readFileSync(path, "utf8") as string; } catch { return null; }
}
export const getenv = (name: string): string | undefined => processObject().env[name];
export const exit = (code: number): never => processObject().exit(code);
export const out = { puts: (text: string): void => { processObject().stdout.write(text); }, flush: (): void => {} };
export const err = { puts: (text: string): void => { processObject().stderr.write(text); }, flush: (): void => {} };
