// node:v8, in part: what programs ask of it to size their caches, and serialize/deserialize (as
// structured clone bytes of our own, lib/clone.ts: not V8's format, so only between OSSys's Node programs).
import { nodeError } from "../errors.ts";
import { deserialize as fromBytes, serialize as toBytes } from "./clone.ts";
import { Buffer } from "./buffer.ts";

/** A 32-bit process has 4 GiB of address space; the browser gives a worker's heap about 2 GiB to 4 GiB. Said as 2 GiB. */
const HEAP_LIMIT = 2 * 1024 * 1024 * 1024;

function heapUsed(): number {
  const m = (globalThis as { performance?: { memory?: { usedJSHeapSize?: number } } }).performance?.memory?.usedJSHeapSize;
  if (typeof m === "number") return m;
  const p = (globalThis as { process?: { memoryUsage?(): { heapUsed: number } } }).process;
  try { return p?.memoryUsage?.().heapUsed ?? 0; } catch { return 0; }
}

export function makeV8(): Record<string, unknown> {
  const cannot = (): never => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "v8.serialize cannot carry SharedArrayBuffers or ports"); };
  return {
    getHeapStatistics: () => {
      const used = heapUsed();
      return { total_heap_size: used, total_heap_size_executable: 0, total_physical_size: used, total_available_size: HEAP_LIMIT - used, used_heap_size: used, heap_size_limit: HEAP_LIMIT, malloced_memory: 0, peak_malloced_memory: 0, does_zap_garbage: 0, number_of_native_contexts: 1, number_of_detached_contexts: 0, total_global_handles_size: 0, used_global_handles_size: 0, external_memory: 0 };
    },
    getHeapSpaceStatistics: () => [],
    getHeapCodeStatistics: () => ({ code_and_metadata_size: 0, bytecode_and_metadata_size: 0, external_script_source_size: 0, cpu_profiler_metadata_size: 0 }),
    cachedDataVersionTag: () => 0x05ec,
    setFlagsFromString: () => undefined,
    setHeapSnapshotNearHeapLimit: () => undefined,
    isStringOneByteRepresentation: (s: string) => /^[\0-\xff]*$/.test(s),
    serialize: (v: unknown) => Buffer.from(toBytes(v, { shared: cannot, port: () => -1 })),
    deserialize: (b: Uint8Array) => fromBytes(b, { shared: cannot, port: cannot }),
    getHeapSnapshot: () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Heap snapshots are not available in OSSys's Node"); },
    writeHeapSnapshot: () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Heap snapshots are not available in OSSys's Node"); },
  };
}
