// The answering end of a call buffer: the kernel's, for a process's calls, and a module's in a
// worker of its own, for the calls the kernel passes on to it.
import type { Reply } from "./client.ts";
import { parseRequest, replyHeader, Ring } from "./ring.ts";

const utf8 = new TextEncoder();

export type CallHandler = (methodId: number, handle: number, args: Uint8Array) => Promise<Reply | null>;

export class Endpoint {
  readonly #requests: Ring;
  readonly #replies: Ring;
  readonly #handler: CallHandler;
  readonly #backlog: Uint8Array[][] = [];
  #flushing = false;
  #stopped = false;

  constructor(sab: SharedArrayBuffer, handler: CallHandler) {
    this.#requests = new Ring(sab, "request");
    this.#replies = new Ring(sab, "reply");
    this.#handler = handler;
    void this.#serve();
  }

  async #serve(): Promise<void> {
    while (!this.#stopped) {
      const tail = this.#requests.sampleTail();
      const frame = this.#requests.tryRead();
      if (!frame) {
        await this.#requests.dataAfter(tail);
        continue;
      }
      const req = parseRequest(frame);
      if (!req) continue;
      // Calls run concurrently: a read blocked on the console must not hold up the rest.
      void this.#handler(req.methodId, req.handle, req.args).then((reply) => {
        if (reply) this.#send(req.callId, reply);
      });
    }
  }

  #send(callId: number, reply: Reply): void {
    if (this.#stopped) return;
    if (reply.payload.length + 5 > this.#replies.maxFrame) {
      reply = { status: "too-large", payload: utf8.encode("reply does not fit in the reply ring") };
    }
    this.#backlog.push([replyHeader(callId, reply.status), reply.payload]);
    if (!this.#flushing) void this.#flush();
  }

  async #flush(): Promise<void> {
    this.#flushing = true;
    while (this.#backlog.length > 0 && !this.#stopped) {
      const head = this.#replies.sampleHead();
      if (this.#replies.tryWrite(...this.#backlog[0]!)) this.#backlog.shift();
      else await this.#replies.roomAfter(head);
    }
    this.#flushing = false;
  }

  /** Stops serving. Called when the caller at the other end has gone. */
  stop(): void {
    this.#stopped = true;
    this.#backlog.length = 0;
    // Wake our own waits so their promises settle and the buffer can be collected.
    Atomics.notify(this.#requests.i32, this.#requests.tail);
    Atomics.notify(this.#replies.i32, this.#replies.head);
  }
}
