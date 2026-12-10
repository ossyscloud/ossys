// memory-section: tells the personality how to make a threaded program's memory.
//
// A program built with `ossys-cc -pthread` imports its memory (env.memory, shared), so that every
// thread's instance runs on the same one. Whoever instantiates it must
// make that memory first, at least as large as the import asks and no larger than its maximum, and
// JavaScript cannot read an import's limits. So they are written into a custom section,
// "ossys.memory": two little-endian u32s, the initial and the maximum size in 64 KiB pages.
//
// Usage: node memory-section.ts <file.wasm>   (rewritten in place; an existing section is replaced)
import { readFileSync, writeFileSync } from "node:fs";

const NAME = "ossys.memory";
const file = process.argv[2];
if (!file) throw new Error("usage: memory-section <file.wasm>");
const wasm = readFileSync(file);
if (wasm.readUInt32LE(0) !== 0x6d736100) throw new Error(`${file} is not a WebAssembly binary`);

function leb(buf: Uint8Array, at: number): [number, number] {
  let value = 0, shift = 0;
  for (;;) {
    const b = buf[at++]!;
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(b & 0x80)) return [value, at];
  }
}
function unsigned(n: number): number[] {
  const out: number[] = [];
  do {
    const b = n & 0x7f;
    n = Math.floor(n / 128);
    out.push(n ? b | 0x80 : b);
  } while (n);
  return out;
}

const kept: Uint8Array[] = [wasm.subarray(0, 8)];
let limits: [number, number] | null = null;
for (let at = 8; at < wasm.length;) {
  const id = wasm[at]!;
  const [size, start] = leb(wasm, at + 1);
  const body = wasm.subarray(start, start + size);
  const end = start + size;
  if (id === 0) {
    const [len, p] = leb(body, 0);
    if (Buffer.from(body.subarray(p, p + len)).toString("utf8") === NAME) { at = end; continue; }
  }
  if (id === 2) {
    let [count, p] = leb(body, 0);
    const name = (): string => { const [len, s] = leb(body, p); p = s + len; return Buffer.from(body.subarray(s, p)).toString("utf8"); };
    while (count-- > 0) {
      const module = name(), field = name();
      const kind = body[p++]!;
      if (kind === 0) p = leb(body, p)[1];
      else if (kind === 1) { p++; const flags = body[p++]!; p = leb(body, p)[1]; if (flags & 1) p = leb(body, p)[1]; }
      else if (kind === 2) {
        const flags = body[p++]!;
        let initial: number, maximum = 65536;
        [initial, p] = leb(body, p);
        if (flags & 1) [maximum, p] = leb(body, p);
        if (module === "env" && field === "memory") limits = [initial, maximum];
      } else if (kind === 3) p += 2;
      else if (kind === 4) { p++; p = leb(body, p)[1]; }
      else throw new Error(`memory-section: unknown import kind ${kind}`);
    }
  }
  kept.push(wasm.subarray(at, end));
  at = end;
}
if (!limits) throw new Error(`${file} does not import its memory (was it linked with -pthread?)`);
const payload = new Uint8Array(8);
new DataView(payload.buffer).setUint32(0, limits[0], true);
new DataView(payload.buffer).setUint32(4, limits[1], true);
const name = Buffer.from(NAME, "utf8");
const body = Uint8Array.from([...unsigned(name.length), ...name, ...payload]);
kept.push(Uint8Array.from([0, ...unsigned(body.length)]), body);
writeFileSync(file, Buffer.concat(kept));
