// The kernel's ring of messages, read by `modules.messages` and so by /proc/kmsg and dmesg.
// What the kernel and its modules log, from the kernel's first moment: each with a sequence number, a
// time in microseconds since the kernel started (strictly increasing, so a reader knows what is new),
// a level (syslog's: 0 emerg ... 7 debug), a source (a module's title) and its text.

export interface LogEntry { seq: bigint; timeUs: bigint; level: number; source: string; text: string }

/** Syslog's levels, by name. */
export const LEVEL = { err: 3, warning: 4, notice: 5, info: 6, debug: 7 } as const;
const MOST_TEXT = 4096;

export class KernelLog {
  readonly #entries: LogEntry[] = [];
  #bytes = 0;
  #seq = 0n;
  #last = -1;
  readonly #origin = performance.now();

  /** Holds at most `limit` bytes of text (counted as UTF-16 units, with a little for each entry). */
  readonly limit: number;
  constructor(limit = 256 * 1024) { this.limit = limit; }

  add(source: string, level: number, text: string): void {
    let us = Math.floor((performance.now() - this.#origin) * 1000);
    if (us <= this.#last) us = this.#last + 1;
    this.#last = us;
    const cut = text.length > MOST_TEXT ? `${text.slice(0, MOST_TEXT)}...` : text;
    this.#entries.push({ seq: ++this.#seq, timeUs: BigInt(us), level, source, text: cut });
    this.#bytes += 32 + source.length + cut.length;
    while (this.#bytes > this.limit && this.#entries.length > 1) {
      const gone = this.#entries.shift()!;
      this.#bytes -= 32 + gone.source.length + gone.text.length;
    }
  }

  /** The messages after sequence number `after` (0: all there are). */
  since(after: bigint): LogEntry[] {
    const first = this.#entries.findIndex((e) => e.seq > after);
    return first < 0 ? [] : this.#entries.slice(first);
  }
}
