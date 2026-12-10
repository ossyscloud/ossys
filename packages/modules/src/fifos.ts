// Named pipes (mkfifo). A filing system keeps
// only the name, a node of kind `fifo` with an inode; FileSwitch, which every open by path passes
// through, keeps the pipe, by device and inode as it keeps the locks, while anything has it open.
// The pipe is the kernel's (`createFifo`): every open is an end of its own, and the last end going
// throws away what was left in it. The rules for opening are here, as Linux has them: a read-only
// open waits for a writer and a write-only open for a reader (a signal ends the wait), unless
// O_NONBLOCK, when a read-only open returns at once and a write-only one with no reader is ENXIO;
// O_RDWR never waits.
import { err, FsOpenFlags, ok, type Caller, type FsDescriptorImpl, type FsErrno, type FsStat, type Result } from "@ossys/abi";
import type { Fifo, ModuleContext } from "@ossys/kernel";

interface Named { pipe: Fifo; readerOpens: number; writerOpens: number; waiting: (() => void)[] }

export function createFifos(make: NonNullable<ModuleContext["fifo"]>) {
  const table = new Map<string, Named>();
  const wake = (n: Named) => { for (const w of n.waiting.splice(0)) w(); };
  /** Waits until `ready()`, or a signal for the caller ("intr"). */
  const until = (n: Named, ready: () => boolean, caller: Caller): Promise<boolean> => ready() ? Promise.resolve(true) : new Promise((resolve) => {
    const check = () => {
      if (!ready()) { n.waiting.push(check); return; }
      forget();
      resolve(true);
    };
    const forget = caller.onInterrupt(() => {
      const i = n.waiting.indexOf(check);
      if (i >= 0) n.waiting.splice(i, 1);
      resolve(false);
    });
    n.waiting.push(check);
  });

  return {
    /** Opens the named pipe `st` is the stat of. */
    async open(st: FsStat, flags: number, caller: Caller | undefined): Promise<Result<FsDescriptorImpl, FsErrno>> {
      const key = `${st.dev}:${st.ino}`;
      let n = table.get(key);
      if (!n) {
        const made: Named = { pipe: make({ ...st, size: 0n }, () => { if (table.get(key) === made) table.delete(key); }), readerOpens: 0, writerOpens: 0, waiting: [] };
        table.set(key, n = made);
      }
      const read = (flags & FsOpenFlags.read) !== 0, write = (flags & FsOpenFlags.write) !== 0;
      const nonblock = (flags & FsOpenFlags.nonblock) !== 0;
      const gone = () => { if (n.pipe.readers === 0 && n.pipe.writers === 0 && table.get(key) === n) table.delete(key); };
      if (write && !read && nonblock && n.pipe.readers === 0) { gone(); return err("nxio"); }
      const end = n.pipe.open(read, write);
      if (read) n.readerOpens++;
      if (write) n.writerOpens++;
      wake(n);
      if (read === write || nonblock || !caller) return ok(end);
      // Wait for the other end: one there now, or one that came and went while this waited.
      const since = read ? n.writerOpens : n.readerOpens;
      const ready = read ? () => n.pipe.writers > 0 || n.writerOpens !== since : () => n.pipe.readers > 0 || n.readerOpens !== since;
      if (await until(n, ready, caller)) return ok(end);
      end.drop?.();
      return err("intr");
    },
  };
}
