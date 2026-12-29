// The two halves of a Node process's relay. A SharedArrayBuffer cannot cross origins, so the process's
// call buffer is two: one in the sandbox, which its worker uses as any process's worker uses its own, and the
// kernel's, in the kernel worker, which the kernel serves as any process's. Each half reads what its side writes and
// sends it to the other over the process's port, which writes it where its side reads:
//
//   requests   sandbox's ring --(frame, with the header words)--> kernel's ring
//   replies    kernel's ring  --(frame)--------------------------> sandbox's ring
//
// The header words the kernel reads (memory size, processor time, running since) go with every request and, when they
// have changed, four times a second besides, so the task list sees a process that computes without calling. Signals
// (word 4) go both ways: the kernel sets bits in its copy (and wakes nobody there), so the kernel's half watches the
// word and sends what is new; the process clears bits as it takes them, and its half reports the word, with the number
// of the last signals it was sent, so the kernel's half clears in the kernel's copy only what the process has taken
// since those were sent (one the kernel raises again meanwhile is not lost).
import { HEADER_WORDS, PARENT_WORD, Ring } from "../../abi/src/ring.ts";
import { REPORT, REPORT_BYTES, type PortControl, type SurfaceOp } from "./protocol.ts";

const SIGNALS = 4;
/** How often the sandbox's half looks at the header words when no call carries them (ms). */
const WORDS_EVERY_MS = 250;

/** Writes frames onto a ring in order, waiting for room when it is full. */
class Writer {
  readonly #ring: Ring;
  readonly #backlog: Uint8Array[] = [];
  #flushing = false;
  stopped = false;
  constructor(ring: Ring) { this.#ring = ring; }
  write(frame: Uint8Array): void {
    if (this.stopped) return;
    if (this.#backlog.length === 0 && this.#ring.tryWrite(frame)) return;
    this.#backlog.push(frame);
    if (!this.#flushing) void this.#flush();
  }
  async #flush(): Promise<void> {
    this.#flushing = true;
    while (this.#backlog.length > 0 && !this.stopped) {
      const head = this.#ring.sampleHead();
      if (this.#ring.tryWrite(this.#backlog[0]!)) this.#backlog.shift();
      else await this.#ring.roomAfter(head);
    }
    this.#flushing = false;
  }
}

/** Reads frames off a ring as they come, until `stopped()`; `wake` the ring's tail word to make it look again. */
async function readEach(ring: Ring, each: (frame: Uint8Array) => void, stopped: () => boolean): Promise<void> {
  while (!stopped()) {
    const tail = ring.sampleTail();
    const frame = ring.tryRead();
    if (frame) each(frame);
    else await ring.dataAfter(tail);
  }
}

/**
 * The sandbox's half, beside the process's worker (in the frame). `onEnd` is told when the kernel has ended the
 * process (its worker is then to be ended). Returns what stops it; `crash` sends why the process's worker failed.
 */
export function sandboxHalf(sab: SharedArrayBuffer, port: MessagePort, onEnd: () => void, onWords: (words: [number, number, number, number, number]) => void = () => {}): { stop(): void; crash(why: string): void; thread(image: unknown): void; surface(op: SurfaceOp): void } {
  const header = new Int32Array(sab, 0, HEADER_WORDS);
  const requests = new Ring(sab, "request");
  const replies = new Writer(new Ring(sab, "reply"));
  let stopped = false;
  let seq = 0;
  const last = new Int32Array(REPORT.length + 1);
  const words = (into: Int32Array) => { for (let i = 0; i < REPORT.length; i++) into[i] = Atomics.load(header, REPORT[i]!); into[REPORT.length] = seq; };
  const send = (frame: Uint8Array | null) => {
    const message = new Uint8Array(REPORT_BYTES + (frame?.length ?? 0));
    const report = new Int32Array(message.buffer, 0, REPORT.length + 1);
    words(report);
    last.set(report);
    if (frame) message.set(frame, REPORT_BYTES);
    port.postMessage(message, [message.buffer]);
  };
  port.onmessage = (event: MessageEvent<Uint8Array | PortControl>) => {
    const data = event.data;
    if (data instanceof Uint8Array) return replies.write(data);
    if ("sig" in data && typeof data.sig === "number" && typeof data.seq === "number") {
      seq = data.seq;
      Atomics.or(header, SIGNALS, data.sig);
      Atomics.notify(header, SIGNALS);
    } else if ("unsig" in data && typeof data.unsig === "number") {
      Atomics.and(header, SIGNALS, ~data.unsig);
    } else if ("parent" in data && typeof data.parent === "number") {
      Atomics.store(header, PARENT_WORD, data.parent);
    } else if ("end" in data) {
      stop();
      onEnd();
    } else if ("surfaceWords" in data && Array.isArray(data.surfaceWords)) onWords(data.surfaceWords);
  };
  const now = new Int32Array(REPORT.length + 1);
  const timer = setInterval(() => {
    words(now);
    if (now.some((w, i) => w !== last[i])) send(null);
  }, WORDS_EVERY_MS);
  void readEach(requests, send, () => stopped);
  function stop(): void {
    if (stopped) return;
    stopped = true;
    replies.stopped = true;
    clearInterval(timer);
    port.onmessage = null;
    port.close();
    // (Wakes the reading loop's wait, so that it ends.)
    Atomics.notify(requests.i32, requests.tail);
  }
  return {
    stop,
    crash(why) { if (!stopped) port.postMessage({ crash: why } satisfies PortControl); stop(); },
    // (On the same port as the calls, so before the start-thread that follows it.)
    thread(image) { if (!stopped) port.postMessage({ thread: image } satisfies PortControl); },
    surface(op) { if (!stopped) port.postMessage({ surface: op } satisfies PortControl, op.op === "present" ? [op.pixels.buffer] : []); },
  };
}

/**
 * The kernel's half, in the kernel worker, on the call buffer the kernel serves (`sab`). `onCrash` is told why the
 * process's worker failed, as the sandbox said; `onThread` what a Worker hands over for a thread it is about to start;
 * `onSurface` a pixel surface's making, presents and end, with how to send its words back. Returns what stops it (and
 * tells the sandbox to end the process).
 */
export function kernelHalf(sab: SharedArrayBuffer, port: MessagePort, onCrash: (why: string) => void, onThread: (image: unknown) => void = () => {}, onSurface: (op: SurfaceOp, words: (w: [number, number, number, number, number]) => void) => void = () => {}): () => void {
  const header = new Int32Array(sab, 0, HEADER_WORDS);
  const requests = new Writer(new Ring(sab, "request"));
  const replies = new Ring(sab, "reply");
  let stopped = false;
  /** Signals sent to the sandbox and not yet seen taken, and the number of the sending that last sent each. */
  let sent = 0, seq = 0;
  const sentAt = new Int32Array(32);

  port.onmessage = (event: MessageEvent<Uint8Array | PortControl>) => {
    const data = event.data;
    if (data instanceof Uint8Array) {
      if (data.byteLength < REPORT_BYTES || data.byteOffset % 4 !== 0) return;
      const report = new Int32Array(data.buffer, data.byteOffset, REPORT.length + 1);
      // (Word 4, the signals, is the kernel's to set: only what the process has taken is cleared.)
      for (let i = 1; i < REPORT.length; i++) Atomics.store(header, REPORT[i]!, report[i]!);
      taken(report[0]!, report[REPORT.length]!);
      if (data.byteLength > REPORT_BYTES) requests.write(data.subarray(REPORT_BYTES));
    } else if ("crash" in data && typeof data.crash === "string") {
      onCrash(data.crash);
    } else if ("thread" in data) {
      onThread(data.thread);
    } else if ("surface" in data && data.surface && typeof data.surface === "object") {
      onSurface(data.surface, (w) => { if (!stopped) port.postMessage({ surfaceWords: w } satisfies PortControl); });
    }
  };

  /** The process's word is `word`, having been sent everything up to sending `upTo`: what it has cleared since is taken. */
  function taken(word: number, upTo: number): void {
    let gone = 0;
    for (let bits = sent & ~word; bits; bits &= bits - 1) {
      const bit = bits & -bits;
      if (sentAt[31 - Math.clz32(bit)]! <= upTo) gone |= bit;
    }
    if (!gone) return;
    sent &= ~gone;
    Atomics.and(header, SIGNALS, ~gone);
  }

  // The kernel's word: what it raises goes to the sandbox, and what it takes back itself (a default action) too.
  void (async () => {
    while (!stopped) {
      const word = Atomics.load(header, SIGNALS);
      const fresh = word & ~sent, withdrawn = sent & ~word;
      if (fresh) {
        seq++;
        for (let bits = fresh; bits; bits &= bits - 1) sentAt[31 - Math.clz32(bits & -bits)] = seq;
        sent |= fresh;
        port.postMessage({ sig: fresh, seq } satisfies PortControl);
      }
      if (withdrawn) {
        sent &= ~withdrawn;
        port.postMessage({ unsig: withdrawn } satisfies PortControl);
      }
      const w = Atomics.waitAsync(header, SIGNALS, word);
      if (w.async) await w.value;
    }
  })();

  // Its parent's end, which the kernel says once and wakes this for.
  void (async () => {
    const w = Atomics.waitAsync(header, PARENT_WORD, 0);
    if (w.async) await w.value;
    if (!stopped) port.postMessage({ parent: Atomics.load(header, PARENT_WORD) } satisfies PortControl);
  })();

  void readEach(replies, (frame) => port.postMessage(frame, [frame.buffer]), () => stopped);

  return () => {
    if (stopped) return;
    stopped = true;
    requests.stopped = true;
    port.postMessage({ end: true } satisfies PortControl);
    port.onmessage = null;
    port.close();
    // (Wakes this half's own waits, so that they end. Nobody else waits on these words in this worker.)
    Atomics.notify(header, SIGNALS);
    Atomics.notify(header, PARENT_WORD);
    Atomics.notify(replies.i32, replies.tail);
  };
}
