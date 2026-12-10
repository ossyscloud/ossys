// The Node personality's Brotli encoder (zlib/brotli-encode.ts) on the whole stack in Node: what OSSys's zlib writes
// at each quality, with the window, mode and block parameters and through a stream with flushes, read by the host's
// own Brotli, and its size held near the host's.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as hz from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-brotli-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
async function put(path: string, data: Uint8Array): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(data);
  await f.value.dropAsync();
}
async function get(path: string): Promise<Buffer> {
  const r = await s.root.openAtAsync(path, FsOpenFlags.read, 0);
  if (!r.ok) throw new Error(`${path}: ${r.error}`);
  const parts: Uint8Array[] = [];
  for (;;) { const b = await r.value.readAsync(1 << 20); if (!b.ok || b.value.length === 0) break; parts.push(b.value); }
  await r.value.dropAsync();
  return Buffer.concat(parts);
}

describe.skipIf(!ready)("Brotli encoding in the Node personality", () => {
  beforeAll(async () => {
    s = await bootStack({ "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out) });
    await s.run("*set NO_COLOR 1");
  }, 60_000);

  it("every quality and parameter, and a stream with flushes, read by the host's Brotli", async () => {
    // Text, a program and a little noise: what the encoder meets.
    const text = Buffer.concat([readFileSync(new URL("../src/lib/stream.ts", import.meta.url)), readFileSync(new URL("../src/lib/fs.ts", import.meta.url))]).subarray(0, 90_000);
    const prog = readFileSync(new URL("bin/bash", out)).subarray(0, 60_000);
    let seed = 7;
    const noise = Buffer.from(Array.from({ length: 4000 }, () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24));
    const data = Buffer.concat([text, prog, noise, text.subarray(0, 20_000)]);
    await put("home/br/in", data);
    await put("home/br/t.js", Buffer.from(`
      const z = require("zlib"), fs = require("fs"), C = z.constants, data = fs.readFileSync("/home/br/in");
      for (const q of [0, 2, 5, 9, 10, 11]) fs.writeFileSync("/home/br/q" + q, z.brotliCompressSync(data, { params: { [C.BROTLI_PARAM_QUALITY]: q } }));
      fs.writeFileSync("/home/br/font", z.brotliCompressSync(data, { params: { [C.BROTLI_PARAM_QUALITY]: 6, [C.BROTLI_PARAM_MODE]: C.BROTLI_MODE_FONT, [C.BROTLI_PARAM_LGWIN]: 12 } }));
      fs.writeFileSync("/home/br/text", z.brotliCompressSync(data, { params: { [C.BROTLI_PARAM_QUALITY]: 11, [C.BROTLI_PARAM_MODE]: C.BROTLI_MODE_TEXT, [C.BROTLI_PARAM_LGBLOCK]: 16, [C.BROTLI_PARAM_SIZE_HINT]: data.length } }));
      fs.writeFileSync("/home/br/flat", z.brotliCompressSync(data, { params: { [C.BROTLI_PARAM_QUALITY]: 10, [C.BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING]: 1 } }));
      const errs = [];
      for (const params of [{ 99: 1 }, { [C.BROTLI_PARAM_QUALITY]: 12 }]) try { z.brotliCompressSync("x", { params }); } catch (e) { errs.push(e.code); }
      console.log(errs.join(" "));
      const enc = z.createBrotliCompress({ params: { [C.BROTLI_PARAM_QUALITY]: 5 } }), chunks = [], marks = [];
      enc.on("data", (b) => chunks.push(b));
      enc.on("end", () => { fs.writeFileSync("/home/br/stream", Buffer.concat(chunks)); fs.writeFileSync("/home/br/marks", marks.join(" ")); console.log("done"); });
      let at = 0;
      const step = () => {
        if (at >= data.length) { enc.end(); return; }
        const n = Math.min(data.length - at, 7000 + (at % 13) * 1000);
        enc.write(data.subarray(at, at + n));
        at += n;
        const upto = at;
        enc.flush(() => { marks.push(upto + ":" + chunks.reduce((s, b) => s + b.length, 0)); step(); });
      };
      step();
    `));
    const text2 = await s.run("/usr/bin/node /home/br/t.js", 240_000);
    expect(text2.trim().split("\n")).toEqual(["ERR_BROTLI_INVALID_PARAM ERR_ZLIB_INITIALIZATION_FAILED", "done"]);
    for (const name of ["q0", "q2", "q5", "q9", "q10", "q11", "font", "text", "flat", "stream"]) {
      expect(hz.brotliDecompressSync(await get(`home/br/${name}`)).equals(data), name).toBe(true);
    }
    // After each flush, what was written so far reads back as all that was given so far.
    const stream = await get("home/br/stream");
    for (const m of (await get("home/br/marks")).toString().split(" ")) {
      const [upto, bytes] = m.split(":").map(Number) as [number, number];
      const got = hz.brotliDecompressSync(stream.subarray(0, bytes), { finishFlush: hz.constants.BROTLI_OPERATION_FLUSH });
      expect(got.equals(data.subarray(0, upto)), m).toBe(true);
    }
    // Near the reference encoder's size.
    const ref = (q: number) => hz.brotliCompressSync(data, { params: { [hz.constants.BROTLI_PARAM_QUALITY]: q } }).length;
    expect((await get("home/br/q5")).length).toBeLessThan(ref(5) * 1.08);
    expect((await get("home/br/q11")).length).toBeLessThan(ref(11) * 1.1);
  }, 300_000);
});
