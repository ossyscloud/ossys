/// <reference lib="webworker" />
// The helper that owns a process's video decoders (WebCodecs; vdec.ts says why it is a worker of its own, and what
// the control block is). It is given the program's memory and the control block once, and after that is driven only
// through the block: it sleeps on the request's number (Atomics.waitAsync, so its event loop runs and the decoders'
// callbacks come), does what is asked, writes the answer and wakes the caller. Between requests it keeps each
// decoder's words current: pictures waiting, chunks not yet decoded, the first waiting picture's shape and time.
//
// A picture stays the browser's (a VideoFrame) until the program takes it: then its planes are copied to where the
// program said, in the program's own memory, and it is closed. A decoder that fails (its error callback, a chunk it
// refuses, a configuration the browser will not have) closes what it holds and says so in its state: the program
// decodes by itself from there.
import { CTL, OP, SLOT, STATE } from "./vdec.ts";

declare const self: DedicatedWorkerGlobalScope;

const ENOENT = 2, EIO = 5, EBADF = 9, EINVAL = 22, EMFILE = 24, ENOTSUP = 95;
/** The formats a picture may come in, as ossys/vdec.h numbers them, and how many planes each has. */
const FORMATS: Record<string, [code: number, planes: number]> = {
  I420: [1, 3], I420A: [2, 4], I422: [3, 3], I444: [4, 3], NV12: [5, 2], RGBA: [6, 1], RGBX: [7, 1], BGRA: [8, 1], BGRX: [9, 1],
  I420P10: [10, 3], I422P10: [11, 3], I444P10: [12, 3],
};
// (The numbers ISO/IEC 23091-2 gives them, which are FFmpeg's too; 0: not said.)
const MATRIX: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, "bt2020-ncl": 9 };
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, "iec61966-2-1": 13, pq: 16, hlg: 18 };

interface Decoder {
  base: number;
  dec: VideoDecoder;
  config: VideoDecoderConfig;
  frames: VideoFrame[];
  /** The next chunk must be a key frame (after a configure, a reset or a drain): others are left out. */
  needKey: boolean;
  /** A drain's flush has finished: the end, once the pictures waiting are taken. */
  drained: boolean;
  /** Test only: fail after this many pictures (0: never). */
  failAfter: number;
  error: string;
}

self.onmessage = (message: MessageEvent<{ ctl: SharedArrayBuffer; memory: WebAssembly.Memory }>) => {
  const { ctl, memory } = message.data;
  const w = new Int32Array(ctl);
  if (typeof VideoDecoder !== "function" || typeof Atomics.waitAsync !== "function") {
    Atomics.store(w, CTL.ALIVE, -1);
    self.postMessage("none");
    return;
  }
  const decoders = new Map<number, Decoder>();
  let sharedData = true;
  const bytes = (at: number, length: number): Uint8Array => {
    const buffer = memory.buffer;
    if (at < 0 || length < 0 || at + length > buffer.byteLength) throw new RangeError("outside the program's memory");
    return new Uint8Array(buffer, at, length);
  };
  const text = (at: number): string => {
    const all = new Uint8Array(memory.buffer);
    let end = at;
    while (end < all.length && end - at < 256 && all[end] !== 0) end++;
    return new TextDecoder().decode(all.slice(at, end));
  };
  const event = (d: Decoder) => { Atomics.add(w, d.base + SLOT.EVENT, 1); Atomics.notify(w, d.base + SLOT.EVENT); };
  /** The first waiting picture's shape, time and colours, into the decoder's words. */
  const head = (d: Decoder) => {
    const f = d.frames[0];
    if (!f) return;
    const b = d.base, c = f.colorSpace;
    Atomics.store(w, b + SLOT.FORMAT, f.format ? FORMATS[f.format]?.[0] ?? 0 : 0);
    Atomics.store(w, b + SLOT.WIDTH, f.visibleRect?.width ?? f.codedWidth);
    Atomics.store(w, b + SLOT.HEIGHT, f.visibleRect?.height ?? f.codedHeight);
    Atomics.store(w, b + SLOT.TS_LOW, f.timestamp | 0);
    Atomics.store(w, b + SLOT.TS_HIGH, Math.floor(f.timestamp / 4294967296));
    Atomics.store(w, b + SLOT.MATRIX, c.matrix ? MATRIX[c.matrix] ?? 0 : 0);
    Atomics.store(w, b + SLOT.RANGE, c.fullRange === true ? 2 : c.fullRange === false ? 1 : 0);
    Atomics.store(w, b + SLOT.PRIMARIES, c.primaries ? PRIMARIES[c.primaries] ?? 0 : 0);
    Atomics.store(w, b + SLOT.TRANSFER, c.transfer ? TRANSFER[c.transfer] ?? 0 : 0);
  };
  const drop = (d: Decoder) => { for (const f of d.frames) f.close(); d.frames.length = 0; Atomics.store(w, d.base + SLOT.FRAMES, 0); };
  const fail = (d: Decoder, why: string) => {
    if (Atomics.load(w, d.base + SLOT.STATE) === STATE.FAILED || decoders.get(d.base) !== d) return;
    d.error = why;
    drop(d);
    try { if (d.dec.state !== "closed") d.dec.close(); } catch { /* closed already */ }
    Atomics.store(w, d.base + SLOT.STATE, STATE.FAILED);
    event(d);
  };
  const make = (d: Decoder): VideoDecoder => {
    const dec = new VideoDecoder({
      output: (f) => {
        if (d.dec !== dec || Atomics.load(w, d.base + SLOT.STATE) === STATE.FAILED) { f.close(); return; }
        d.frames.push(f);
        if (d.frames.length === 1) head(d);
        Atomics.add(w, d.base + SLOT.FRAMES, 1);
        const out = Atomics.add(w, d.base + SLOT.OUT, 1) + 1;
        event(d);
        if (d.failAfter && out >= d.failAfter) fail(d, "made to fail, for a test");
      },
      error: (e) => { if (d.dec === dec) fail(d, String(e)); },
    });
    dec.addEventListener("dequeue", () => { if (d.dec === dec) { Atomics.store(w, d.base + SLOT.QUEUE, dec.decodeQueueSize); event(d); } });
    return dec;
  };
  const configOf = (codec: number, width: number, height: number, desc: number, descLength: number, flags: number): VideoDecoderConfig => ({
    codec: text(codec), ...(width > 0 && height > 0 ? { codedWidth: width, codedHeight: height } : {}),
    ...(descLength > 0 ? { description: bytes(desc, descLength).slice() } : {}),
    hardwareAcceleration: flags & 1 ? "prefer-software" : flags & 2 ? "prefer-hardware" : "no-preference",
  });
  const supported = async (config: VideoDecoderConfig): Promise<boolean> => {
    try { return (await VideoDecoder.isConfigSupported(config)).supported === true; } catch { return false; }
  };

  const ops: Record<number, (a: number, b: number, c: number, d: number, e: number, f: number) => number | Promise<number>> = {
    // (codec, width, height, description, its length, flags): a decoder's number, once the browser has said it will decode that.
    [OP.OPEN]: async (codec, width, height, desc, descLength, flags) => {
      let base = -1;
      for (let i = 0; i < CTL.MOST && base < 0; i++) if (Atomics.load(w, CTL.SLOTS + i * CTL.SLOT_WORDS + SLOT.STATE) === STATE.FREE) base = CTL.SLOTS + i * CTL.SLOT_WORDS;
      if (base < 0) return -EMFILE;
      const config = configOf(codec, width, height, desc, descLength, flags);
      if (!(await supported(config))) return -ENOTSUP;
      const d: Decoder = { base, config, frames: [], needKey: true, drained: false, failAfter: flags >>> 8, error: "", dec: null as unknown as VideoDecoder };
      d.dec = make(d);
      try { d.dec.configure(config); } catch { return -ENOTSUP; }
      for (let i = 1; i < CTL.SLOT_WORDS; i++) Atomics.store(w, base + i, 0);
      Atomics.store(w, base + SLOT.STATE, STATE.OPEN);
      decoders.set(base, d);
      return (base - CTL.SLOTS) / CTL.SLOT_WORDS + 1;
    },
    // (decoder, codec, width, height, description, its length): the stream changes: what was sent is decoded first, its pictures kept.
    [OP.CONFIGURE]: async (id, codec, width, height, desc, descLength) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      const config = { ...configOf(codec, width, height, desc, descLength, 0), hardwareAcceleration: d.config.hardwareAcceleration ?? "no-preference" };
      if (!(await supported(config))) { fail(d, "the browser will not decode the stream's new configuration"); return -ENOTSUP; }
      try { await d.dec.flush(); d.dec.configure(config); } catch (e) { fail(d, String(e)); return -EIO; }
      d.config = config; d.needKey = true;
      return 0;
    },
    // (decoder, data, its length, the time's low and high words, key frame)
    [OP.SEND]: (id, at, length, low, high, key) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      if (Atomics.load(w, d.base + SLOT.STATE) !== STATE.OPEN) return -EIO;
      if (d.needKey && !key) return 0;
      try {
        const data = bytes(at, length);
        let chunk: EncodedVideoChunk;
        const init = (view: Uint8Array): EncodedVideoChunkInit => ({ type: key ? "key" : "delta", timestamp: high * 4294967296 + (low >>> 0), data: view as Uint8Array<ArrayBuffer> });
        // (Straight from the program's memory where the browser reads shared memory; copied once where it will not.)
        if (sharedData) { try { chunk = new EncodedVideoChunk(init(data)); } catch { sharedData = false; chunk = new EncodedVideoChunk(init(data.slice())); } }
        else chunk = new EncodedVideoChunk(init(data.slice()));
        d.dec.decode(chunk);
        d.needKey = false;
        Atomics.store(w, d.base + SLOT.QUEUE, d.dec.decodeQueueSize);
      } catch (e) { fail(d, String(e)); return -EIO; }
      return 0;
    },
    // (decoder, the planes, how many): the first waiting picture copied to them and let go; no planes, only let go.
    // A plane is three words: where its first row goes, the bytes from one row to the next, and its rows.
    [OP.TAKE]: async (id, planes, count) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      const f = d.frames[0];
      if (!f) return Atomics.load(w, d.base + SLOT.STATE) === STATE.FAILED ? -EIO : -ENOENT;
      let r = 0;
      if (count > 0) {
        try {
          if (!f.format || FORMATS[f.format]?.[1] !== count) throw new RangeError("not that picture's planes");
          const p = new Int32Array(memory.buffer, planes, count * 3).slice();
          let from = Infinity, to = 0;
          for (let i = 0; i < count; i++) {
            const at = p[i * 3]! >>> 0, stride = p[i * 3 + 1]!, rows = p[i * 3 + 2]!;
            if (stride <= 0 || rows <= 0) throw new RangeError("not a plane");
            from = Math.min(from, at); to = Math.max(to, at + stride * rows);
          }
          const layout = Array.from({ length: count }, (_, i) => ({ offset: (p[i * 3]! >>> 0) - from, stride: p[i * 3 + 1]! }));
          await f.copyTo(bytes(from, to - from) as Uint8Array<ArrayBuffer>, { layout });
        } catch (e) { d.error = String(e); r = e instanceof RangeError ? -EINVAL : -EIO; }
      }
      // (It may have failed while the copy was made: then its pictures are gone already.)
      if (d.frames[0] === f) {
        f.close();
        d.frames.shift();
        Atomics.sub(w, d.base + SLOT.FRAMES, 1);
        head(d);
        if (d.drained && d.frames.length === 0 && Atomics.load(w, d.base + SLOT.STATE) === STATE.DRAINING) Atomics.store(w, d.base + SLOT.STATE, STATE.ENDED);
        event(d);
      }
      if (r === -EIO) fail(d, d.error);
      return r;
    },
    // (decoder): no more is coming: what was sent is decoded, and after its pictures the decoder says it has ended.
    [OP.DRAIN]: (id) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      if (Atomics.load(w, d.base + SLOT.STATE) !== STATE.OPEN) return Atomics.load(w, d.base + SLOT.STATE) === STATE.FAILED ? -EIO : 0;
      Atomics.store(w, d.base + SLOT.STATE, STATE.DRAINING);
      d.drained = false;
      const dec = d.dec;
      dec.flush().then(() => {
        if (d.dec !== dec || Atomics.load(w, d.base + SLOT.STATE) !== STATE.DRAINING) return;
        d.drained = true; d.needKey = true;
        if (d.frames.length === 0) Atomics.store(w, d.base + SLOT.STATE, STATE.ENDED);
        event(d);
      }, (e: unknown) => { if (d.dec === dec && Atomics.load(w, d.base + SLOT.STATE) === STATE.DRAINING) fail(d, String(e)); });
      return 0;
    },
    // (decoder): a seek: what was sent and not yet taken is forgotten, and the next chunk is a key frame.
    [OP.RESET]: (id) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      if (Atomics.load(w, d.base + SLOT.STATE) === STATE.FAILED) return -EIO;
      try {
        // (A new decoder, not reset(): the pictures an old one still gives are then told apart, and let go.)
        const old = d.dec;
        d.dec = make(d);
        try { old.close(); } catch { /* closed already */ }
        drop(d);
        d.dec.configure(d.config);
      } catch (e) { fail(d, String(e)); return -EIO; }
      d.needKey = true; d.drained = false;
      Atomics.store(w, d.base + SLOT.QUEUE, 0);
      Atomics.store(w, d.base + SLOT.STATE, STATE.OPEN);
      event(d);
      return 0;
    },
    [OP.CLOSE]: (id) => {
      const d = decoder(id);
      if (!d) return -EBADF;
      decoders.delete(d.base);
      drop(d);
      try { if (d.dec.state !== "closed") d.dec.close(); } catch { /* closed already */ }
      Atomics.store(w, d.base + SLOT.STATE, STATE.FREE);
      event(d);
      return 0;
    },
    // (decoder, a buffer, its length): why it failed, as text; the length written.
    [OP.ERROR]: (id, at, length) => {
      const d = decoder(id);
      if (!d || length <= 0) return -EBADF;
      const said = new TextEncoder().encode(d.error).subarray(0, length - 1);
      const to = bytes(at, length);
      to.set(said); to[said.length] = 0;
      return said.length;
    },
  };
  const decoder = (id: number): Decoder | undefined => decoders.get(CTL.SLOTS + (id - 1) * CTL.SLOT_WORDS);

  void (async () => {
    let last = Atomics.load(w, CTL.REQ);
    Atomics.store(w, CTL.ALIVE, 1);
    self.postMessage("serving");
    for (;;) {
      const waited = Atomics.waitAsync(w, CTL.REQ, last);
      if (waited.async) await waited.value;
      const seq = Atomics.load(w, CTL.REQ);
      if (seq === last) continue;
      let result: number;
      try {
        const a = (i: number) => w[CTL.ARG + i]!;
        const op = ops[w[CTL.OP]!];
        result = op ? await op(a(0), a(1), a(2), a(3), a(4), a(5)) : -EINVAL;
      } catch (e) { result = e instanceof RangeError ? -EINVAL : -EIO; }
      last = seq;
      Atomics.store(w, CTL.RESULT, result);
      Atomics.store(w, CTL.ACK, seq);
      Atomics.notify(w, CTL.ACK);
    }
  })();
};
