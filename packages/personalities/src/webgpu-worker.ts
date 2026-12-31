/// <reference lib="webworker" />
// The worker that owns a process's GPU device (ADR 0167). What it does is in webgpu-serve.ts.
import { serve } from "./webgpu-serve.ts";
import { CTL } from "./webgpu.ts";

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = (message: MessageEvent<{ ctl: SharedArrayBuffer; memory: WebAssembly.Memory }>) => {
  const { ctl, memory } = message.data, gpu = navigator.gpu as GPU | undefined;
  if (!gpu || typeof Atomics.waitAsync !== "function") { self.postMessage("none"); return; }
  Atomics.store(new Int32Array(ctl), CTL.ALIVE, 1);
  self.postMessage("serving");
  // (Firefox's readback: fixed in 164, bug 1870699.)
  const firefox = /Firefox\/(\d+)/.exec(navigator.userAgent);
  void serve({ ctl, memory, gpu, poke: firefox ? (Number(firefox[1]) < 164 ? "without rest" : undefined) : /Chrome\//.test(navigator.userAgent) ? "at rest between" : undefined });
};
