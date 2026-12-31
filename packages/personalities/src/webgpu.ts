// WebGPU for programs, the process's side (ADR 0167): what a program linked with OSSys's libwebgpu.a (webgpu.h,
// toolchains/ports/webgpu) reaches the browser's GPU by. A program's worker never returns to its event loop, and WebGPU
// answers by promises, so the device is a helper's: a worker of this process's own (webgpu-worker.ts, which runs
// webgpu-serve.ts), made before the program starts, while this worker can still start one, as the video decoder's is
// (vdec.ts). It is made only for a program that imports `ossys.webgpu`, has threads (the helper is given its memory,
// which is shared), in a browser that has WebGPU, where the user has ticked "Let programs use the graphics card" in
// Configure > System. The tick is read from the Wimp by the process itself as it starts, not from the environment,
// which a program may write: so a program a personality confines, whose reach does not name that option, has none.
//
// The library writes what it would have done as words in a ring in the program's own memory, wakes the helper, and
// waits on words there; nothing goes through the kernel, and no message is posted after the first. The one import,
// ossys.webgpu(op, a, b), only introduces the ring and says whether there is a helper, and if not why.
//
// The ring, in 32-bit words (ossys_webgpu.c has the same numbers):
//   HEAD, TAIL      how many words the helper has taken and the program has written, both ever rising
//   BELL, SEEN      raised by the program to wake the helper; the last the helper saw (so it is known to be alive)
//   EVENTS          raised by the helper at each answer: what the program waits on
//   LANGUAGE        the WGSL language features the browser has, a bit each
//   ERROR, LOST     what the program is to be told of a device: a state (1: something is there, the program puts it back
//                   to 0), the device, the kind, the message's length and the message
//   RING            the words themselves, a power of two of them. A command is its number and its length in words
//                   (the header's included) in one word, op | length << 8, and lies in one piece: PAD fills to the end.
//
// Every number in it comes from the program and is checked by the helper before use (webgpu-serve.ts).

export const G = { HEAD: 0, TAIL: 1, BELL: 2, SEEN: 3, EVENTS: 4, LANGUAGE: 5, ERROR: 16, LOST: 280, RING: 544 } as const;
/** An event's words (ERROR, LOST), and how many bytes of message it has room for. */
export const EVENT = { STATE: 0, DEVICE: 1, KIND: 2, LENGTH: 3, TEXT: 4, MOST: 1024 } as const;
/** The answer to a request (an adapter, a device, a map, the queue's work): done, a status, a number, the message's length, the message. */
export const ANSWER = { DONE: 0, STATUS: 1, VALUE: 2, LENGTH: 3, TEXT: 4, MOST: 240, WORDS: 64 } as const;
export const OP = {
  PAD: 0, ADAPTER: 1, DEVICE: 2, BUFFER: 3, WRITE: 4, WRITE_FROM: 5, SHADER: 6, PIPELINE: 7, LAYOUT_OF: 8, BIND_GROUP: 9, SUBMIT: 10,
  READ: 11, WORK_DONE: 12, DESTROY: 13, RELEASE: 14, INDIRECT: 15, TIMES: 16, TIMES_READ: 17,
} as const;
/** The block of a measurement (webgpu-times.ts), in doubles: the helper's. (The program's own follow: ossys.h has them all.) */
export const TIMES = {
  WAKES: 0, BUSY: 1, REPLAY: 2, SUBMITTING: 3, GROUPS: 4, WRITING: 5, COMMANDS: 6, SUBMITS: 7, DISPATCHES: 8, GROUPS_MADE: 9, WRITES: 10, WRITE_BYTES: 11, WAITS: 12, READ_BYTES: 13,
  WAITED: 14, COPYING: 15, RING_BYTES: 16, CARD_BUSY: 17, CARD_IDLE: 18, CARD_PASSES: 19, ASKED: 20, HELPER_END: 24,
} as const;
/** What a submission is made of. */
export const DO = { PASS: 1, PIPELINE: 2, BIND: 3, DISPATCH: 4, END: 5, COPY: 6, CLEAR: 7, FINISH: 8 } as const;
/** webgpu.h's WGPUFeatureName, from 1. */
export const FEATURES = ["core-features-and-limits", "depth-clip-control", "depth32float-stencil8", "texture-compression-bc", "texture-compression-bc-sliced-3d", "texture-compression-etc2",
  "texture-compression-astc", "texture-compression-astc-sliced-3d", "timestamp-query", "indirect-first-instance", "shader-f16", "rg11b10ufloat-renderable", "bgra8unorm-storage", "float32-filterable",
  "float32-blendable", "clip-distances", "dual-source-blending", "subgroups", "texture-formats-tier1", "texture-formats-tier2", "primitive-index", "texture-component-swizzle", "subgroup-size-control"] as const;
/** webgpu.h's WGPUWGSLLanguageFeatureName, from 1. */
export const LANGUAGE = ["readonly_and_readwrite_storage_textures", "packed_4x8_integer_dot_product", "unrestricted_pointer_parameters", "pointer_composite_access", "uniform_buffer_standard_layout",
  "subgroup_id", "texture_and_sampler_let", "subgroup_uniformity", "texture_formats_tier1", "linear_indexing", "immediate_address_space", "buffer_view", "swizzle_assignment", "fragment_depth"] as const;
/** webgpu.h's WGPULimits, in its order. */
export const LIMITS = ["maxTextureDimension1D", "maxTextureDimension2D", "maxTextureDimension3D", "maxTextureArrayLayers", "maxBindGroups", "maxBindGroupsPlusVertexBuffers", "maxBindingsPerBindGroup",
  "maxDynamicUniformBuffersPerPipelineLayout", "maxDynamicStorageBuffersPerPipelineLayout", "maxSampledTexturesPerShaderStage", "maxSamplersPerShaderStage", "maxStorageBuffersPerShaderStage",
  "maxStorageTexturesPerShaderStage", "maxUniformBuffersPerShaderStage", "maxUniformBufferBindingSize", "maxStorageBufferBindingSize", "minUniformBufferOffsetAlignment", "minStorageBufferOffsetAlignment",
  "maxVertexBuffers", "maxBufferSize", "maxVertexAttributes", "maxVertexBufferArrayStride", "maxInterStageShaderVariables", "maxColorAttachments", "maxColorAttachmentBytesPerSample",
  "maxComputeWorkgroupStorageSize", "maxComputeInvocationsPerWorkgroup", "maxComputeWorkgroupSizeX", "maxComputeWorkgroupSizeY", "maxComputeWorkgroupSizeZ", "maxComputeWorkgroupsPerDimension", "maxImmediateSize"] as const;
/** What the helper writes of an adapter or a device: the limits (two words each), the features, a word of flags (1: a software one), the subgroup sizes, then five texts (maker, architecture, device, description, and the browser with its version) of a length and 124 bytes. */
export const ABOUT = { LIMITS: 0, FEATURES: 64, FLAGS: 65, SUBGROUP_MIN: 66, SUBGROUP_MAX: 67, TEXTS: 68, TEXT_WORDS: 32, WORDS: 228 } as const;

/** The block the process and its helper share beside the program's memory: whether it serves, a ring introduced and taken. */
export const CTL = { ALIVE: 0, ASKED: 1, TAKEN: 2, RING: 3, WORDS: 4, RESULT: 5, SIZE: 16 } as const;

const EIO = 5, EINVAL = 22, ENOSYS = 38;
/** How long the helper has to take a ring (it takes it in well under a millisecond). */
const ANSWER_MS = 10_000;

/**
 * ossys.webgpu(op, ring, words): 0 is asked whether there is a helper (and, with a ring, whether it has that one: a
 * program brought back from a suspended session has a new helper, which has not); 1 introduces a ring. 0, or why not, as -errno.
 */
export function webgpuImport(ctl: SharedArrayBuffer, wait: (on: Int32Array, index: number, value: number, ms: number) => unknown): (op: number, ring: number, words: number) => number {
  const c = new Int32Array(ctl);
  return (op, ring, words) => {
    if (Atomics.load(c, CTL.ALIVE) !== 1) return -EIO;
    if (op === 0) return ring === 0 || Atomics.load(c, CTL.RING) === ring ? 0 : -ENOSYS;
    if (op !== 1) return -EINVAL;
    c[CTL.RING] = ring; c[CTL.WORDS] = words;
    const asked = Atomics.add(c, CTL.ASKED, 1) + 1, until = performance.now() + ANSWER_MS;
    Atomics.notify(c, CTL.ASKED);
    while (Atomics.load(c, CTL.TAKEN) !== asked) {
      if (performance.now() > until) { Atomics.store(c, CTL.ALIVE, -1); return -EIO; }
      wait(c, CTL.TAKEN, asked - 1, 100);
    }
    return Atomics.load(c, CTL.RESULT);
  };
}

/** The helper's block, or null: it is started before the program. `make` gives the worker (the page's own script, at an address its build wrote). It ends with this worker. */
export async function startHelper(make: () => Worker, memory: WebAssembly.Memory): Promise<SharedArrayBuffer | null> {
  const ctl = new SharedArrayBuffer(CTL.SIZE * 4);
  const serving = await new Promise<boolean>((resolve) => {
    let worker: Worker;
    const timer = setTimeout(() => resolve(false), 5000);
    const done = (ok: boolean) => { clearTimeout(timer); if (!ok) worker.terminate(); resolve(ok); };
    try { worker = make(); } catch { clearTimeout(timer); resolve(false); return; }
    worker.onmessage = (e: MessageEvent) => done(e.data === "serving");
    worker.onerror = () => done(false);
    worker.postMessage({ ctl, memory });
    kept.push(worker);
  });
  return serving ? ctl : null;
}
const kept: Worker[] = [];
