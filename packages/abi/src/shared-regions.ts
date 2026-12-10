// The buffer the system shares between processes: one
// SharedArrayBuffer, made by the kernel's host and put in every process worker's start message, of which the Sync
// module hands out regions (ossys:sync/regions). Each region has a header of REGION_HEADER bytes just before it, whose
// first word is the region's id while it lives (0 once it is gone): the personality checks it at every access.

/** The buffer's size at first, and the most it may grow to. */
export const SHARED_INITIAL = 64 * 1024;
export const SHARED_MOST = 1024 * 1024 * 1024;
/** Where a browser cannot grow a SharedArrayBuffer: a fixed one of this size (untouched pages cost nothing). */
export const SHARED_FIXED = 16 * 1024 * 1024;
/** The bytes before each region, and the alignment of every region. */
export const REGION_HEADER = 16;

/** The system's shared buffer: growable where the platform allows it. */
export function sharedRegionsBuffer(): SharedArrayBuffer {
  try {
    const buffer = new (SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer)(SHARED_INITIAL, { maxByteLength: SHARED_MOST });
    if ((buffer as unknown as { growable?: boolean }).growable) return buffer;
  } catch { /* (no growable buffers, or not so large a one) */ }
  return new SharedArrayBuffer(SHARED_FIXED);
}
