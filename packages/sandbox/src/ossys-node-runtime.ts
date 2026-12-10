/// <reference lib="webworker" />
// The body of a Node process's worker in the sandbox: given its start message, with the sandbox's call
// buffer in place of the kernel's, it runs the Node personality's runtime (packages/node) as an ordinary process worker
// would; a Worker of node:worker_threads is another such worker, started with `thread` in its message. (Named so that
// its chunk is: the runtime leaves frames of `ossys-node-runtime` out of a program's stack traces.)
import { runNode } from "../../node/src/worker.ts";
import type { NodeStart } from "./protocol.ts";

declare const self: DedicatedWorkerGlobalScope;

// (The runtime takes postMessage and the rest of the browser's own globals away once it starts: kept here first.)
const post = self.postMessage.bind(self);
const listen = self.addEventListener.bind(self);

/**
 * BroadcastChannel, as the runtime uses it to share SharedArrayBuffers among a process's threads, carried by the frame
 * between the workers of this process alone. The browser's own would not do: Chromium's does not carry a
 * SharedArrayBuffer (it arrives as null), and it would reach every Node process of the sandbox, not this one's threads.
 */
class ProcessChannel extends EventTarget {
  static readonly #open = new Set<ProcessChannel>();
  readonly name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  #closed = false;
  constructor(name: string) {
    super();
    this.name = String(name);
    ProcessChannel.#open.add(this);
  }
  postMessage(data: unknown): void {
    if (this.#closed) throw new DOMException("BroadcastChannel is closed", "InvalidStateError");
    // (Every other channel of the name: those of this worker here, those of the process's other workers by the frame.)
    for (const other of ProcessChannel.#open) if (other !== this && other.name === this.name) other.#deliver(data);
    post({ type: "broadcast", name: this.name, data });
  }
  close(): void { this.#closed = true; ProcessChannel.#open.delete(this); }
  #deliver(data: unknown): void {
    queueMicrotask(() => {
      if (this.#closed) return;
      const event = new MessageEvent("message", { data });
      this.onmessage?.(event);
      this.dispatchEvent(event);
    });
  }
  /** What the frame brings from another worker of the process. */
  static arrived(name: string, data: unknown): void { for (const c of ProcessChannel.#open) if (c.name === name) c.#deliver(data); }
}

self.onmessage = (event: MessageEvent<NodeStart & { sab: SharedArrayBuffer }>) => {
  self.onmessage = null;
  const init = event.data;
  // (After the start message, the frame sends only what the process's other workers broadcast.)
  listen("message", (e: MessageEvent<{ broadcast?: string; data?: unknown }>) => { if (typeof e.data?.broadcast === "string") ProcessChannel.arrived(e.data.broadcast, e.data.data); });
  (globalThis as { BroadcastChannel: unknown }).BroadcastChannel = ProcessChannel;
  Promise.resolve()
    .then(() => runNode(init))
    .catch((e: unknown) => post({ type: "crash", message: `the Node personality failed: ${e instanceof Error ? e.message : String(e)}` }));
};
