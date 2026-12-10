// freeze-section: the last step of a wait-path build (OSSYS_CC_FREEZE_LIST).
//
// Asyncify has instrumented only the functions a program's list names. This writes which they are into the program,
// as the custom section "ossys.freeze" (their function numbers, LEB128, in order), for the personality's check of the
// stack at a freeze; says which names of the list the program no longer has (the list is stale: a recording run
// makes it again); and takes the function names out, as the build of a program without a list does.
//
// Usage: node freeze-section.ts <file.wasm> <list> [--keep-names]   (rewritten in place)
import { readFileSync, writeFileSync } from "node:fs";

const [file, listFile, keep] = process.argv.slice(2);
if (!file || !listFile) throw new Error("usage: freeze-section <file.wasm> <list> [--keep-names]");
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
const utf8 = (b: Uint8Array) => Buffer.from(b).toString("utf8");

// The sections, and the functions' names (the name section's subsection 1) by number.
const kept: Uint8Array[] = [wasm.subarray(0, 8)];
const named = new Map<string, number[]>();
for (let at = 8; at < wasm.length;) {
  const id = wasm[at]!;
  const [size, start] = leb(wasm, at + 1);
  const end = start + size;
  let drop = false;
  if (id === 0) {
    const [len, p] = leb(wasm, start);
    const name = utf8(wasm.subarray(p, p + len));
    if (name === "name") {
      for (let q = p + len; q < end;) {
        const sub = wasm[q]!;
        const [subSize, s] = leb(wasm, q + 1);
        if (sub === 1) {
          let [count, r] = leb(wasm, s);
          while (count-- > 0) {
            let index: number, n: number;
            [index, r] = leb(wasm, r);
            [n, r] = leb(wasm, r);
            const fn = utf8(wasm.subarray(r, r + n));
            r += n;
            named.set(fn, [...(named.get(fn) ?? []), index]);
          }
        }
        q = s + subSize;
      }
      drop = keep !== "--keep-names";
    }
    if (name === "ossys.freeze" || name === "producers") drop = true;
  }
  if (!drop) kept.push(wasm.subarray(at, end));
  at = end;
}
if (named.size === 0) throw new Error(`${file} has no function names: it must be linked keeping them`);

const wanted = readFileSync(listFile, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
const stale = wanted.filter((n) => !named.has(n));
const indices = [...new Set(wanted.flatMap((n) => named.get(n) ?? []))].sort((a, b) => a - b);
if (stale.length) console.warn(`freeze-section: ${file}: ${stale.length} of the ${wanted.length} names in ${listFile} are not in the program (the list is stale: make it again): ${stale.slice(0, 8).join(" ")}${stale.length > 8 ? " ..." : ""}`);
if (!named.has("__ossys_signalled") || !wanted.includes("__ossys_signalled")) console.warn(`freeze-section: ${file}: the list does not name __ossys_signalled: the program will never be frozen`);

const title = Buffer.from("ossys.freeze");
const body = [...unsigned(title.length), ...title, ...indices.flatMap(unsigned)];
kept.push(Uint8Array.from([0, ...unsigned(body.length), ...body]));
writeFileSync(file, Buffer.concat(kept));
