// Where the time goes of a program that computes on the graphics card: the helper's part of the measurement that
// `ask --times` prints (docs/ref/graphics.md, "Where the time goes"). Fetched only when a program asks for it by
// OSSYS_WEBGPU_TIMES in its environment, so that it costs nothing otherwise. What the program sees of its own time is
// added up in ossys_webgpu.c; here are the helper's work, its waits for the browser, and the card's own time, by
// timestamps round each compute pass (a "timestamp-query" device; Chrome rounds them to a tenth of a millisecond, which
// evens out over many). All goes into a block of doubles in the program's memory, the numbers TIMES has.
import { TIMES } from "./webgpu.ts";

const QUERIES = 4096, SPARE = 512;

export class Times {
  readonly f: Float64Array;
  /** Whether each dispatch is a pass of its own, so that each shader's time is known (it slows the whole a little). */
  apart = false;
  #set: GPUQuerySet | null = null;
  #used = 0;
  #names: string[] = [];
  #last = 0n;
  #coming: Promise<void>[] = [];
  readonly #by = new Map<string, [ms: number, count: number]>();

  constructor(memory: ArrayBufferLike, at: number) { this.f = new Float64Array(memory, at, TIMES.HELPER_END); }

  add(what: number, much: number): void { this.f[what]! += much; }

  /** What a compute pass begins with: two queries for it, if the device has them. */
  pass(d: GPUDevice, name = ""): GPUComputePassDescriptor | undefined {
    if (!d.features.has("timestamp-query")) return undefined;
    this.#set ??= d.createQuerySet({ type: "timestamp", count: QUERIES });
    if (this.#used + 2 > QUERIES) return undefined;
    this.#names.push(name);
    this.#used += 2;
    return { timestampWrites: { querySet: this.#set, beginningOfPassWriteIndex: this.#used - 2, endOfPassWriteIndex: this.#used - 1 } };
  }
  /** After each submission: the queries are read back when few are left. */
  submitted(d: GPUDevice): void { if (this.#used > QUERIES - SPARE) this.#collect(d); }

  #collect(d: GPUDevice): void {
    const set = this.#set, names = this.#names, size = this.#used * 8;
    this.#set = null; this.#names = []; this.#used = 0;
    if (!set || size === 0) return;
    const on = d.createBuffer({ size, usage: 0x200 | 0x4 /* QUERY_RESOLVE, COPY_SRC */ }), back = d.createBuffer({ size, usage: 0x8 | 0x1 /* COPY_DST, MAP_READ */ }), e = d.createCommandEncoder();
    e.resolveQuerySet(set, 0, size / 8, on, 0);
    e.copyBufferToBuffer(on, 0, back, 0, size);
    d.queue.submit([e.finish()]);
    this.#coming.push(back.mapAsync(1).then(() => {
      const t = new BigUint64Array(back.getMappedRange());
      names.forEach((name, i) => {
        const from = t[i * 2]!, to = t[i * 2 + 1]!;
        if (from === 0n || to < from) return;
        const ms = Number(to - from) / 1e6;
        this.add(TIMES.CARD_BUSY, ms);
        this.add(TIMES.CARD_PASSES, 1);
        if (this.#last !== 0n && from > this.#last) this.add(TIMES.CARD_IDLE, Number(from - this.#last) / 1e6);
        this.#last = to;
        if (name) { const b = this.#by.get(name) ?? [0, 0]; b[0] += ms; b[1]++; this.#by.set(name, b); }
      });
      set.destroy(); on.destroy(); back.destroy();
    }).catch(() => { /* the device went: what there is stays */ }));
  }

  /** All that was measured is in the block; the shaders' times, the longest first, as lines in `text`. Then all begins anew, with `apart` as asked. */
  async read(d: GPUDevice | null, text: Uint8Array, apart: boolean): Promise<void> {
    if (d) this.#collect(d);
    await Promise.all(this.#coming);
    this.#coming = [];
    const lines = [...this.#by].sort((a, b) => b[1][0] - a[1][0]).slice(0, 12).map(([name, [ms, n]]) => `${ms.toFixed(3)} ${n} ${name}\n`).join("");
    text.fill(0);
    text.set(new TextEncoder().encode(lines).subarray(0, text.length - 1));
    this.#by.clear();
    this.#last = 0n;
    this.apart = apart;
  }
}
