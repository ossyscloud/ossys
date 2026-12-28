// Entry point for process workers. The body lives with the personalities.
import { helpers } from "@ossys/personalities/process-worker";

// The worker that owns a process's video decoders (ADR 0158): its script's address is this build's, so it is made
// here, and loaded only for a program started to use the browser's decoder.
helpers.videoDecoder = () => import("./vdec.ts").then((m) => m.make);
