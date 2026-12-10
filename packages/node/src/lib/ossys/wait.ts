// A wait on the desktop that keeps the event loop turning (../../loop.ts): the Wimp's poll (or poll-input) is made one
// of the loop's watches, so that it waits in the kernel together with the program's descriptors, sockets, children and
// timers, in the one `core.first` the loop makes. A wait the loop abandons for another (a timer due, a socket ready)
// costs nothing: the kernel abandons the others' calls as a signal would, and no event is taken. The call is made
// and its answer read by the shared runtime itself (native.ts's capture and replay), so the event is the same object
// the blocking form gives.
import { FsReadiness, type FsErrno, type Result } from "../../../../abi/src/process.ts";
import { loop, type Watch } from "../../loop.ts";
import { capture, replay } from "./native.ts";

/**
 * What `wait(ms)` gives, waiting with the event loop rather than holding it: `wait` is the blocking form (it waits
 * up to ms, -1 for no limit, and gives `empty` for nothing, a signal included), `isEmpty` tells that apart.
 * Calls made while one is waiting wait their turn.
 */
export function waiter<T>(wait: (ms: number) => T, isEmpty: (v: T) => boolean, empty: () => T): (timeoutMs?: number) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  const once = (timeoutMs: number): Promise<T> => {
    if (timeoutMs === 0) return Promise.resolve(wait(0));
    return new Promise<T>((resolve, reject) => {
      let got: T | undefined;
      let failure: unknown;
      // What an answer means to the loop: readable when it carried something, nothing when the time ran out or a
      // signal came (the loop takes signals itself), failed with the error kept.
      const read = (take: () => T): number => {
        try {
          const v = take();
          if (isEmpty(v)) return 0;
          got = v;
          return FsReadiness.readable;
        } catch (e) {
          failure = e;
          return FsReadiness.failed;
        }
      };
      // The loop asks a watch's `desc` to poll (one watch alone), or to prepare its poll for core.all and core.first.
      const desc = {
        poll: (_want: number, ms: number): Result<number, FsErrno> => ({ ok: true, value: read(() => wait(ms)) }),
        client: {
          prepare: (_stub: unknown, _method: string, args: readonly unknown[]) => ({
            call: capture(() => wait(Number(args[1]))),
            answer: (status: number, payload: Uint8Array): Result<number, FsErrno> => ({ ok: true, value: read(() => replay(status, payload, () => wait(-1))) }),
          }),
        },
      };
      let timer: unknown;
      const w: Watch = {
        desc: desc as unknown as Watch["desc"],
        want: FsReadiness.readable,
        refed: true,
        ready: () => {
          loop.unwatch(w);
          if (timer) loop.clearTimer(timer);
          if (got !== undefined) resolve(got);
          else reject(failure);
        },
      };
      loop.watch(w);
      if (timeoutMs > 0) timer = loop.timer(() => { loop.unwatch(w); resolve(empty()); }, timeoutMs, [], false);
    });
  };
  return (timeoutMs = -1) => {
    const p = queue.then(() => once(timeoutMs));
    queue = p.catch(() => {});
    return p;
  };
}
