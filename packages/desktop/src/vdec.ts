// The helper worker of a process that decodes video by the browser's decoder (packages/personalities/src/vdec.ts,
// ADR 0158), made by that process's own worker: its script is one of the build's own, at an address the build wrote.
import helperUrl from "./vdec-worker.ts?worker&url";
import { ownScript } from "./trusted/worker.ts";

export const make = (): Worker => new Worker(ownScript(helperUrl), { type: "module", name: "ossys-video-decoder" });
