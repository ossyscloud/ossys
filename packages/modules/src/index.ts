// The core modules, by the name RMLoad knows them by. Each is loaded on demand.
import type { ModuleDefinition } from "@ossys/kernel";
// Small, and needing nothing: it comes with this file, so that boot does not fetch one more file in its turn.
import sync from "./sync.ts";
// Asked only for a start that is not a POSIX program's, and reads nothing until then: it comes with this file too.
import personalities from "./personalities.ts";
// Where the account's key for suspended sessions comes from, which the host says; and the Checkpoint module's offer, once loaded.
export { checkpointOf, keySource } from "./checkpoint-api.ts";
// What the Wimp module tells the screen beyond the kernel's DisplayCommand (desktop 0.29.0).
export type { ScreenCommand, ScreenEvent } from "./screen.ts";

const catalogue: Record<string, () => Promise<{ default: ModuleDefinition }>> = {
  fileswitch: () => import("./fileswitch.ts"),
  httpfs: () => import("./httpfs.ts"),
  memfs: () => import("./memfs.ts"),
  opfsfs: () => import("./opfsfs.ts"),
  console: () => import("./console.ts"),
  devfs: () => import("./devfs.ts"),
  procfs: () => import("./procfs.ts"),
  hostfs: () => import("./hostfs.ts"),
  cloudfs: () => import("./cloudfs.ts"),
  servedfs: () => import("./servedfs.ts"),
  env: () => import("./env.ts"),
  sync: () => Promise.resolve({ default: sync }),
  personalities: () => Promise.resolve({ default: personalities }),
  audio: () => import("./audio.ts"),
  net: () => import("./net.ts"),
  services: () => import("./services.ts"),
  wimp: () => import("./wimp.ts"),
  supervisor: () => import("./supervisor.ts"),
  // Suspended sessions: loaded only when one is frozen or thawed.
  checkpoint: () => import("./checkpoint.ts"),
};

export const moduleNames = Object.keys(catalogue);

/** Finds a core module's code. Names are matched without regard to case. */
export async function loadCoreModule(name: string): Promise<ModuleDefinition | null> {
  const entry = catalogue[name.toLowerCase()];
  return entry ? (await entry()).default : null;
}
