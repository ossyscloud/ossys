// A module that has a worker of its own, installed in the kernel's worker instead: for tests that
// give a kernel the definition itself (`kernel.install(def)`, or a test host's table of modules), which has no
// worker to start. The module's own behaviour is the same in either place; its tests in a worker load it by name.
import type { ModuleDefinition } from "@ossys/kernel";

export const here = <T extends ModuleDefinition>(def: T): T => ({ ...def, manifest: { ...def.manifest, isolation: "kernel" } });
