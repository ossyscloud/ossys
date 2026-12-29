// The helper worker of a process that computes on the graphics card (packages/personalities/src/webgpu.ts, ADR 0167),
// made by that process's own worker: its script is one of the build's own, at an address the build wrote.
import helperUrl from "./webgpu-worker.ts?worker&url";
import { ownScript } from "./trusted/worker.ts";

export const make = (): Worker => new Worker(ownScript(helperUrl), { type: "module", name: "ossys-webgpu" });
