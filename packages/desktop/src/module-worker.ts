/// <reference lib="webworker" />
// The body of the worker of a module that has one of its own. The kernel worker posts
// one start message; after that the module and the kernel talk only through its two call buffers.
// Before it, there may be a word of which module is coming, so that its code is here in time.
import { serveModule, type CloudFilesPort, type FromCloudFs, type FromHostFs, type HostFilesPort, type ModuleStart, type ToCloudFs, type ToHostFs } from "@ossys/abi";
import type { AudioPort, HostServices, WebSocketLike } from "@ossys/kernel";
import { loadCoreModule } from "@ossys/modules";

declare const self: DedicatedWorkerGlobalScope;

// Boot marks ("ossys:...") made here go to the kernel's worker, which keeps the timeline the page reads: a mark, and
// when it was made on the clock every worker shares.
const mark = performance.mark.bind(performance);
performance.mark = (name, options) => {
  const made = mark(name, options);
  if (name.startsWith("ossys:")) self.postMessage({ type: "mark", name, at: performance.timeOrigin + made.startTime });
  return made;
};

// What a module has of the host here (the rest of HostServices belongs to the kernel's worker). The network is this
// worker's own, as the kernel worker's is its own: the relay is a WebSocket, and the browser-only tier is fetch, under
// the same origin and the same cross-origin isolation as the page. Only the Net module uses it.
// (Nothing the Net module opens goes to the Node sandbox's host, a release's own other address: a program's WebSocket
// there would carry what cookies that host has. The site's own host the Net module refuses itself, as its relay may be
// there. On the dev server there is no such address: the sandbox is this machine's other name.)
const SANDBOX_ORIGIN = String(import.meta.env.OSSYS_SANDBOX_ORIGIN ?? "");
const SANDBOX_HOST = SANDBOX_ORIGIN ? new URL(SANDBOX_ORIGIN).hostname : "";
const host: Pick<HostServices, "net" | "audio"> & { files?: HostFilesPort; cloud?: CloudFilesPort } = {
  net: {
    webSocket: (url, protocols) => {
      if (SANDBOX_HOST && new URL(url).hostname === SANDBOX_HOST) throw new Error("that is the address of OSSys's own sandbox, which no program reaches");
      return new WebSocket(url, protocols) as unknown as WebSocketLike;
    },
    fetch: (url, init) => fetch(url, init),
    secure: self.location.protocol === "https:",
  },
};

/**
 * The page's audio, for the Audio module: the status words the page keeps are shared, and what the
 * module does to the audio goes to the kernel's worker, which passes it to the page as its own. The samples are in
 * rings the page reads directly; none of them pass here.
 */
const audio = (status: SharedArrayBuffer): AudioPort => {
  const send = (command: unknown) => self.postMessage({ type: "audio", command });
  return {
    status: new Int32Array(status),
    open: (id, ring) => send({ op: "open", id, ring }),
    close: (id) => send({ op: "close", id }),
    tone: (frequencyHz, durationMs, volume) => send({ op: "tone", frequencyHz, durationMs, volume }),
    master: (gain) => send({ op: "master", gain }),
  };
};

/** HostFS's end of the port the kernel's worker made for it and the page: the page's references to the user's files come in, downloads go out. */
/** (CloudFS's, to the page, is the same.) */
const files = <In, Out>(port: MessagePort): { post(m: Out): void; onMessage: ((m: In) => void) | null } => {
  // (What comes before the module is ready for it waits for it.)
  const early: In[] = [];
  let take: ((m: In) => void) | null = null;
  port.onmessage = (e: MessageEvent<In>) => { if (take) take(e.data); else early.push(e.data); };
  return {
    post: (m: Out) => port.postMessage(m),
    get onMessage() { return take; },
    set onMessage(f) { take = f; if (f) for (const m of early.splice(0)) f(m); },
  };
};

self.onmessage = (message: MessageEvent<(ModuleStart & { audio?: SharedArrayBuffer; files?: MessagePort; cloud?: MessagePort }) | { warm: string }>) => {
  const start = message.data;
  if ("warm" in start) return void loadCoreModule(start.warm).catch(() => {});
  if (start.audio) host.audio = audio(start.audio);
  if (start.files) host.files = files<ToHostFs, FromHostFs>(start.files);
  if (start.cloud) host.cloud = files<ToCloudFs, FromCloudFs>(start.cloud);
  void loadCoreModule(start.name)
    .then((def) => serveModule(def, start, (text) => self.postMessage({ type: "log", message: text }), host))
    .catch((e: unknown) => self.postMessage({ type: "crash", message: e instanceof Error ? e.message : String(e) }));
};
