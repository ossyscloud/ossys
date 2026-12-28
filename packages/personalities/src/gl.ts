// OpenGL ES 2.0 and 3.0, and EGL 1.5, on WebGL 2. A program linked with
// libGLESv2 and libEGL (toolchains/ports/gles) calls gl* and egl* functions that are imports of the module "ossys_gl",
// and they land here, in the program's own worker, where the WebGL 2 context is: no message and no kernel call per GL
// call. Loaded (by process-worker.ts) only for a program that imports from "ossys_gl", so nothing else pays for it.
//
// A context is an OffscreenCanvas made here with a "webgl2" context; its drawing buffer is the default framebuffer. A
// window surface is a frame surface (surfaces.ts, format FRAMES) the program made and attached to a canvas window: at
// eglSwapBuffers the drawing buffer is taken as an ImageBitmap (transferToImageBitmap: the worker never returns to its
// event loop, so WebGL's own presenting never happens) and posted to the page over the surface's port, with the frame's
// number. The page shows them one a refresh, in order; the swap returns once at most one of its frames is still waiting
// (swap interval 1), so a program is paced by the screen as with a swap chain of three; at most three are ever on their
// way (more are dropped, never queued). The drawing
// buffer follows the window's canvas size, which the page writes into the surface's header, at each swap.
//
// What GL has and WebGL lacks is made up here: integer names for every object (bound before being generated, as GL
// allows), uniform locations as integers (each element of an array its own, consecutive), client-side vertex arrays and
// index arrays (copied into buffers of our own at each draw), buffer mapping (in libGLESv2's C, over glBufferSubData),
// and the queries WebGL answers only on returning to the event loop (fences are signalled after a glFinish; a query's
// result not yet there is reported available, as 1). One thread: a context belongs to the thread that made it.
import { SURFACE, SURFACE_STATE } from "@ossys/abi/process";
import { shim } from "./jspi.ts";

export interface GlHost {
  /** The program's memory, as it is now (it may have grown). */
  memory(): ArrayBuffer | SharedArrayBuffer;
  /** A frame surface's header and port, by the token the program made it with; null if there is none such. */
  frames(token: number): { header: Int32Array; port: MessagePort; width: number; height: number } | null;
  /** Waits on a word of an Int32Array over shared memory, counting the wait as waiting, not running. */
  wait(on: Int32Array, index: number, value: number, ms: number): unknown;
  /** A line on the program's standard error. */
  warn(text: string): void;
  /** As `wait`, without blocking: for a program that can be suspended (jspi.ts). */
  waitAsync?(on: Int32Array, index: number, value: number, ms: number): Promise<unknown>;
  /** Whether the program is entered so that it can be suspended (jspi.ts's `enter`), which eglSwapBuffers then does while it waits. */
  suspends?: boolean;
}

type GL = WebGL2RenderingContext;
type Obj = object;
interface Attrib { size: number; type: number; normalized: boolean; stride: number; ptr: number; integer: boolean; divisor: number; enabled: boolean; client: boolean }
interface Vao { obj: WebGLVertexArrayObject | null; attribs: Attrib[]; element: number; clients: number }
interface Prog { obj: WebGLProgram | WebGLShader; shader: boolean; locs: (WebGLUniformLocation | null)[]; byName: Map<string, number> }
interface Config { id: number; red: number; green: number; blue: number; alpha: number; depth: number; stencil: number; samples: number }
/** (`posted`: the last frame posted to the page; frames let go are not counted as on their way.) */
interface Surf { id: number; config: Config; token: number; window: boolean; width: number; height: number; interval: number; posted?: number }
interface Ctx {
  id: number; config: Config; version: number; canvas: OffscreenCanvas; gl: GL;
  names: Map<number, Obj>; ids: WeakMap<Obj, number>; next: number;
  progs: Map<number, Prog>; program: number;
  buffers: Map<number, number>; vaos: Map<number, Vao>; vao: Vao;
  unpack: Map<number, number>; pack: Map<number, number>;
  scratch: (WebGLBuffer | null)[]; scratchElements: WebGLBuffer | null;
  error: number; draw: number; read: number; extensions: string[]; renderer: string;
  shared: boolean;
}

// ---- Numbers ---------------------------------------------------------------------------------------------------

const ARRAY_BUFFER = 0x8892, ELEMENT_ARRAY_BUFFER = 0x8893, PIXEL_PACK_BUFFER = 0x88eb, PIXEL_UNPACK_BUFFER = 0x88ec;
const INVALID_ENUM = 0x0500, INVALID_VALUE = 0x0501, INVALID_OPERATION = 0x0502;
const UNSIGNED_BYTE = 0x1401, UNSIGNED_SHORT = 0x1403, UNSIGNED_INT = 0x1405, FLOAT = 0x1406, HALF_FLOAT = 0x140b, HALF_FLOAT_OES = 0x8d61;
const EXTENSIONS = 0x1f03, NUM_EXTENSIONS = 0x821d;
const EGL = {
  SUCCESS: 0x3000, NOT_INITIALIZED: 0x3001, BAD_ALLOC: 0x3003, BAD_ATTRIBUTE: 0x3004, BAD_CONFIG: 0x3005, BAD_CONTEXT: 0x3006,
  BAD_DISPLAY: 0x3008, BAD_MATCH: 0x3009, BAD_NATIVE_PIXMAP: 0x300a, BAD_NATIVE_WINDOW: 0x300b, BAD_PARAMETER: 0x300c, BAD_SURFACE: 0x300d,
  NONE: 0x3038, DONT_CARE: -1, OPENGL_ES_API: 0x30a0, DRAW: 0x3059, READ: 0x305a,
} as const;
const DISPLAY = 1;
/** EGL config attributes, and how chooseConfig matches each: at least, exact, or every bit asked for. */
const CFG = {
  BUFFER_SIZE: 0x3020, ALPHA_SIZE: 0x3021, BLUE_SIZE: 0x3022, GREEN_SIZE: 0x3023, RED_SIZE: 0x3024, DEPTH_SIZE: 0x3025, STENCIL_SIZE: 0x3026,
  CONFIG_CAVEAT: 0x3027, CONFIG_ID: 0x3028, LEVEL: 0x3029, MAX_PBUFFER_HEIGHT: 0x302a, MAX_PBUFFER_PIXELS: 0x302b, MAX_PBUFFER_WIDTH: 0x302c,
  NATIVE_RENDERABLE: 0x302d, NATIVE_VISUAL_ID: 0x302e, NATIVE_VISUAL_TYPE: 0x302f, SAMPLES: 0x3031, SAMPLE_BUFFERS: 0x3032, SURFACE_TYPE: 0x3033,
  TRANSPARENT_TYPE: 0x3034, MIN_SWAP_INTERVAL: 0x303b, MAX_SWAP_INTERVAL: 0x303c, LUMINANCE_SIZE: 0x303d, ALPHA_MASK_SIZE: 0x303e,
  COLOR_BUFFER_TYPE: 0x303f, RENDERABLE_TYPE: 0x3040, CONFORMANT: 0x3042,
} as const;
const ES_BITS = 0x4 | 0x40; // EGL_OPENGL_ES2_BIT | EGL_OPENGL_ES3_BIT
const SURFACE_BITS = 0x4 | 0x1; // EGL_WINDOW_BIT | EGL_PBUFFER_BIT

/** WebGL extensions turned on in every context, with the GL names they are reported by (none: on, but not reported). */
const EXTENSION_NAMES: [string, string[]][] = [
  ["EXT_color_buffer_float", ["GL_EXT_color_buffer_float"]],
  ["EXT_color_buffer_half_float", ["GL_EXT_color_buffer_half_float"]],
  ["EXT_float_blend", ["GL_EXT_float_blend"]],
  ["EXT_texture_filter_anisotropic", ["GL_EXT_texture_filter_anisotropic"]],
  ["OES_texture_float_linear", ["GL_OES_texture_float_linear"]],
  ["WEBGL_compressed_texture_s3tc", ["GL_EXT_texture_compression_s3tc", "GL_EXT_texture_compression_dxt1"]],
  ["WEBGL_compressed_texture_s3tc_srgb", ["GL_EXT_texture_compression_s3tc_srgb"]],
  ["WEBGL_compressed_texture_astc", ["GL_KHR_texture_compression_astc_ldr"]],
  ["EXT_texture_compression_bptc", ["GL_EXT_texture_compression_bptc"]],
  ["EXT_texture_compression_rgtc", ["GL_EXT_texture_compression_rgtc"]],
  ["WEBGL_compressed_texture_etc", []],
  ["EXT_texture_norm16", ["GL_EXT_texture_norm16"]],
];
/** What OpenGL ES 3.0 has in its core that a program written for 2.0 asks for as extensions (libEGL's eglGetProcAddress knows the suffixed names). */
const ES2_EXTENSIONS = ["GL_OES_vertex_array_object", "GL_OES_element_index_uint", "GL_OES_texture_npot", "GL_OES_depth24", "GL_OES_packed_depth_stencil",
  "GL_OES_rgb8_rgba8", "GL_OES_depth_texture", "GL_OES_texture_float", "GL_OES_texture_half_float", "GL_OES_mapbuffer", "GL_EXT_map_buffer_range",
  "GL_EXT_instanced_arrays", "GL_ANGLE_instanced_arrays", "GL_EXT_blend_minmax", "GL_EXT_texture_rg", "GL_EXT_sRGB", "GL_EXT_occlusion_query_boolean",
  "GL_NV_framebuffer_blit", "GL_EXT_draw_buffers", "GL_EXT_shadow_samplers"];

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** The bytes a pixel of `format` and `type` takes (0: not one GL knows). */
function pixelBytes(format: number, type: number): number {
  switch (type) {
    case 0x8033: case 0x8034: case 0x8363: return 2; // 4_4_4_4, 5_5_5_1, 5_6_5
    case 0x8368: case 0x8c3b: case 0x8c3e: case 0x84fa: return 4; // 2_10_10_10_REV, 10F_11F_11F_REV, 5_9_9_9_REV, 24_8
    case 0x8dad: return 8; // FLOAT_32_UNSIGNED_INT_24_8_REV
  }
  const size = type === 0x1400 || type === UNSIGNED_BYTE ? 1 : type === 0x1402 || type === UNSIGNED_SHORT || type === HALF_FLOAT || type === HALF_FLOAT_OES ? 2 : type === 0x1404 || type === UNSIGNED_INT || type === FLOAT ? 4 : 0;
  switch (format) {
    case 0x1906: case 0x1909: case 0x1903: case 0x8d94: case 0x1902: case 0x1901: return size; // ALPHA, LUMINANCE, RED, RED_INTEGER, DEPTH_COMPONENT, STENCIL_INDEX
    case 0x190a: case 0x8227: case 0x8228: case 0x84f9: return 2 * size; // LUMINANCE_ALPHA, RG, RG_INTEGER, DEPTH_STENCIL
    case 0x1907: case 0x8d98: return 3 * size; // RGB, RGB_INTEGER
    case 0x1908: case 0x8d99: return 4 * size; // RGBA, RGBA_INTEGER
  }
  return 0;
}

/** The typed array WebGL wants for pixels of `type`. */
function pixelArray(type: number): Uint8ArrayConstructor | Int8ArrayConstructor | Uint16ArrayConstructor | Int16ArrayConstructor | Uint32ArrayConstructor | Int32ArrayConstructor | Float32ArrayConstructor {
  switch (type) {
    case 0x1400: return Int8Array;
    case 0x1402: return Int16Array;
    case UNSIGNED_SHORT: case HALF_FLOAT: case HALF_FLOAT_OES: case 0x8033: case 0x8034: case 0x8363: return Uint16Array;
    case 0x1404: return Int32Array;
    case UNSIGNED_INT: case 0x8368: case 0x8c3b: case 0x8c3e: case 0x84fa: return Uint32Array;
    case FLOAT: return Float32Array;
  }
  return Uint8Array;
}

/** The bytes one element of a vertex attribute takes. */
function attribBytes(size: number, type: number): number {
  if (type === 0x8d9f || type === 0x8368) return 4; // the packed 2_10_10_10 types
  const t = type === 0x1400 || type === UNSIGNED_BYTE ? 1 : type === 0x1402 || type === UNSIGNED_SHORT || type === HALF_FLOAT || type === HALF_FLOAT_OES ? 2 : 4;
  return size * t;
}

/** EGL's configs: every combination of alpha, depth and stencil, and multisampling, all 8 bits a colour. */
const CONFIGS: Config[] = (() => {
  const out: Config[] = [];
  for (const alpha of [0, 8]) for (const [depth, stencil] of [[0, 0], [24, 0], [24, 8], [0, 8]] as const) for (const samples of [0, 4]) {
    out.push({ id: out.length + 1, red: 8, green: 8, blue: 8, alpha, depth, stencil, samples });
  }
  return out;
})();

function configAttrib(c: Config, attribute: number): number | null {
  switch (attribute) {
    case CFG.BUFFER_SIZE: return c.red + c.green + c.blue + c.alpha;
    case CFG.RED_SIZE: return c.red;
    case CFG.GREEN_SIZE: return c.green;
    case CFG.BLUE_SIZE: return c.blue;
    case CFG.ALPHA_SIZE: return c.alpha;
    case CFG.DEPTH_SIZE: return c.depth;
    case CFG.STENCIL_SIZE: return c.stencil;
    case CFG.SAMPLES: return c.samples;
    case CFG.SAMPLE_BUFFERS: return c.samples ? 1 : 0;
    case CFG.CONFIG_ID: return c.id;
    case CFG.CONFIG_CAVEAT: case CFG.NATIVE_VISUAL_TYPE: case CFG.TRANSPARENT_TYPE: return EGL.NONE;
    case CFG.LEVEL: case CFG.NATIVE_RENDERABLE: case CFG.NATIVE_VISUAL_ID: case CFG.MIN_SWAP_INTERVAL: case CFG.LUMINANCE_SIZE: case CFG.ALPHA_MASK_SIZE: return 0;
    case 0x3035: case 0x3036: case 0x3037: case 0x3039: case 0x303a: return 0; // transparent values, bind to texture
    case CFG.MAX_SWAP_INTERVAL: return 1;
    case CFG.MAX_PBUFFER_WIDTH: case CFG.MAX_PBUFFER_HEIGHT: return 4096;
    case CFG.MAX_PBUFFER_PIXELS: return 4096 * 4096;
    case CFG.SURFACE_TYPE: return SURFACE_BITS;
    case CFG.COLOR_BUFFER_TYPE: return 0x308e; // EGL_RGB_BUFFER
    case CFG.RENDERABLE_TYPE: case CFG.CONFORMANT: return ES_BITS;
  }
  return null;
}

export class Gl {
  readonly #host: GlHost;
  readonly #contexts = new Map<number, Ctx>();
  readonly #surfaces = new Map<number, Surf>();
  #c: Ctx | null = null;
  #eglError: number = EGL.SUCCESS;
  #nextHandle = 1;
  #initialized = false;
  #warned = new Set<string>();
  // Views of the program's memory, made again when it grows.
  #buffer: ArrayBufferLike | null = null;
  #u8: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  #i32: Int32Array<ArrayBufferLike> = new Int32Array(0);
  #u32: Uint32Array<ArrayBufferLike> = new Uint32Array(0);
  #f32: Float32Array<ArrayBufferLike> = new Float32Array(0);
  #dv: DataView<ArrayBufferLike> = new DataView(new ArrayBuffer(0));

  constructor(host: GlHost) { this.#host = host; }

  // ---- Memory ----------------------------------------------------------------------------------------------------

  #mem(): void {
    const b = this.#host.memory();
    if (b === this.#buffer && this.#u8.byteLength === b.byteLength) return;
    this.#buffer = b;
    this.#u8 = new Uint8Array(b);
    this.#i32 = new Int32Array(b, 0, b.byteLength >>> 2);
    this.#u32 = new Uint32Array(b, 0, b.byteLength >>> 2);
    this.#f32 = new Float32Array(b, 0, b.byteLength >>> 2);
    this.#dv = new DataView(b);
  }
  #str(ptr: number, len = -1): string {
    this.#mem();
    const at = ptr >>> 0;
    let end = at;
    if (len >= 0) end = at + len;
    else while (this.#u8[end] !== 0 && end < this.#u8.length) end++;
    return text.decode(this.#u8.slice(at, end));
  }
  /** Writes `s` as a C string into `buf` (bufSize bytes with its NUL), and its length without the NUL to `lenPtr` if not 0. */
  #putStr(s: string, bufSize: number, lenPtr: number, buf: number): void {
    this.#mem();
    const bytes = utf8.encode(s);
    const n = bufSize > 0 ? Math.min(bytes.length, bufSize - 1) : 0;
    if (buf && bufSize > 0) { this.#u8.set(bytes.subarray(0, n), buf >>> 0); this.#u8[(buf >>> 0) + n] = 0; }
    if (lenPtr) this.#i32[lenPtr >>> 2] = n;
  }
  #ints(ptr: number, n: number): number[] { this.#mem(); return Array.from(this.#i32.subarray(ptr >>> 2, (ptr >>> 2) + n)); }
  #putInts(ptr: number, values: ArrayLike<number | boolean>): void {
    this.#mem();
    for (let i = 0; i < values.length; i++) this.#i32[(ptr >>> 2) + i] = Number(values[i]);
  }
  /** A view of `bytes` at `ptr` as WebGL may take it: the memory itself, or (shared memory WebGL will not take) a copy. */
  #src(ptr: number, bytes: number, copy: boolean): Uint8Array {
    this.#mem();
    const v = this.#u8.subarray(ptr >>> 0, (ptr >>> 0) + bytes);
    return copy ? v.slice() : v;
  }
  /** Pixels at `ptr` as the typed array `type` wants (copied when unaligned or when WebGL will not take shared memory). */
  #pixels(ptr: number, bytes: number, type: number, c: Ctx): ArrayBufferView {
    this.#mem();
    const T = pixelArray(type);
    const at = ptr >>> 0;
    if (!c.shared && at % T.BYTES_PER_ELEMENT === 0) return new T(this.#u8.buffer as ArrayBuffer, at, Math.floor(bytes / T.BYTES_PER_ELEMENT));
    const copy = this.#u8.slice(at, at + bytes);
    return new T(copy.buffer, 0, Math.floor(copy.byteLength / T.BYTES_PER_ELEMENT));
  }
  /** The bytes an image of `w` x `h` x `d` pixels takes under the pixel store's parameters (`pack`: for reading). */
  #imageBytes(c: Ctx, w: number, h: number, d: number, format: number, type: number, pack: boolean): number {
    const store = pack ? c.pack : c.unpack;
    const bpp = pixelBytes(format, type);
    if (!bpp || w <= 0 || h <= 0 || d <= 0) return 0;
    const align = store.get(pack ? 0x0d05 : 0x0cf5) ?? 4;
    const rowLength = store.get(pack ? 0x0d02 : 0x0cf2) || w;
    const rowStride = Math.ceil((rowLength * bpp) / align) * align;
    const skipPixels = store.get(pack ? 0x0d04 : 0x0cf4) ?? 0, skipRows = store.get(pack ? 0x0d03 : 0x0cf3) ?? 0;
    const imageHeight = (!pack && store.get(0x806e)) || h, skipImages = pack ? 0 : (store.get(0x806d) ?? 0);
    return (skipImages + d - 1) * imageHeight * rowStride + (skipRows + h - 1) * rowStride + (skipPixels + w) * bpp;
  }

  // ---- Names -------------------------------------------------------------------------------------------------------

  #name(c: Ctx, obj: Obj | null, id = 0): number {
    if (!obj) return 0;
    if (!id) while (c.names.has(c.next) || c.progs.has(c.next) || c.vaos.has(c.next)) c.next++;
    const n = id || c.next++;
    c.names.set(n, obj);
    c.ids.set(obj, n);
    return n;
  }
  #idOf(c: Ctx, obj: unknown): number {
    if (!obj || typeof obj !== "object") return 0;
    return c.ids.get(obj as Obj) ?? 0;
  }
  #gen(n: number, ptr: number, make: () => Obj | null): void {
    const c = this.#c!;
    this.#mem();
    for (let i = 0; i < n; i++) this.#u32[(ptr >>> 2) + i] = this.#name(c, make());
  }
  #delete(n: number, ptr: number, drop: (obj: Obj, id: number) => void): void {
    const c = this.#c!;
    for (const id of this.#ints(ptr, n)) {
      const obj = c.names.get(id >>> 0);
      if (!obj) continue;
      drop(obj, id >>> 0);
      c.names.delete(id >>> 0);
    }
  }
  /** The object behind a name for binding: made now if it was never generated (GL lets a name be bound first). */
  #bindable<T extends Obj>(c: Ctx, id: number, make: () => T | null): T | null {
    if (!id) return null;
    const had = c.names.get(id >>> 0);
    if (had) return had as T;
    const obj = make();
    this.#name(c, obj, id >>> 0);
    return obj;
  }
  #prog(c: Ctx, id: number): Prog | null { return c.progs.get(id >>> 0) ?? null; }
  #program(c: Ctx, id: number): WebGLProgram | null { const p = c.progs.get(id >>> 0); return p && !p.shader ? (p.obj as WebGLProgram) : null; }
  #shader(c: Ctx, id: number): WebGLShader | null { const p = c.progs.get(id >>> 0); return p?.shader ? (p.obj as WebGLShader) : null; }
  #loc(c: Ctx, location: number): WebGLUniformLocation | null {
    const p = c.progs.get(c.program);
    return p && location >= 0 ? (p.locs[location] ?? null) : null;
  }
  /** After a link: every active uniform's location, an array's elements at consecutive numbers (programs count from the first). */
  #mapUniforms(c: Ctx, p: Prog): void {
    const gl = c.gl, prog = p.obj as WebGLProgram;
    p.locs = [];
    p.byName = new Map();
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (!info) continue;
      const array = info.name.endsWith("[0]");
      const base = array ? info.name.slice(0, -3) : info.name;
      const first = gl.getUniformLocation(prog, info.name);
      if (!first) continue; // (in a uniform block)
      const start = p.locs.length;
      p.locs.push(first);
      p.byName.set(info.name, start);
      if (array) {
        p.byName.set(base, start);
        for (let k = 1; k < info.size; k++) {
          p.locs.push(gl.getUniformLocation(prog, `${base}[${k}]`));
          p.byName.set(`${base}[${k}]`, start + k);
        }
      }
    }
  }

  #warn(what: string): void {
    if (this.#warned.has(what)) return;
    this.#warned.add(what);
    this.#host.warn(`OpenGL ES: ${what}`);
  }

  // ---- Client-side arrays (GL ES lets vertex and index data be in the program's memory; WebGL does not) -----------

  #vao(c: Ctx, obj: WebGLVertexArrayObject | null): Vao {
    const max = c.gl.getParameter(c.gl.MAX_VERTEX_ATTRIBS) as number;
    return { obj, element: 0, clients: 0, attribs: Array.from({ length: max }, () => ({ size: 4, type: FLOAT, normalized: false, stride: 0, ptr: 0, integer: false, divisor: 0, enabled: false, client: false })) };
  }
  #attribPointer(index: number, size: number, type: number, normalized: number, stride: number, ptr: number, integer: boolean): void {
    const c = this.#c!;
    const a = c.vao.attribs[index];
    if (!a) { c.gl.vertexAttribPointer(index, size, type, !!normalized, stride, ptr); return; }
    const client = (c.buffers.get(ARRAY_BUFFER) ?? 0) === 0;
    if (a.client !== client) c.vao.clients += client ? 1 : -1;
    Object.assign(a, { size, type, normalized: !!normalized, stride, ptr: ptr >>> 0, integer, client });
    if (client) return; // (set at each draw)
    if (integer) c.gl.vertexAttribIPointer(index, size, type, stride, ptr);
    else c.gl.vertexAttribPointer(index, size, type, !!normalized, stride, ptr);
  }
  /** Copies the client arrays a draw will read (vertices first to first + count, instances 0 to instances) into buffers of our own. */
  #clientArrays(c: Ctx, first: number, count: number, instances: number): void {
    const gl = c.gl;
    c.vao.attribs.forEach((a, i) => {
      if (!a.client || !a.enabled) return;
      const elem = attribBytes(a.size, a.type), stride = a.stride || elem;
      const n = a.divisor ? Math.ceil(instances / a.divisor) : first + count;
      if (n <= 0) return;
      const bytes = (n - 1) * stride + elem;
      const buffer = c.scratch[i] ??= gl.createBuffer();
      gl.bindBuffer(ARRAY_BUFFER, buffer);
      gl.bufferData(ARRAY_BUFFER, this.#src(a.ptr, bytes, c.shared), gl.STREAM_DRAW);
      if (a.integer) gl.vertexAttribIPointer(i, a.size, a.type, stride, 0);
      else gl.vertexAttribPointer(i, a.size, a.type, a.normalized, stride, 0);
    });
    gl.bindBuffer(ARRAY_BUFFER, (c.names.get(c.buffers.get(ARRAY_BUFFER) ?? 0) as WebGLBuffer | undefined) ?? null);
  }
  /** The highest index a draw of `count` indices of `type` at `at` reads (from memory, or from the bound index buffer). */
  #maxIndex(c: Ctx, count: number, type: number, at: number): number {
    const size = type === UNSIGNED_BYTE ? 1 : type === UNSIGNED_SHORT ? 2 : 4;
    let indices: Uint8Array | Uint16Array | Uint32Array;
    if (c.vao.element) {
      const copy = new Uint8Array(count * size);
      c.gl.getBufferSubData(ELEMENT_ARRAY_BUFFER, at, copy);
      indices = size === 1 ? copy : size === 2 ? new Uint16Array(copy.buffer) : new Uint32Array(copy.buffer);
    } else {
      const bytes = this.#src(at, count * size, true);
      indices = size === 1 ? bytes : size === 2 ? new Uint16Array(bytes.buffer, 0, count) : new Uint32Array(bytes.buffer, 0, count);
    }
    let max = 0;
    for (let i = 0; i < indices.length; i++) if (indices[i]! > max) max = indices[i]!;
    return max;
  }
  /** Draws elements, with the indices in the program's memory when no index buffer is bound. */
  #drawElements(mode: number, count: number, type: number, indices: number, instances: number, range?: [number, number]): void {
    const c = this.#c!;
    const gl = c.gl;
    if (c.vao.clients) this.#clientArrays(c, 0, (range ? range[1] : this.#maxIndex(c, count, type, indices >>> 0)) + 1, instances);
    let offset = indices >>> 0;
    if (!c.vao.element) {
      const size = type === UNSIGNED_BYTE ? 1 : type === UNSIGNED_SHORT ? 2 : 4;
      c.scratchElements ??= gl.createBuffer();
      gl.bindBuffer(ELEMENT_ARRAY_BUFFER, c.scratchElements);
      gl.bufferData(ELEMENT_ARRAY_BUFFER, this.#src(offset, count * size, c.shared), gl.STREAM_DRAW);
      offset = 0;
    }
    if (range) gl.drawRangeElements(mode, range[0], range[1], count, type, offset);
    else if (instances !== 1 || c.version >= 3) gl.drawElementsInstanced(mode, count, type, offset, instances);
    else gl.drawElements(mode, count, type, offset);
    if (!c.vao.element) gl.bindBuffer(ELEMENT_ARRAY_BUFFER, null);
  }

  // ---- Queries of state -------------------------------------------------------------------------------------------

  /** What glGet* reports for `pname`, as numbers (null: an error has been noted). */
  #get(c: Ctx, pname: number): ArrayLike<number | boolean> | null {
    const gl = c.gl;
    switch (pname) {
      case NUM_EXTENSIONS: return [c.extensions.length];
      case 0x86a2: return [(gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS) as Uint32Array).length]; // NUM_COMPRESSED_TEXTURE_FORMATS
      case 0x8dfa: return [1]; // SHADER_COMPILER
      case 0x8df9: case 0x87fe: return [0]; // NUM_SHADER_BINARY_FORMATS, NUM_PROGRAM_BINARY_FORMATS
      case 0x8df8: case 0x87ff: return []; // SHADER_BINARY_FORMATS, PROGRAM_BINARY_FORMATS
      case 0x821b: return [c.version >= 3 ? 3 : 2]; // MAJOR_VERSION
      case 0x821c: return [0]; // MINOR_VERSION
      case 0x8894: return [c.buffers.get(ARRAY_BUFFER) ?? 0]; // ARRAY_BUFFER_BINDING
      case 0x8895: return [c.vao.element]; // ELEMENT_ARRAY_BUFFER_BINDING
      case 0x8b8d: return [c.program]; // CURRENT_PROGRAM
    }
    const v = gl.getParameter(pname) as unknown;
    if (v === null || v === undefined) return gl.getError() === 0 ? [0] : (this.#noteError(c, INVALID_ENUM), null);
    if (typeof v === "number" || typeof v === "boolean") return [v];
    if (typeof v === "string") { this.#noteError(c, INVALID_ENUM); return null; }
    if (ArrayBuffer.isView(v)) return v as unknown as ArrayLike<number>;
    if (Array.isArray(v)) return v as boolean[];
    return [this.#idOf(c, v)];
  }
  #noteError(c: Ctx, e: number): void { if (!c.error) c.error = e; }

  // ---- EGL ---------------------------------------------------------------------------------------------------------

  #egl(error: number, value = 0): number { this.#eglError = error; return value; }
  #attribs(ptr: number, wide = false): Map<number, number> {
    const out = new Map<number, number>();
    if (!ptr) return out;
    this.#mem();
    for (let at = ptr >>> 2; ; at += 2) {
      const k = this.#i32[at]!;
      if (k === EGL.NONE || at >= this.#i32.length) break;
      out.set(k, this.#i32[at + 1]!);
    }
    void wide; // (EGLAttrib is intptr_t, 32 bits here: the same walk)
    return out;
  }
  #config(id: number): Config | null { return CONFIGS[id - 1] ?? null; }

  #chooseConfig(attribs: Map<number, number>): Config[] {
    const asked = (k: number) => attribs.get(k);
    const matches = CONFIGS.filter((c) => {
      for (const [k, want] of attribs) {
        if (want === EGL.DONT_CARE) continue;
        const have = configAttrib(c, k);
        if (have === null) continue;
        switch (k) {
          case CFG.SURFACE_TYPE: case CFG.RENDERABLE_TYPE: case CFG.CONFORMANT: if ((have & want) !== want) return false; break;
          case CFG.CONFIG_ID: case CFG.COLOR_BUFFER_TYPE: case CFG.TRANSPARENT_TYPE: case CFG.LEVEL: case CFG.CONFIG_CAVEAT: case CFG.NATIVE_VISUAL_TYPE: if (have !== want) return false; break;
          case CFG.NATIVE_RENDERABLE: case CFG.MAX_PBUFFER_HEIGHT: case CFG.MAX_PBUFFER_WIDTH: case CFG.MAX_PBUFFER_PIXELS: case CFG.NATIVE_VISUAL_ID: break;
          case CFG.MIN_SWAP_INTERVAL: if (have > want) return false; break;
          default: if (have < want) return false;
        }
      }
      return true;
    });
    // EGL's order: more of the colour asked for first, then the smaller buffer, fewer samples, less depth and stencil.
    const colour = (c: Config) => (asked(CFG.RED_SIZE) ? c.red : 0) + (asked(CFG.GREEN_SIZE) ? c.green : 0) + (asked(CFG.BLUE_SIZE) ? c.blue : 0) + (asked(CFG.ALPHA_SIZE) ? c.alpha : 0);
    return matches.sort((a, b) => colour(b) - colour(a) || (a.red + a.green + a.blue + a.alpha) - (b.red + b.green + b.blue + b.alpha)
      || a.samples - b.samples || a.depth - b.depth || a.stencil - b.stencil || a.id - b.id);
  }

  #saidNoGl = false;
  #noGl(): null {
    if (!this.#saidNoGl) this.#host.warn("This program draws with OpenGL, which this browser does not give OSSys here (no WebGL 2; System info says \"Graphics: software (no OpenGL)\"). Hardware acceleration may be turned off in the browser's settings, or the graphics driver refused.");
    this.#saidNoGl = true;
    return null;
  }

  #createContext(config: Config, version: number): Ctx | null {
    // (A browser with no WebGL 2 gives programs no OpenGL: said once in words, as a program's own message rarely is.)
    let canvas: OffscreenCanvas, gl: GL | null;
    try {
      canvas = new OffscreenCanvas(1, 1);
      gl = canvas.getContext("webgl2", {
        alpha: config.alpha > 0, depth: config.depth > 0, stencil: config.stencil > 0, antialias: config.samples > 0,
        premultipliedAlpha: true, preserveDrawingBuffer: false, failIfMajorPerformanceCaveat: false,
      }) as GL | null;
    } catch { return this.#noGl(); }
    if (!gl) return this.#noGl();
    const extensions: string[] = [];
    for (const [name, gles] of EXTENSION_NAMES) if (gl.getExtension(name)) extensions.push(...gles);
    if (version < 3) extensions.push(...ES2_EXTENSIONS);
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    // Whether WebGL takes views of shared memory (a program with threads has its memory shared); if not, data is copied.
    let shared = false;
    if (this.#host.memory() instanceof SharedArrayBuffer) {
      const probe = gl.createBuffer();
      gl.bindBuffer(ARRAY_BUFFER, probe);
      try { gl.bufferData(ARRAY_BUFFER, new Uint8Array(new SharedArrayBuffer(4)), gl.STATIC_DRAW); shared = gl.getError() !== 0; } catch { shared = true; }
      gl.bindBuffer(ARRAY_BUFFER, null);
      gl.deleteBuffer(probe);
    }
    const c: Ctx = {
      id: this.#nextHandle++, config, version, canvas, gl, names: new Map(), ids: new WeakMap(), next: 1, progs: new Map(), program: 0,
      buffers: new Map(), vaos: new Map(), vao: null as unknown as Vao, unpack: new Map(), pack: new Map(), scratch: [], scratchElements: null,
      error: 0, draw: 0, read: 0, extensions, renderer, shared,
    };
    c.vao = this.#vao(c, null);
    return c;
  }

  /** A window surface's size: the canvas's, as the page last wrote it, or what it was made with. */
  #follow(s: Surf): void {
    if (!s.window) return;
    const f = this.#host.frames(s.token);
    if (!f) return;
    const w = Atomics.load(f.header, SURFACE.CANVAS_W), h = Atomics.load(f.header, SURFACE.CANVAS_H);
    if (w > 0 && h > 0) { s.width = w; s.height = h; }
  }
  /** The current context's drawing buffer made the size of its draw surface (which clears it: done only where it is new or just shown). */
  #fit(c: Ctx): void {
    const s = this.#surfaces.get(c.draw);
    if (!s) return;
    this.#follow(s);
    if (c.canvas.width !== s.width) c.canvas.width = s.width;
    if (c.canvas.height !== s.height) c.canvas.height = s.height;
  }

  /** The token of the window surface now drawn in, or 0. */
  drawing(): number { const s = this.#c ? this.#surfaces.get(this.#c.draw) : undefined; return s?.window ? s.token : 0; }

  /** eglSwapBuffers: the frame posted, then the wait for the page (blocking: the worker never runs its event loop). */
  #swap(dpy: number, id: number): number {
    const p = this.#post(dpy, id);
    if (typeof p === "number") return p;
    // Paced by the screen, as a swap chain of three is: the page shows one frame a refresh, in order, and a swap returns
    // once at most one of its frames is still waiting. (Not while the window is not shown, and at most 100 ms: a hidden
    // browser tab shows none.)
    if (p.paced) {
      const until = performance.now() + 100;
      for (let left = 100, taken = Atomics.load(p.header, SURFACE.TAKEN); this.#waiting(p.last, taken) && left > 0; left = until - performance.now(), taken = Atomics.load(p.header, SURFACE.TAKEN)) {
        this.#host.wait(p.header, SURFACE.TAKEN, taken, Math.min(left, 20));
      }
    }
    // The buffer is new after a swap, so following the window's size costs nothing now.
    this.#fit(p.c);
    return 1;
  }

  /**
   * eglSwapBuffers where the program can be suspended (jspi.ts): the same, but the wait is made with the program set
   * aside and the worker back in its event loop, where Chromium lets go of the frames the page has shown. A swap that
   * need not wait still goes back to the event loop once.
   */
  #swapSuspending(dpy: number, id: number): number | Promise<number> {
    const p = this.#post(dpy, id);
    if (typeof p === "number") return p;
    const done = () => { if (this.#c === p.c) this.#fit(p.c); return 1; };
    if (!p.paced) return this.#yield().then(done);
    const until = performance.now() + 100;
    const step = (): Promise<number> | number => {
      const taken = Atomics.load(p.header, SURFACE.TAKEN), left = until - performance.now();
      if (!this.#waiting(p.last, taken) || left <= 0) return done();
      return this.#host.waitAsync!(p.header, SURFACE.TAKEN, taken, Math.min(left, 20)).then(step);
    };
    const taken = Atomics.load(p.header, SURFACE.TAKEN);
    return this.#waiting(p.last, taken) ? step() : this.#yield().then(done);
  }

  /** Whether more than one of the frames up to `last` is still waiting to be shown. */
  #waiting(last: number, taken: number): boolean {
    const ahead = (last - taken) & 0x7fffffff;
    return ahead > 1 && ahead <= 0x3fffffff;
  }

  /** One turn of the worker's event loop. */
  #turn: { port: MessagePort; wake: (() => void)[] } | null = null;
  #yield(): Promise<void> {
    if (!this.#turn) {
      const ch = new MessageChannel();
      const turn = { port: ch.port2, wake: [] as (() => void)[] };
      ch.port1.onmessage = () => turn.wake.shift()?.();
      this.#turn = turn;
    }
    const turn = this.#turn;
    return new Promise<void>((resolve) => { turn.wake.push(resolve); turn.port.postMessage(0); });
  }

  /** The frame taken from the drawing buffer and posted to the page; the swap's result, or what is left to do. */
  #post(dpy: number, id: number): number | { c: Ctx; header: Int32Array; last: number; paced: boolean } {
    if (dpy !== DISPLAY) return this.#egl(EGL.BAD_DISPLAY);
    const s = this.#surfaces.get(id);
    if (!s) return this.#egl(EGL.BAD_SURFACE);
    const c = this.#c;
    if (!c || c.draw !== id) return this.#egl(0x3007); // EGL_BAD_CURRENT_SURFACE
    if (!s.window) return 1;
    const f = this.#host.frames(s.token);
    if (!f) return this.#egl(EGL.BAD_NATIVE_WINDOW);
    const bitmap = c.canvas.transferToImageBitmap();
    const seq = (Atomics.load(f.header, SURFACE.SEQ) + 1) & 0x7fffffff;
    // (At most three frames on their way: more would only queue, and a window never shown would gather them. Counted
    // from the last one posted, not from this one: a frame let go is never shown, so counting it would keep every later
    // one from being posted.)
    const posted = s.posted ?? Atomics.load(f.header, SURFACE.SEQ);
    const ahead = (posted - Atomics.load(f.header, SURFACE.TAKEN)) & 0x7fffffff;
    const inFlight = ahead > 0x3fffffff ? 0 : ahead; // (the page may have taken past it: a window let go takes them all)
    if (inFlight < 3) {
      f.port.postMessage({ seq, bitmap }, [bitmap]);
      s.posted = seq;
    } else bitmap.close();
    Atomics.store(f.header, SURFACE.SEQ, seq);
    return { c, header: f.header, last: s.posted ?? seq, paced: s.interval > 0 && (Atomics.load(f.header, SURFACE.STATE) & SURFACE_STATE.ATTACHED) !== 0 };
  }

  // ---- The imports ------------------------------------------------------------------------------------------------

  imports(): Record<string, (...args: never[]) => unknown> {
    // Every gl* function does nothing (and answers 0) with no context current, as GL leaves it undefined.
    const out: Record<string, (...args: never[]) => unknown> = {};
    const gl = <A extends unknown[]>(name: string, fn: (c: Ctx, gl: GL, ...args: A) => unknown) => {
      switch (fn.length - 2) {
        case 0: out[name] = () => (this.#c ? fn(this.#c, this.#c.gl, ...([] as unknown as A)) : 0); break;
        case 1: out[name] = (a: never) => (this.#c ? fn(this.#c, this.#c.gl, ...([a] as unknown as A)) : 0); break;
        case 2: out[name] = (a: never, b: never) => (this.#c ? fn(this.#c, this.#c.gl, ...([a, b] as unknown as A)) : 0); break;
        case 3: out[name] = (a: never, b: never, d: never) => (this.#c ? fn(this.#c, this.#c.gl, ...([a, b, d] as unknown as A)) : 0); break;
        case 4: out[name] = (a: never, b: never, d: never, e: never) => (this.#c ? fn(this.#c, this.#c.gl, ...([a, b, d, e] as unknown as A)) : 0); break;
        default: out[name] = (...args: never[]) => (this.#c ? fn(this.#c, this.#c.gl, ...(args as unknown as A)) : 0);
      }
    };
    const m = () => { this.#mem(); return this; };

    // -- State
    gl("glActiveTexture", (_c, g, t: number) => g.activeTexture(t));
    gl("glBlendColor", (_c, g, r: number, gg: number, b: number, a: number) => g.blendColor(r, gg, b, a));
    gl("glBlendEquation", (_c, g, mode: number) => g.blendEquation(mode));
    gl("glBlendEquationSeparate", (_c, g, a: number, b: number) => g.blendEquationSeparate(a, b));
    gl("glBlendFunc", (_c, g, s: number, d: number) => g.blendFunc(s, d));
    gl("glBlendFuncSeparate", (_c, g, a: number, b: number, d: number, e: number) => g.blendFuncSeparate(a, b, d, e));
    gl("glClear", (_c, g, mask: number) => g.clear(mask));
    gl("glClearColor", (_c, g, r: number, gg: number, b: number, a: number) => g.clearColor(r, gg, b, a));
    gl("glClearDepthf", (_c, g, d: number) => g.clearDepth(d));
    gl("glClearStencil", (_c, g, s: number) => g.clearStencil(s));
    gl("glColorMask", (_c, g, r: number, gg: number, b: number, a: number) => g.colorMask(!!r, !!gg, !!b, !!a));
    gl("glCullFace", (_c, g, mode: number) => g.cullFace(mode));
    gl("glDepthFunc", (_c, g, f: number) => g.depthFunc(f));
    gl("glDepthMask", (_c, g, f: number) => g.depthMask(!!f));
    gl("glDepthRangef", (_c, g, n: number, f: number) => g.depthRange(n, f));
    gl("glDisable", (_c, g, cap: number) => { if (cap !== 0x8d69) g.disable(cap); else this.#warn("GL_PRIMITIVE_RESTART_FIXED_INDEX is always on in WebGL 2"); });
    gl("glEnable", (_c, g, cap: number) => { if (cap !== 0x8d69) g.enable(cap); });
    gl("glIsEnabled", (_c, g, cap: number) => (cap === 0x8d69 ? 1 : g.isEnabled(cap) ? 1 : 0));
    gl("glFinish", (_c, g) => g.finish());
    gl("glFlush", (_c, g) => g.flush());
    gl("glFrontFace", (_c, g, mode: number) => g.frontFace(mode));
    gl("glHint", (_c, g, t: number, mode: number) => g.hint(t, mode));
    gl("glLineWidth", (_c, g, w: number) => g.lineWidth(w));
    gl("glPixelStorei", (c, g, pname: number, param: number) => {
      // (Kept, to work out how many bytes an image takes; WebGL is told too.)
      const pack = pname === 0x0d05 || pname === 0x0d02 || pname === 0x0d03 || pname === 0x0d04;
      (pack ? c.pack : c.unpack).set(pname, param);
      g.pixelStorei(pname, param);
    });
    gl("glPolygonOffset", (_c, g, f: number, u: number) => g.polygonOffset(f, u));
    gl("glSampleCoverage", (_c, g, v: number, inv: number) => g.sampleCoverage(v, !!inv));
    gl("glScissor", (_c, g, x: number, y: number, w: number, h: number) => g.scissor(x, y, w, h));
    gl("glStencilFunc", (_c, g, f: number, r: number, mask: number) => g.stencilFunc(f, r, mask >>> 0));
    gl("glStencilFuncSeparate", (_c, g, face: number, f: number, r: number, mask: number) => g.stencilFuncSeparate(face, f, r, mask >>> 0));
    gl("glStencilMask", (_c, g, mask: number) => g.stencilMask(mask >>> 0));
    gl("glStencilMaskSeparate", (_c, g, face: number, mask: number) => g.stencilMaskSeparate(face, mask >>> 0));
    gl("glStencilOp", (_c, g, a: number, b: number, d: number) => g.stencilOp(a, b, d));
    gl("glStencilOpSeparate", (_c, g, face: number, a: number, b: number, d: number) => g.stencilOpSeparate(face, a, b, d));
    gl("glViewport", (_c, g, x: number, y: number, w: number, h: number) => g.viewport(x, y, w, h));
    gl("glGetError", (c, g) => { const e = c.error || g.getError(); c.error = 0; return e; });
    gl("glGetBooleanv", (c, _g, pname: number, ptr: number) => { const v = this.#get(c, pname); if (v) { m(); for (let i = 0; i < v.length; i++) this.#u8[(ptr >>> 0) + i] = v[i] ? 1 : 0; } });
    gl("glGetIntegerv", (c, _g, pname: number, ptr: number) => {
      const v = this.#get(c, pname);
      if (!v) return;
      m();
      // (Floats asked for as integers: colours and depths are scaled, as GL scales them; others rounded.)
      const scaled = pname === 0x0c22 || pname === 0x8005 || pname === 0x0b73 || pname === 0x0b70; // COLOR_CLEAR_VALUE, BLEND_COLOR, DEPTH_CLEAR_VALUE, DEPTH_RANGE
      for (let i = 0; i < v.length; i++) {
        const x = Number(v[i]);
        this.#i32[(ptr >>> 2) + i] = scaled ? Math.round(Math.max(-1, Math.min(1, x)) * 0x7fffffff) : Math.round(x);
      }
    });
    gl("glGetFloatv", (c, _g, pname: number, ptr: number) => { const v = this.#get(c, pname); if (v) { m(); for (let i = 0; i < v.length; i++) this.#f32[(ptr >>> 2) + i] = Number(v[i]); } });
    gl("glGetInteger64v", (c, _g, pname: number, ptr: number) => { const v = this.#get(c, pname); if (v) { m(); for (let i = 0; i < v.length; i++) this.#dv.setBigInt64((ptr >>> 0) + i * 8, BigInt(Math.round(Number(v[i]))), true); } });
    gl("glGetIntegeri_v", (c, g, target: number, index: number, ptr: number) => {
      const v = g.getIndexedParameter(target, index) as unknown;
      m();
      this.#i32[ptr >>> 2] = typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : this.#idOf(c, v);
    });
    gl("glGetInteger64i_v", (c, g, target: number, index: number, ptr: number) => {
      const v = g.getIndexedParameter(target, index) as unknown;
      m();
      this.#dv.setBigInt64(ptr >>> 0, BigInt(typeof v === "number" ? v : this.#idOf(c, v)), true);
    });
    out.gl_string = (name: number, index: number, buf: number, len: number) => {
      const c = this.#c;
      if (!c) return -1;
      let s: string | null = null;
      if (index >= 0) s = name === EXTENSIONS ? (c.extensions[index] ?? null) : null;
      else if (name === 0x1f00) s = "OSSys"; // VENDOR
      else if (name === 0x1f01) s = `WebGL 2 (${c.renderer})`; // RENDERER
      else if (name === 0x1f02) s = c.version >= 3 ? "OpenGL ES 3.0 OSSys (WebGL 2.0)" : "OpenGL ES 2.0 OSSys (WebGL 2.0)"; // VERSION
      else if (name === 0x8b8c) s = c.version >= 3 ? "OpenGL ES GLSL ES 3.00" : "OpenGL ES GLSL ES 1.00"; // SHADING_LANGUAGE_VERSION
      else if (name === EXTENSIONS) s = c.extensions.join(" ");
      if (s === null) { this.#noteError(c, index >= 0 ? INVALID_VALUE : INVALID_ENUM); return -1; }
      const bytes = utf8.encode(s);
      if (bytes.length + 1 <= len) { m(); this.#u8.set(bytes, buf >>> 0); this.#u8[(buf >>> 0) + bytes.length] = 0; }
      return bytes.length;
    };
    out.gl_set_error = (e: number) => { if (this.#c) this.#noteError(this.#c, e); };

    // -- Buffers
    gl("glGenBuffers", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createBuffer()));
    gl("glDeleteBuffers", (c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj, id) => {
      g.deleteBuffer(obj as WebGLBuffer);
      for (const [t, b] of c.buffers) if (b === id) c.buffers.set(t, 0);
      if (c.vao.element === id) c.vao.element = 0;
    }));
    gl("glIsBuffer", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isBuffer(o as WebGLBuffer) ? 1 : 0; });
    gl("glBindBuffer", (c, g, target: number, id: number) => {
      const b = this.#bindable(c, id, () => g.createBuffer());
      if (target === ELEMENT_ARRAY_BUFFER) c.vao.element = b ? id >>> 0 : 0;
      else c.buffers.set(target, b ? id >>> 0 : 0);
      g.bindBuffer(target, b);
    });
    gl("glBindBufferBase", (c, g, target: number, index: number, id: number) => {
      const b = this.#bindable(c, id, () => g.createBuffer());
      c.buffers.set(target, b ? id >>> 0 : 0);
      g.bindBufferBase(target, index, b);
    });
    gl("glBindBufferRange", (c, g, target: number, index: number, id: number, offset: number, size: number) => {
      const b = this.#bindable(c, id, () => g.createBuffer());
      c.buffers.set(target, b ? id >>> 0 : 0);
      g.bindBufferRange(target, index, b, offset, size);
    });
    gl("glBufferData", (c, g, target: number, size: number, data: number, usage: number) => {
      if (!data) g.bufferData(target, size, usage);
      else g.bufferData(target, this.#src(data, size, c.shared), usage);
    });
    gl("glBufferSubData", (c, g, target: number, offset: number, size: number, data: number) => g.bufferSubData(target, offset, this.#src(data, size, c.shared)));
    gl("glCopyBufferSubData", (_c, g, r: number, w: number, ro: number, wo: number, size: number) => g.copyBufferSubData(r, w, ro, wo, size));
    gl("glGetBufferParameteriv", (_c, g, target: number, pname: number, ptr: number) => {
      // (BUFFER_MAPPED and the map's access, offset and length are libGLESv2's: 0 here.)
      const v = pname === 0x8764 || pname === 0x8765 ? g.getBufferParameter(target, pname) as number : 0;
      m(); this.#i32[ptr >>> 2] = v;
    });
    gl("glGetBufferParameteri64v", (_c, g, target: number, pname: number, ptr: number) => {
      const v = pname === 0x8764 || pname === 0x8765 ? g.getBufferParameter(target, pname) as number : 0;
      m(); this.#dv.setBigInt64(ptr >>> 0, BigInt(v), true);
    });
    // (glMapBufferRange and its family are libGLESv2's, in C, over these two.)
    out.gl_buffer_read = (target: number, offset: number, size: number, ptr: number) => {
      const c = this.#c;
      if (!c) return 0;
      const copy = new Uint8Array(size);
      c.gl.getBufferSubData(target, offset, copy);
      m(); this.#u8.set(copy, ptr >>> 0);
      return 1;
    };
    out.gl_buffer_size = (target: number) => (this.#c ? (this.#c.gl.getBufferParameter(target, this.#c.gl.BUFFER_SIZE) as number | null) ?? -1 : -1);

    // -- Vertex arrays and attributes
    gl("glGenVertexArrays", (c, g, n: number, ptr: number) => {
      m();
      for (let i = 0; i < n; i++) {
        const obj = g.createVertexArray();
        const id = this.#name(c, obj);
        c.vaos.set(id, this.#vao(c, obj));
        this.#u32[(ptr >>> 2) + i] = id;
      }
    });
    gl("glDeleteVertexArrays", (c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj, id) => {
      if (c.vao.obj === obj) { c.vao = c.vaos.get(0) ?? this.#vao(c, null); g.bindVertexArray(null); }
      g.deleteVertexArray(obj as WebGLVertexArrayObject);
      c.vaos.delete(id);
    }));
    gl("glIsVertexArray", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isVertexArray(o as WebGLVertexArrayObject) ? 1 : 0; });
    gl("glBindVertexArray", (c, g, id: number) => {
      if (!c.vaos.has(0)) c.vaos.set(0, c.vao.obj ? this.#vao(c, null) : c.vao);
      let v = c.vaos.get(id >>> 0);
      if (!v) {
        const obj = this.#bindable(c, id, () => g.createVertexArray());
        v = this.#vao(c, obj);
        c.vaos.set(id >>> 0, v);
      }
      c.vao = v;
      g.bindVertexArray(v.obj);
    });
    gl("glEnableVertexAttribArray", (c, g, i: number) => { const a = c.vao.attribs[i]; if (a) a.enabled = true; g.enableVertexAttribArray(i); });
    gl("glDisableVertexAttribArray", (c, g, i: number) => { const a = c.vao.attribs[i]; if (a) a.enabled = false; g.disableVertexAttribArray(i); });
    gl("glVertexAttribPointer", (_c, _g, i: number, size: number, type: number, norm: number, stride: number, ptr: number) => this.#attribPointer(i, size, type, norm, stride, ptr, false));
    gl("glVertexAttribIPointer", (_c, _g, i: number, size: number, type: number, stride: number, ptr: number) => this.#attribPointer(i, size, type, 0, stride, ptr, true));
    gl("glVertexAttribDivisor", (c, g, i: number, d: number) => { const a = c.vao.attribs[i]; if (a) a.divisor = d; g.vertexAttribDivisor(i, d); });
    for (const n of [1, 2, 3, 4] as const) {
      out[`glVertexAttrib${n}f`] = (i: number, x: number, y = 0, z = 0, w = 1) => { const g = this.#c?.gl; if (g) g.vertexAttrib4f(i, x, n > 1 ? y : 0, n > 2 ? z : 0, n > 3 ? w : 1); };
      out[`glVertexAttrib${n}fv`] = (i: number, ptr: number) => {
        const g = this.#c?.gl;
        if (!g) return;
        m();
        const v = this.#f32.subarray(ptr >>> 2, (ptr >>> 2) + n);
        g.vertexAttrib4f(i, v[0]!, n > 1 ? v[1]! : 0, n > 2 ? v[2]! : 0, n > 3 ? v[3]! : 1);
      };
    }
    gl("glVertexAttribI4i", (_c, g, i: number, x: number, y: number, z: number, w: number) => g.vertexAttribI4i(i, x, y, z, w));
    gl("glVertexAttribI4ui", (_c, g, i: number, x: number, y: number, z: number, w: number) => g.vertexAttribI4ui(i, x >>> 0, y >>> 0, z >>> 0, w >>> 0));
    gl("glVertexAttribI4iv", (_c, g, i: number, ptr: number) => { const v = this.#ints(ptr, 4); g.vertexAttribI4i(i, v[0]!, v[1]!, v[2]!, v[3]!); });
    gl("glVertexAttribI4uiv", (_c, g, i: number, ptr: number) => { const v = this.#ints(ptr, 4); g.vertexAttribI4ui(i, v[0]! >>> 0, v[1]! >>> 0, v[2]! >>> 0, v[3]! >>> 0); });
    const getAttrib = (c: Ctx, g: GL, i: number, pname: number): ArrayLike<number> => {
      const a = c.vao.attribs[i];
      if (a?.client) {
        switch (pname) {
          case 0x889f: return [0]; // VERTEX_ATTRIB_ARRAY_BUFFER_BINDING
          case 0x8623: return [a.size];
          case 0x8624: return [a.stride];
          case 0x8625: return [a.type];
          case 0x886a: return [Number(a.normalized)];
          case 0x88fd: return [Number(a.integer)];
        }
      }
      const v = g.getVertexAttrib(i, pname) as unknown;
      if (typeof v === "number" || typeof v === "boolean") return [Number(v)];
      if (ArrayBuffer.isView(v)) return v as unknown as ArrayLike<number>;
      return [this.#idOf(c, v)];
    };
    gl("glGetVertexAttribfv", (c, g, i: number, pname: number, ptr: number) => { const v = getAttrib(c, g, i, pname); m(); for (let k = 0; k < v.length; k++) this.#f32[(ptr >>> 2) + k] = v[k]!; });
    gl("glGetVertexAttribiv", (c, g, i: number, pname: number, ptr: number) => { const v = getAttrib(c, g, i, pname); m(); for (let k = 0; k < v.length; k++) this.#i32[(ptr >>> 2) + k] = Math.round(v[k]!); });
    gl("glGetVertexAttribIiv", (c, g, i: number, pname: number, ptr: number) => this.#putInts(ptr, getAttrib(c, g, i, pname)));
    gl("glGetVertexAttribIuiv", (c, g, i: number, pname: number, ptr: number) => this.#putInts(ptr, getAttrib(c, g, i, pname)));
    gl("glGetVertexAttribPointerv", (c, g, i: number, _pname: number, ptr: number) => {
      const a = c.vao.attribs[i];
      m(); this.#u32[ptr >>> 2] = a?.client ? a.ptr : (g.getVertexAttribOffset(i, g.VERTEX_ATTRIB_ARRAY_POINTER) as number);
    });

    // -- Drawing
    gl("glDrawArrays", (c, g, mode: number, first: number, count: number) => {
      if (c.vao.clients) this.#clientArrays(c, first, count, 1);
      g.drawArrays(mode, first, count);
    });
    gl("glDrawArraysInstanced", (c, g, mode: number, first: number, count: number, instances: number) => {
      if (c.vao.clients) this.#clientArrays(c, first, count, instances);
      g.drawArraysInstanced(mode, first, count, instances);
    });
    gl("glDrawElements", (_c, _g, mode: number, count: number, type: number, indices: number) => this.#drawElements(mode, count, type, indices, 1));
    gl("glDrawElementsInstanced", (_c, _g, mode: number, count: number, type: number, indices: number, instances: number) => this.#drawElements(mode, count, type, indices, instances));
    gl("glDrawRangeElements", (_c, _g, mode: number, start: number, end: number, count: number, type: number, indices: number) => this.#drawElements(mode, count, type, indices, 1, [start >>> 0, end >>> 0]));
    gl("glDrawBuffers", (_c, g, n: number, ptr: number) => g.drawBuffers(this.#ints(ptr, n)));
    gl("glReadBuffer", (_c, g, src: number) => g.readBuffer(src));
    gl("glClearBufferiv", (_c, g, buffer: number, draw: number, ptr: number) => g.clearBufferiv(buffer, draw, this.#ints(ptr, buffer === 0x1800 ? 4 : 1)));
    gl("glClearBufferuiv", (_c, g, buffer: number, draw: number, ptr: number) => g.clearBufferuiv(buffer, draw, this.#ints(ptr, 4).map((x) => x >>> 0)));
    gl("glClearBufferfv", (_c, g, buffer: number, draw: number, ptr: number) => { m(); g.clearBufferfv(buffer, draw, Array.from(this.#f32.subarray(ptr >>> 2, (ptr >>> 2) + (buffer === 0x1800 ? 4 : 1)))); });
    gl("glClearBufferfi", (_c, g, buffer: number, draw: number, depth: number, stencil: number) => g.clearBufferfi(buffer, draw, depth, stencil));
    gl("glReadPixels", (c, g, x: number, y: number, w: number, h: number, format: number, type: number, ptr: number) => {
      if (c.buffers.get(PIXEL_PACK_BUFFER)) { g.readPixels(x, y, w, h, format, type, ptr >>> 0); return; }
      const bytes = this.#imageBytes(c, w, h, 1, format, type, true);
      if (!bytes) { g.readPixels(x, y, w, h, format, type, new (pixelArray(type))(0)); return; }
      m();
      const T = pixelArray(type);
      const at = ptr >>> 0;
      if (!c.shared && at % T.BYTES_PER_ELEMENT === 0) g.readPixels(x, y, w, h, format, type, new T(this.#u8.buffer as ArrayBuffer, at, Math.ceil(bytes / T.BYTES_PER_ELEMENT)));
      else {
        const into = new T(Math.ceil(bytes / T.BYTES_PER_ELEMENT));
        g.readPixels(x, y, w, h, format, type, into);
        m(); this.#u8.set(new Uint8Array(into.buffer, 0, bytes), at);
      }
    });

    // -- Textures
    gl("glGenTextures", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createTexture()));
    gl("glDeleteTextures", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteTexture(obj as WebGLTexture)));
    gl("glIsTexture", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isTexture(o as WebGLTexture) ? 1 : 0; });
    gl("glBindTexture", (c, g, target: number, id: number) => g.bindTexture(target, this.#bindable(c, id, () => g.createTexture())));
    gl("glGenerateMipmap", (_c, g, target: number) => g.generateMipmap(target));
    gl("glTexParameterf", (_c, g, t: number, p: number, v: number) => g.texParameterf(t, p, v));
    gl("glTexParameteri", (_c, g, t: number, p: number, v: number) => g.texParameteri(t, p, v));
    gl("glTexParameterfv", (_c, g, t: number, p: number, ptr: number) => { m(); g.texParameterf(t, p, this.#f32[ptr >>> 2]!); });
    gl("glTexParameteriv", (_c, g, t: number, p: number, ptr: number) => { m(); g.texParameteri(t, p, this.#i32[ptr >>> 2]!); });
    gl("glGetTexParameterfv", (_c, g, t: number, p: number, ptr: number) => { m(); this.#f32[ptr >>> 2] = Number(g.getTexParameter(t, p)); });
    gl("glGetTexParameteriv", (_c, g, t: number, p: number, ptr: number) => { m(); this.#i32[ptr >>> 2] = Number(g.getTexParameter(t, p)); });
    /** GL ES 2.0's unsized float, half-float and depth textures, as WebGL 2 wants them: sized. */
    const sized = (internal: number, format: number, type: number): [number, number] => {
      if (type === HALF_FLOAT_OES) type = HALF_FLOAT;
      if (internal === format) {
        if (type === FLOAT) internal = ({ 0x1908: 0x8814, 0x1907: 0x8815, 0x8227: 0x8230, 0x1903: 0x822e } as Record<number, number>)[format] ?? internal;
        else if (type === HALF_FLOAT) internal = ({ 0x1908: 0x881a, 0x1907: 0x881b, 0x8227: 0x822f, 0x1903: 0x822d } as Record<number, number>)[format] ?? internal;
        else if (format === 0x1902) internal = type === UNSIGNED_INT ? 0x81a6 : type === FLOAT ? 0x8cac : 0x81a5; // DEPTH_COMPONENT24, 32F, 16
        else if (format === 0x84f9) internal = 0x88f0; // DEPTH24_STENCIL8
      }
      return [internal, type];
    };
    const image = (c: Ctx, w: number, h: number, d: number, format: number, type: number, ptr: number): ArrayBufferView | number | null => {
      if (c.buffers.get(PIXEL_UNPACK_BUFFER)) return ptr >>> 0;
      if (!ptr) return null;
      return this.#pixels(ptr, this.#imageBytes(c, w, h, d, format, type, false), type, c);
    };
    gl("glTexImage2D", (c, g, target: number, level: number, internal: number, w: number, h: number, border: number, format: number, type: number, ptr: number) => {
      const [i, t] = sized(internal, format, type);
      const px = image(c, w, h, 1, format, t, ptr);
      if (typeof px === "number") g.texImage2D(target, level, i, w, h, border, format, t, px);
      else g.texImage2D(target, level, i, w, h, border, format, t, px);
    });
    gl("glTexSubImage2D", (c, g, target: number, level: number, x: number, y: number, w: number, h: number, format: number, type: number, ptr: number) => {
      const t = type === HALF_FLOAT_OES ? HALF_FLOAT : type;
      const px = image(c, w, h, 1, format, t, ptr);
      if (typeof px === "number") g.texSubImage2D(target, level, x, y, w, h, format, t, px);
      else g.texSubImage2D(target, level, x, y, w, h, format, t, px);
    });
    gl("glTexImage3D", (c, g, target: number, level: number, internal: number, w: number, h: number, d: number, border: number, format: number, type: number, ptr: number) => {
      const [i, t] = sized(internal, format, type);
      const px = image(c, w, h, d, format, t, ptr);
      if (typeof px === "number") g.texImage3D(target, level, i, w, h, d, border, format, t, px);
      else g.texImage3D(target, level, i, w, h, d, border, format, t, px);
    });
    gl("glTexSubImage3D", (c, g, target: number, level: number, x: number, y: number, z: number, w: number, h: number, d: number, format: number, type: number, ptr: number) => {
      const t = type === HALF_FLOAT_OES ? HALF_FLOAT : type;
      const px = image(c, w, h, d, format, t, ptr);
      if (typeof px === "number") g.texSubImage3D(target, level, x, y, z, w, h, d, format, t, px);
      else g.texSubImage3D(target, level, x, y, z, w, h, d, format, t, px ?? null);
    });
    gl("glTexStorage2D", (_c, g, target: number, levels: number, internal: number, w: number, h: number) => g.texStorage2D(target, levels, internal, w, h));
    gl("glTexStorage3D", (_c, g, target: number, levels: number, internal: number, w: number, h: number, d: number) => g.texStorage3D(target, levels, internal, w, h, d));
    gl("glCopyTexImage2D", (_c, g, target: number, level: number, internal: number, x: number, y: number, w: number, h: number, border: number) => g.copyTexImage2D(target, level, internal, x, y, w, h, border));
    gl("glCopyTexSubImage2D", (_c, g, target: number, level: number, xo: number, yo: number, x: number, y: number, w: number, h: number) => g.copyTexSubImage2D(target, level, xo, yo, x, y, w, h));
    gl("glCopyTexSubImage3D", (_c, g, target: number, level: number, xo: number, yo: number, zo: number, x: number, y: number, w: number, h: number) => g.copyTexSubImage3D(target, level, xo, yo, zo, x, y, w, h));
    const compressed = (c: Ctx, size: number, ptr: number): ArrayBufferView | number => (c.buffers.get(PIXEL_UNPACK_BUFFER) ? ptr >>> 0 : this.#src(ptr, size, c.shared));
    gl("glCompressedTexImage2D", (c, g, target: number, level: number, internal: number, w: number, h: number, border: number, size: number, ptr: number) => {
      const d = compressed(c, size, ptr);
      if (typeof d === "number") g.compressedTexImage2D(target, level, internal, w, h, border, size, d);
      else g.compressedTexImage2D(target, level, internal, w, h, border, d);
    });
    gl("glCompressedTexSubImage2D", (c, g, target: number, level: number, x: number, y: number, w: number, h: number, format: number, size: number, ptr: number) => {
      const d = compressed(c, size, ptr);
      if (typeof d === "number") g.compressedTexSubImage2D(target, level, x, y, w, h, format, size, d);
      else g.compressedTexSubImage2D(target, level, x, y, w, h, format, d);
    });
    gl("glCompressedTexImage3D", (c, g, target: number, level: number, internal: number, w: number, h: number, dd: number, border: number, size: number, ptr: number) => {
      const d = compressed(c, size, ptr);
      if (typeof d === "number") g.compressedTexImage3D(target, level, internal, w, h, dd, border, size, d);
      else g.compressedTexImage3D(target, level, internal, w, h, dd, border, d);
    });
    gl("glCompressedTexSubImage3D", (c, g, target: number, level: number, x: number, y: number, z: number, w: number, h: number, dd: number, format: number, size: number, ptr: number) => {
      const d = compressed(c, size, ptr);
      if (typeof d === "number") g.compressedTexSubImage3D(target, level, x, y, z, w, h, dd, format, size, d);
      else g.compressedTexSubImage3D(target, level, x, y, z, w, h, dd, format, d);
    });

    // -- Samplers
    gl("glGenSamplers", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createSampler()));
    gl("glDeleteSamplers", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteSampler(obj as WebGLSampler)));
    gl("glIsSampler", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isSampler(o as WebGLSampler) ? 1 : 0; });
    gl("glBindSampler", (c, g, unit: number, id: number) => g.bindSampler(unit, this.#bindable(c, id, () => g.createSampler())));
    const sampler = (c: Ctx, id: number) => (c.names.get(id >>> 0) as WebGLSampler | undefined) ?? null;
    gl("glSamplerParameteri", (c, g, s: number, p: number, v: number) => { const o = sampler(c, s); if (o) g.samplerParameteri(o, p, v); });
    gl("glSamplerParameterf", (c, g, s: number, p: number, v: number) => { const o = sampler(c, s); if (o) g.samplerParameterf(o, p, v); });
    gl("glSamplerParameteriv", (c, g, s: number, p: number, ptr: number) => { const o = sampler(c, s); m(); if (o) g.samplerParameteri(o, p, this.#i32[ptr >>> 2]!); });
    gl("glSamplerParameterfv", (c, g, s: number, p: number, ptr: number) => { const o = sampler(c, s); m(); if (o) g.samplerParameterf(o, p, this.#f32[ptr >>> 2]!); });
    gl("glGetSamplerParameteriv", (c, g, s: number, p: number, ptr: number) => { const o = sampler(c, s); m(); this.#i32[ptr >>> 2] = o ? Number(g.getSamplerParameter(o, p)) : 0; });
    gl("glGetSamplerParameterfv", (c, g, s: number, p: number, ptr: number) => { const o = sampler(c, s); m(); this.#f32[ptr >>> 2] = o ? Number(g.getSamplerParameter(o, p)) : 0; });

    // -- Framebuffers and renderbuffers
    gl("glGenFramebuffers", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createFramebuffer()));
    gl("glDeleteFramebuffers", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteFramebuffer(obj as WebGLFramebuffer)));
    gl("glIsFramebuffer", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isFramebuffer(o as WebGLFramebuffer) ? 1 : 0; });
    gl("glBindFramebuffer", (c, g, target: number, id: number) => g.bindFramebuffer(target, this.#bindable(c, id, () => g.createFramebuffer())));
    gl("glCheckFramebufferStatus", (_c, g, target: number) => g.checkFramebufferStatus(target));
    gl("glGenRenderbuffers", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createRenderbuffer()));
    gl("glDeleteRenderbuffers", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteRenderbuffer(obj as WebGLRenderbuffer)));
    gl("glIsRenderbuffer", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isRenderbuffer(o as WebGLRenderbuffer) ? 1 : 0; });
    gl("glBindRenderbuffer", (c, g, target: number, id: number) => g.bindRenderbuffer(target, this.#bindable(c, id, () => g.createRenderbuffer())));
    // (GL ES 2.0's RGB8_OES, RGBA8_OES and DEPTH24_STENCIL8_OES are ES 3.0's own numbers.)
    gl("glRenderbufferStorage", (_c, g, target: number, internal: number, w: number, h: number) => g.renderbufferStorage(target, internal === 0x1902 ? 0x81a5 : internal, w, h));
    gl("glRenderbufferStorageMultisample", (_c, g, target: number, samples: number, internal: number, w: number, h: number) => g.renderbufferStorageMultisample(target, samples, internal, w, h));
    gl("glFramebufferRenderbuffer", (c, g, target: number, attachment: number, rbTarget: number, id: number) => g.framebufferRenderbuffer(target, attachment, rbTarget, (c.names.get(id >>> 0) as WebGLRenderbuffer | undefined) ?? null));
    gl("glFramebufferTexture2D", (c, g, target: number, attachment: number, texTarget: number, id: number, level: number) => g.framebufferTexture2D(target, attachment, texTarget, (c.names.get(id >>> 0) as WebGLTexture | undefined) ?? null, level));
    gl("glFramebufferTextureLayer", (c, g, target: number, attachment: number, id: number, level: number, layer: number) => g.framebufferTextureLayer(target, attachment, (c.names.get(id >>> 0) as WebGLTexture | undefined) ?? null, level, layer));
    gl("glBlitFramebuffer", (_c, g, a: number, b: number, d: number, e: number, f: number, h: number, i: number, j: number, mask: number, filter: number) => g.blitFramebuffer(a, b, d, e, f, h, i, j, mask, filter));
    gl("glInvalidateFramebuffer", (_c, g, target: number, n: number, ptr: number) => g.invalidateFramebuffer(target, this.#ints(ptr, n)));
    gl("glInvalidateSubFramebuffer", (_c, g, target: number, n: number, ptr: number, x: number, y: number, w: number, h: number) => g.invalidateSubFramebuffer(target, this.#ints(ptr, n), x, y, w, h));
    gl("glGetFramebufferAttachmentParameteriv", (c, g, target: number, attachment: number, pname: number, ptr: number) => {
      const v = g.getFramebufferAttachmentParameter(target, attachment, pname) as unknown;
      m(); this.#i32[ptr >>> 2] = typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : this.#idOf(c, v);
    });
    gl("glGetRenderbufferParameteriv", (_c, g, target: number, pname: number, ptr: number) => { m(); this.#i32[ptr >>> 2] = Number(g.getRenderbufferParameter(target, pname)); });
    gl("glGetInternalformativ", (_c, g, target: number, internal: number, pname: number, count: number, ptr: number) => {
      const samples = g.getInternalformatParameter(target, internal, g.SAMPLES) as Int32Array | null;
      const v = pname === 0x9380 ? [samples?.length ?? 0] : Array.from(samples ?? []); // NUM_SAMPLE_COUNTS, or SAMPLES
      this.#putInts(ptr, v.slice(0, count));
    });

    // -- Shaders and programs (one name space, as GL has it)
    gl("glCreateShader", (c, g, type: number) => {
      const obj = g.createShader(type);
      if (!obj) return 0;
      const id = this.#name(c, obj);
      c.names.delete(id);
      c.progs.set(id, { obj, shader: true, locs: [], byName: new Map() });
      return id;
    });
    gl("glCreateProgram", (c, g) => {
      const obj = g.createProgram();
      if (!obj) return 0;
      const id = this.#name(c, obj);
      c.names.delete(id);
      c.progs.set(id, { obj, shader: false, locs: [], byName: new Map() });
      return id;
    });
    gl("glDeleteShader", (c, g, id: number) => { const s = this.#shader(c, id); if (s) { g.deleteShader(s); c.progs.delete(id >>> 0); } });
    gl("glDeleteProgram", (c, g, id: number) => { const p = this.#program(c, id); if (p) { g.deleteProgram(p); if (c.program !== id >>> 0) c.progs.delete(id >>> 0); } });
    gl("glIsShader", (c, _g, id: number) => (this.#shader(c, id) ? 1 : 0));
    gl("glIsProgram", (c, _g, id: number) => (this.#program(c, id) ? 1 : 0));
    gl("glShaderSource", (c, g, id: number, count: number, strings: number, lengths: number) => {
      const s = this.#shader(c, id);
      if (!s) return this.#noteError(c, INVALID_VALUE);
      m();
      let source = "";
      for (let i = 0; i < count; i++) {
        const at = this.#u32[(strings >>> 2) + i]!;
        const len = lengths ? this.#i32[(lengths >>> 2) + i]! : -1;
        source += this.#str(at, len);
      }
      g.shaderSource(s, source);
    });
    gl("glCompileShader", (c, g, id: number) => { const s = this.#shader(c, id); if (s) g.compileShader(s); });
    gl("glReleaseShaderCompiler", () => undefined);
    gl("glShaderBinary", (c) => this.#noteError(c, INVALID_ENUM));
    gl("glAttachShader", (c, g, p: number, s: number) => { const pp = this.#program(c, p), ss = this.#shader(c, s); if (pp && ss) g.attachShader(pp, ss); else this.#noteError(c, INVALID_VALUE); });
    gl("glDetachShader", (c, g, p: number, s: number) => { const pp = this.#program(c, p), ss = this.#shader(c, s); if (pp && ss) g.detachShader(pp, ss); });
    gl("glBindAttribLocation", (c, g, p: number, i: number, name: number) => { const pp = this.#program(c, p); if (pp) g.bindAttribLocation(pp, i, this.#str(name)); });
    gl("glLinkProgram", (c, g, id: number) => {
      const p = this.#prog(c, id);
      if (!p || p.shader) return this.#noteError(c, INVALID_VALUE);
      g.linkProgram(p.obj as WebGLProgram);
      this.#mapUniforms(c, p);
    });
    gl("glValidateProgram", (c, g, id: number) => { const p = this.#program(c, id); if (p) g.validateProgram(p); });
    gl("glUseProgram", (c, g, id: number) => {
      const was = c.program;
      c.program = id >>> 0;
      g.useProgram(this.#program(c, id));
      // (A program deleted while in use goes when it is no longer used, as GL has it.)
      const old = c.progs.get(was);
      if (was && was !== c.program && old && !old.shader && g.isContextLost() === false && !g.isProgram(old.obj as WebGLProgram)) c.progs.delete(was);
    });
    gl("glGetShaderiv", (c, g, id: number, pname: number, ptr: number) => {
      const s = this.#shader(c, id);
      if (!s) return this.#noteError(c, INVALID_VALUE);
      let v: number;
      if (pname === 0x8b84) { const log = g.getShaderInfoLog(s) ?? ""; v = log ? log.length + 1 : 0; } // INFO_LOG_LENGTH
      else if (pname === 0x8b88) { const src = g.getShaderSource(s) ?? ""; v = src ? src.length + 1 : 0; } // SHADER_SOURCE_LENGTH
      else v = Number(g.getShaderParameter(s, pname));
      m(); this.#i32[ptr >>> 2] = v;
    });
    gl("glGetProgramiv", (c, g, id: number, pname: number, ptr: number) => {
      const p = this.#program(c, id);
      if (!p) return this.#noteError(c, INVALID_VALUE);
      const longest = (n: number, name: (i: number) => string | undefined) => { let most = 0; for (let i = 0; i < n; i++) most = Math.max(most, (name(i)?.length ?? -1) + 1); return most; };
      let v: number;
      switch (pname) {
        case 0x8b84: { const log = g.getProgramInfoLog(p) ?? ""; v = log ? log.length + 1 : 0; break; } // INFO_LOG_LENGTH
        case 0x8b87: v = longest(g.getProgramParameter(p, g.ACTIVE_UNIFORMS) as number, (i) => g.getActiveUniform(p, i)?.name); break;
        case 0x8b8a: v = longest(g.getProgramParameter(p, g.ACTIVE_ATTRIBUTES) as number, (i) => g.getActiveAttrib(p, i)?.name); break;
        case 0x8a35: v = longest(g.getProgramParameter(p, g.ACTIVE_UNIFORM_BLOCKS) as number, (i) => g.getActiveUniformBlockName(p, i) ?? undefined); break;
        case 0x8c76: v = longest(g.getProgramParameter(p, g.TRANSFORM_FEEDBACK_VARYINGS) as number, (i) => g.getTransformFeedbackVarying(p, i)?.name); break;
        case 0x8741: case 0x8257: v = 0; break; // PROGRAM_BINARY_LENGTH, PROGRAM_BINARY_RETRIEVABLE_HINT
        default: v = Number(g.getProgramParameter(p, pname));
      }
      m(); this.#i32[ptr >>> 2] = v;
    });
    gl("glGetShaderInfoLog", (c, g, id: number, size: number, len: number, buf: number) => { const s = this.#shader(c, id); this.#putStr(s ? g.getShaderInfoLog(s) ?? "" : "", size, len, buf); });
    gl("glGetProgramInfoLog", (c, g, id: number, size: number, len: number, buf: number) => { const p = this.#program(c, id); this.#putStr(p ? g.getProgramInfoLog(p) ?? "" : "", size, len, buf); });
    gl("glGetShaderSource", (c, g, id: number, size: number, len: number, buf: number) => { const s = this.#shader(c, id); this.#putStr(s ? g.getShaderSource(s) ?? "" : "", size, len, buf); });
    gl("glGetShaderPrecisionFormat", (_c, g, shader: number, precision: number, range: number, ptr: number) => {
      const f = g.getShaderPrecisionFormat(shader, precision);
      this.#putInts(range, [f?.rangeMin ?? 0, f?.rangeMax ?? 0]);
      this.#putInts(ptr, [f?.precision ?? 0]);
    });
    gl("glGetAttachedShaders", (c, g, id: number, most: number, count: number, ptr: number) => {
      const p = this.#program(c, id);
      const ids = (p ? g.getAttachedShaders(p) ?? [] : []).map((s) => [...c.progs].find(([, v]) => v.obj === s)?.[0] ?? 0).slice(0, Math.max(0, most));
      if (count) this.#putInts(count, [ids.length]);
      this.#putInts(ptr, ids);
    });
    const active = (info: WebGLActiveInfo | null, size: number, len: number, sizePtr: number, typePtr: number, name: number) => {
      this.#putStr(info?.name ?? "", size, len, name);
      if (sizePtr) this.#putInts(sizePtr, [info?.size ?? 0]);
      if (typePtr) this.#putInts(typePtr, [info?.type ?? 0]);
    };
    gl("glGetActiveAttrib", (c, g, id: number, i: number, size: number, len: number, sz: number, type: number, name: number) => { const p = this.#program(c, id); active(p ? g.getActiveAttrib(p, i) : null, size, len, sz, type, name); });
    gl("glGetActiveUniform", (c, g, id: number, i: number, size: number, len: number, sz: number, type: number, name: number) => { const p = this.#program(c, id); active(p ? g.getActiveUniform(p, i) : null, size, len, sz, type, name); });
    gl("glGetTransformFeedbackVarying", (c, g, id: number, i: number, size: number, len: number, sz: number, type: number, name: number) => { const p = this.#program(c, id); active(p ? g.getTransformFeedbackVarying(p, i) : null, size, len, sz, type, name); });
    gl("glGetAttribLocation", (c, g, id: number, name: number) => { const p = this.#program(c, id); return p ? g.getAttribLocation(p, this.#str(name)) : -1; });
    gl("glGetFragDataLocation", (c, g, id: number, name: number) => { const p = this.#program(c, id); return p ? g.getFragDataLocation(p, this.#str(name)) : -1; });
    gl("glGetUniformLocation", (c, g, id: number, namePtr: number) => {
      const p = this.#prog(c, id);
      if (!p || p.shader) { this.#noteError(c, INVALID_VALUE); return -1; }
      const name = this.#str(namePtr);
      const known = p.byName.get(name);
      if (known !== undefined) return known;
      const loc = g.getUniformLocation(p.obj as WebGLProgram, name);
      if (!loc) return -1;
      p.locs.push(loc);
      p.byName.set(name, p.locs.length - 1);
      return p.locs.length - 1;
    });
    const uniformValue = (c: Ctx, g: GL, id: number, location: number): ArrayLike<number | boolean> => {
      const p = this.#prog(c, id);
      const loc = p && !p.shader && location >= 0 ? p.locs[location] : null;
      const v = loc ? (g.getUniform(p!.obj as WebGLProgram, loc) as unknown) : null;
      if (v === null || v === undefined) { this.#noteError(c, INVALID_OPERATION); return []; }
      return typeof v === "number" || typeof v === "boolean" ? [v] : (v as ArrayLike<number>);
    };
    gl("glGetUniformfv", (c, g, id: number, loc: number, ptr: number) => { const v = uniformValue(c, g, id, loc); m(); for (let i = 0; i < v.length; i++) this.#f32[(ptr >>> 2) + i] = Number(v[i]); });
    gl("glGetUniformiv", (c, g, id: number, loc: number, ptr: number) => this.#putInts(ptr, uniformValue(c, g, id, loc)));
    gl("glGetUniformuiv", (c, g, id: number, loc: number, ptr: number) => this.#putInts(ptr, uniformValue(c, g, id, loc)));
    // Uniforms: the scalar forms, then the vector forms straight from the program's memory.
    gl("glUniform1f", (c, g, l: number, a: number) => g.uniform1f(this.#loc(c, l), a));
    gl("glUniform2f", (c, g, l: number, a: number, b: number) => g.uniform2f(this.#loc(c, l), a, b));
    gl("glUniform3f", (c, g, l: number, a: number, b: number, d: number) => g.uniform3f(this.#loc(c, l), a, b, d));
    gl("glUniform4f", (c, g, l: number, a: number, b: number, d: number, e: number) => g.uniform4f(this.#loc(c, l), a, b, d, e));
    gl("glUniform1i", (c, g, l: number, a: number) => g.uniform1i(this.#loc(c, l), a));
    gl("glUniform2i", (c, g, l: number, a: number, b: number) => g.uniform2i(this.#loc(c, l), a, b));
    gl("glUniform3i", (c, g, l: number, a: number, b: number, d: number) => g.uniform3i(this.#loc(c, l), a, b, d));
    gl("glUniform4i", (c, g, l: number, a: number, b: number, d: number, e: number) => g.uniform4i(this.#loc(c, l), a, b, d, e));
    gl("glUniform1ui", (c, g, l: number, a: number) => g.uniform1ui(this.#loc(c, l), a >>> 0));
    gl("glUniform2ui", (c, g, l: number, a: number, b: number) => g.uniform2ui(this.#loc(c, l), a >>> 0, b >>> 0));
    gl("glUniform3ui", (c, g, l: number, a: number, b: number, d: number) => g.uniform3ui(this.#loc(c, l), a >>> 0, b >>> 0, d >>> 0));
    gl("glUniform4ui", (c, g, l: number, a: number, b: number, d: number, e: number) => g.uniform4ui(this.#loc(c, l), a >>> 0, b >>> 0, d >>> 0, e >>> 0));
    const vec = (kind: "f" | "i" | "ui", n: 1 | 2 | 3 | 4) => (c: Ctx, g: GL, l: number, count: number, ptr: number) => {
      const loc = this.#loc(c, l);
      if (!loc || count <= 0) return;
      m();
      const at = ptr >>> 2, len = count * n;
      const src = kind === "f" ? this.#f32 : kind === "i" ? this.#i32 : this.#u32;
      const data = c.shared ? src.slice(at, at + len) : src;
      const off = c.shared ? 0 : at;
      const name = `uniform${n}${kind}v` as const;
      (g[name] as unknown as (l: WebGLUniformLocation, d: ArrayLike<number>, o: number, len: number) => void).call(g, loc, data, off, len);
    };
    for (const n of [1, 2, 3, 4] as const) {
      gl(`glUniform${n}fv`, vec("f", n));
      gl(`glUniform${n}iv`, vec("i", n));
      gl(`glUniform${n}uiv`, vec("ui", n));
    }
    const matrix = (cols: number, rows: number) => (c: Ctx, g: GL, l: number, count: number, transpose: number, ptr: number) => {
      const loc = this.#loc(c, l);
      if (!loc || count <= 0) return;
      m();
      const size = cols * rows, at = ptr >>> 2;
      let data: Float32Array = this.#f32.slice(at, at + count * size);
      if (transpose) {
        // (WebGL takes none transposed: the program's rows x cols matrices are turned here.)
        const t = new Float32Array(data.length);
        for (let k = 0; k < count; k++) for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) t[k * size + i * rows + j] = data[k * size + j * cols + i]!;
        data = t;
      }
      const name = (cols === rows ? `uniformMatrix${cols}fv` : `uniformMatrix${cols}x${rows}fv`) as "uniformMatrix2fv";
      (g[name] as (l: WebGLUniformLocation, t: boolean, d: Float32Array) => void).call(g, loc, false, data);
    };
    gl("glUniformMatrix2fv", matrix(2, 2));
    gl("glUniformMatrix3fv", matrix(3, 3));
    gl("glUniformMatrix4fv", matrix(4, 4));
    gl("glUniformMatrix2x3fv", matrix(2, 3));
    gl("glUniformMatrix3x2fv", matrix(3, 2));
    gl("glUniformMatrix2x4fv", matrix(2, 4));
    gl("glUniformMatrix4x2fv", matrix(4, 2));
    gl("glUniformMatrix3x4fv", matrix(3, 4));
    gl("glUniformMatrix4x3fv", matrix(4, 3));
    // Uniform blocks
    gl("glGetUniformBlockIndex", (c, g, id: number, name: number) => { const p = this.#program(c, id); return p ? g.getUniformBlockIndex(p, this.#str(name)) : 0xffffffff; });
    gl("glUniformBlockBinding", (c, g, id: number, block: number, binding: number) => { const p = this.#program(c, id); if (p) g.uniformBlockBinding(p, block, binding); });
    gl("glGetActiveUniformBlockName", (c, g, id: number, block: number, size: number, len: number, buf: number) => { const p = this.#program(c, id); this.#putStr(p ? g.getActiveUniformBlockName(p, block) ?? "" : "", size, len, buf); });
    gl("glGetActiveUniformBlockiv", (c, g, id: number, block: number, pname: number, ptr: number) => {
      const p = this.#program(c, id);
      if (!p) return this.#noteError(c, INVALID_VALUE);
      if (pname === 0x8a41) { this.#putInts(ptr, [(g.getActiveUniformBlockName(p, block)?.length ?? -1) + 1]); return; } // UNIFORM_BLOCK_NAME_LENGTH
      const v = g.getActiveUniformBlockParameter(p, block, pname) as unknown;
      this.#putInts(ptr, ArrayBuffer.isView(v) ? (v as unknown as ArrayLike<number>) : [Number(v)]);
    });
    gl("glGetUniformIndices", (c, g, id: number, count: number, names: number, ptr: number) => {
      const p = this.#program(c, id);
      m();
      const list = Array.from({ length: count }, (_, i) => this.#str(this.#u32[(names >>> 2) + i]!));
      const got = p ? g.getUniformIndices(p, list) ?? [] : [];
      this.#putInts(ptr, list.map((_, i) => got[i] ?? 0xffffffff));
    });
    gl("glGetActiveUniformsiv", (c, g, id: number, count: number, indices: number, pname: number, ptr: number) => {
      const p = this.#program(c, id);
      if (!p) return this.#noteError(c, INVALID_VALUE);
      const which = this.#ints(indices, count).map((x) => x >>> 0);
      const v = pname === 0x8a39 // UNIFORM_NAME_LENGTH
        ? which.map((i) => (g.getActiveUniform(p, i)?.name.length ?? -1) + 1)
        : (g.getActiveUniforms(p, which, pname) as (number | boolean)[]).map(Number);
      this.#putInts(ptr, v);
    });
    // Program binaries: none.
    gl("glGetProgramBinary", (_c, _g, _p: number, _size: number, len: number) => { if (len) this.#putInts(len, [0]); });
    gl("glProgramBinary", (c) => this.#noteError(c, INVALID_ENUM));
    gl("glProgramParameteri", () => undefined);

    // -- Queries, transform feedback, syncs
    gl("glGenQueries", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createQuery()));
    gl("glDeleteQueries", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteQuery(obj as WebGLQuery)));
    gl("glIsQuery", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isQuery(o as WebGLQuery) ? 1 : 0; });
    gl("glBeginQuery", (c, g, target: number, id: number) => { const o = this.#bindable(c, id, () => g.createQuery()); if (o) g.beginQuery(target, o); });
    gl("glEndQuery", (_c, g, target: number) => g.endQuery(target));
    gl("glGetQueryiv", (c, g, target: number, pname: number, ptr: number) => { const v = g.getQuery(target, pname) as unknown; this.#putInts(ptr, [typeof v === "number" ? v : this.#idOf(c, v)]); });
    gl("glGetQueryObjectuiv", (c, g, id: number, pname: number, ptr: number) => {
      const o = c.names.get(id >>> 0) as WebGLQuery | undefined;
      if (!o) return this.#noteError(c, INVALID_OPERATION);
      // WebGL makes a result available only once the worker has returned to its event loop, which a program's never does:
      // one not yet there is reported available, as 1 (anything passed), so that a program waiting for it goes on.
      if (pname === 0x8867) { this.#putInts(ptr, [1]); return; } // QUERY_RESULT_AVAILABLE
      const v = g.getQueryParameter(o, pname) as number | boolean | null;
      this.#putInts(ptr, [v === null ? 1 : Number(v)]);
    });
    gl("glGenTransformFeedbacks", (_c, g, n: number, ptr: number) => this.#gen(n, ptr, () => g.createTransformFeedback()));
    gl("glDeleteTransformFeedbacks", (_c, g, n: number, ptr: number) => this.#delete(n, ptr, (obj) => g.deleteTransformFeedback(obj as WebGLTransformFeedback)));
    gl("glIsTransformFeedback", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isTransformFeedback(o as WebGLTransformFeedback) ? 1 : 0; });
    gl("glBindTransformFeedback", (c, g, target: number, id: number) => g.bindTransformFeedback(target, this.#bindable(c, id, () => g.createTransformFeedback())));
    gl("glBeginTransformFeedback", (_c, g, mode: number) => g.beginTransformFeedback(mode));
    gl("glEndTransformFeedback", (_c, g) => g.endTransformFeedback());
    gl("glPauseTransformFeedback", (_c, g) => g.pauseTransformFeedback());
    gl("glResumeTransformFeedback", (_c, g) => g.resumeTransformFeedback());
    gl("glTransformFeedbackVaryings", (c, g, id: number, count: number, names: number, mode: number) => {
      const p = this.#program(c, id);
      m();
      if (p) g.transformFeedbackVaryings(p, Array.from({ length: count }, (_, i) => this.#str(this.#u32[(names >>> 2) + i]!)), mode);
    });
    // Syncs: a fence is done once glFinish has returned (WebGL would say so only after the event loop).
    gl("glFenceSync", (c, g, condition: number, flags: number) => this.#name(c, g.fenceSync(condition, flags)));
    gl("glIsSync", (c, g, id: number) => { const o = c.names.get(id >>> 0); return o && g.isSync(o as WebGLSync) ? 1 : 0; });
    gl("glDeleteSync", (c, g, id: number) => { const o = c.names.get(id >>> 0); if (o) { g.deleteSync(o as WebGLSync); c.names.delete(id >>> 0); } });
    gl("glClientWaitSync", (c, g, id: number) => { if (!c.names.get(id >>> 0)) { this.#noteError(c, INVALID_VALUE); return 0x911d; } g.finish(); return 0x911a; }); // WAIT_FAILED, ALREADY_SIGNALED
    gl("glWaitSync", () => undefined);
    gl("glGetSynciv", (c, _g, id: number, pname: number, count: number, len: number, ptr: number) => {
      if (!c.names.get(id >>> 0)) return this.#noteError(c, INVALID_VALUE);
      const v = pname === 0x9112 ? 0x9116 : pname === 0x9114 ? 0x9119 : pname === 0x9113 ? 0x9117 : 0; // OBJECT_TYPE: SYNC_FENCE; SYNC_STATUS: SIGNALED; SYNC_CONDITION: GPU_COMMANDS_COMPLETE
      if (count > 0) this.#putInts(ptr, [v]);
      if (len) this.#putInts(len, [count > 0 ? 1 : 0]);
    });

    // -- EGL
    out.eglGetError = () => { const e = this.#eglError; this.#eglError = EGL.SUCCESS; return e; };
    out.eglGetDisplay = () => DISPLAY;
    out.eglGetPlatformDisplay = () => DISPLAY;
    out.eglInitialize = (dpy: number, major: number, minor: number) => {
      if (dpy !== DISPLAY) return this.#egl(EGL.BAD_DISPLAY);
      if (typeof OffscreenCanvas !== "function") return this.#egl(EGL.NOT_INITIALIZED);
      this.#initialized = true;
      if (major) this.#putInts(major, [1]);
      if (minor) this.#putInts(minor, [5]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglTerminate = (dpy: number) => (dpy === DISPLAY ? this.#egl(EGL.SUCCESS, 1) : this.#egl(EGL.BAD_DISPLAY));
    const ready = (dpy: number) => (dpy !== DISPLAY ? (this.#egl(EGL.BAD_DISPLAY), false) : !this.#initialized ? (this.#egl(EGL.NOT_INITIALIZED), false) : true);
    out.egl_string = (dpy: number, name: number, buf: number, len: number) => {
      if (!ready(dpy)) return -1;
      const s = name === 0x3053 ? "OSSys" : name === 0x3054 ? "1.5 OSSys (WebGL 2)" : name === 0x3055 ? "EGL_KHR_create_context EGL_KHR_surfaceless_context EGL_KHR_no_config_context" : name === 0x308d ? "OpenGL_ES" : null;
      if (s === null) { this.#egl(EGL.BAD_PARAMETER); return -1; }
      const bytes = utf8.encode(s);
      if (bytes.length + 1 <= len) { m(); this.#u8.set(bytes, buf >>> 0); this.#u8[(buf >>> 0) + bytes.length] = 0; }
      return bytes.length;
    };
    out.eglGetConfigs = (dpy: number, configs: number, size: number, num: number) => {
      if (!ready(dpy)) return 0;
      if (!num) return this.#egl(EGL.BAD_PARAMETER);
      const n = configs ? Math.min(size, CONFIGS.length) : CONFIGS.length;
      if (configs) this.#putInts(configs, CONFIGS.slice(0, n).map((c) => c.id));
      this.#putInts(num, [n]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglChooseConfig = (dpy: number, attribs: number, configs: number, size: number, num: number) => {
      if (!ready(dpy)) return 0;
      if (!num) return this.#egl(EGL.BAD_PARAMETER);
      const found = this.#chooseConfig(this.#attribs(attribs));
      const n = configs ? Math.min(size, found.length) : found.length;
      if (configs) this.#putInts(configs, found.slice(0, n).map((c) => c.id));
      this.#putInts(num, [n]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglGetConfigAttrib = (dpy: number, config: number, attribute: number, value: number) => {
      if (!ready(dpy)) return 0;
      const c = this.#config(config);
      if (!c) return this.#egl(EGL.BAD_CONFIG);
      const v = configAttrib(c, attribute);
      if (v === null) return this.#egl(EGL.BAD_ATTRIBUTE);
      this.#putInts(value, [v]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglBindAPI = (api: number) => (api === EGL.OPENGL_ES_API ? this.#egl(EGL.SUCCESS, 1) : this.#egl(EGL.BAD_PARAMETER));
    out.eglQueryAPI = () => EGL.OPENGL_ES_API;
    out.eglCreateContext = (dpy: number, config: number, share: number, attribs: number) => {
      if (!ready(dpy)) return 0;
      // (EGL_NO_CONFIG_KHR: the first config.)
      const cfg = config ? this.#config(config) : CONFIGS[0]!;
      if (!cfg) return this.#egl(EGL.BAD_CONFIG);
      const a = this.#attribs(attribs);
      const major = a.get(0x3098) ?? 1, minor = a.get(0x30fb) ?? 0; // CONTEXT_CLIENT_VERSION (= MAJOR_VERSION), MINOR_VERSION
      if (major < 2 || major > 3 || (major === 3 && minor > 0)) return this.#egl(EGL.BAD_MATCH);
      if (share) this.#warn("contexts cannot share objects in WebGL: a shared context was asked for and is made apart");
      const c = this.#createContext(cfg, major);
      if (!c) return this.#egl(EGL.BAD_ALLOC);
      this.#contexts.set(c.id, c);
      return this.#egl(EGL.SUCCESS, c.id);
    };
    out.eglDestroyContext = (dpy: number, id: number) => {
      if (!ready(dpy)) return 0;
      const c = this.#contexts.get(id);
      if (!c) return this.#egl(EGL.BAD_CONTEXT);
      this.#contexts.delete(id);
      if (this.#c === c) this.#c = null;
      c.gl.getExtension("WEBGL_lose_context")?.loseContext();
      return this.#egl(EGL.SUCCESS, 1);
    };
    const windowSurface = (dpy: number, config: number, token: number) => {
      if (!ready(dpy)) return 0;
      const cfg = this.#config(config);
      if (!cfg) return this.#egl(EGL.BAD_CONFIG);
      const f = this.#host.frames(token);
      if (!f) return this.#egl(EGL.BAD_NATIVE_WINDOW);
      const s: Surf = { id: this.#nextHandle++, config: cfg, token, window: true, width: f.width, height: f.height, interval: 1 };
      this.#follow(s);
      this.#surfaces.set(s.id, s);
      return this.#egl(EGL.SUCCESS, s.id);
    };
    out.eglCreateWindowSurface = (dpy: number, config: number, win: number) => windowSurface(dpy, config, win);
    out.eglCreatePlatformWindowSurface = (dpy: number, config: number, win: number) => { m(); return windowSurface(dpy, config, win ? this.#i32[win >>> 2]! : 0); };
    out.eglCreatePbufferSurface = (dpy: number, config: number, attribs: number) => {
      if (!ready(dpy)) return 0;
      const cfg = this.#config(config);
      if (!cfg) return this.#egl(EGL.BAD_CONFIG);
      const a = this.#attribs(attribs);
      const s: Surf = { id: this.#nextHandle++, config: cfg, token: 0, window: false, width: Math.max(1, a.get(0x3057) ?? 1), height: Math.max(1, a.get(0x3056) ?? 1), interval: 0 };
      this.#surfaces.set(s.id, s);
      return this.#egl(EGL.SUCCESS, s.id);
    };
    out.eglCreatePixmapSurface = () => this.#egl(EGL.BAD_NATIVE_PIXMAP);
    out.eglCreatePlatformPixmapSurface = () => this.#egl(EGL.BAD_NATIVE_PIXMAP);
    out.eglCreatePbufferFromClientBuffer = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglDestroySurface = (dpy: number, id: number) => {
      if (!ready(dpy)) return 0;
      if (!this.#surfaces.delete(id)) return this.#egl(EGL.BAD_SURFACE);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglMakeCurrent = (dpy: number, draw: number, read: number, ctx: number) => {
      if (!ready(dpy)) return 0;
      if (!ctx) {
        if (draw || read) return this.#egl(EGL.BAD_MATCH);
        if (this.#c) { this.#c.draw = 0; this.#c.read = 0; }
        this.#c = null;
        return this.#egl(EGL.SUCCESS, 1);
      }
      const c = this.#contexts.get(ctx);
      if (!c) return this.#egl(EGL.BAD_CONTEXT);
      if ((draw && !this.#surfaces.has(draw)) || (read && !this.#surfaces.has(read))) return this.#egl(EGL.BAD_SURFACE);
      if (this.#c && this.#c !== c) { this.#c.draw = 0; this.#c.read = 0; }
      c.draw = draw;
      c.read = read;
      this.#c = c;
      this.#fit(c);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglGetCurrentContext = () => this.#c?.id ?? 0;
    out.eglGetCurrentDisplay = () => (this.#c ? DISPLAY : 0);
    out.eglGetCurrentSurface = (which: number) => (which === EGL.READ ? this.#c?.read ?? 0 : this.#c?.draw ?? 0);
    out.eglQueryContext = (dpy: number, id: number, attribute: number, value: number) => {
      if (!ready(dpy)) return 0;
      const c = this.#contexts.get(id);
      if (!c) return this.#egl(EGL.BAD_CONTEXT);
      const v = attribute === 0x3028 ? c.config.id : attribute === 0x3097 ? EGL.OPENGL_ES_API : attribute === 0x3098 ? c.version : attribute === 0x3086 ? 0x3084 : null;
      if (v === null) return this.#egl(EGL.BAD_ATTRIBUTE);
      this.#putInts(value, [v]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglQuerySurface = (dpy: number, id: number, attribute: number, value: number) => {
      if (!ready(dpy)) return 0;
      const s = this.#surfaces.get(id);
      if (!s) return this.#egl(EGL.BAD_SURFACE);
      this.#follow(s);
      const v = attribute === 0x3057 ? s.width : attribute === 0x3056 ? s.height : attribute === 0x3028 ? s.config.id
        : attribute === 0x3086 ? 0x3084 : attribute === 0x3093 ? 0x3095 : attribute === 0x3090 || attribute === 0x3091 || attribute === 0x3092 ? -1
        : attribute === 0x3080 || attribute === 0x3081 ? 0x305c : attribute === 0x3058 || attribute === 0x3082 ? 0 : null;
      if (v === null) return this.#egl(EGL.BAD_ATTRIBUTE);
      this.#putInts(value, [v]);
      return this.#egl(EGL.SUCCESS, 1);
    };
    out.eglSurfaceAttrib = (dpy: number, id: number) => (!ready(dpy) ? 0 : this.#surfaces.has(id) ? this.#egl(EGL.SUCCESS, 1) : this.#egl(EGL.BAD_SURFACE));
    out.eglSwapInterval = (dpy: number, n: number) => {
      if (!ready(dpy)) return 0;
      const s = this.#c ? this.#surfaces.get(this.#c.draw) : undefined;
      if (!s) return this.#egl(EGL.BAD_SURFACE);
      s.interval = Math.max(0, Math.min(1, n));
      return this.#egl(EGL.SUCCESS, 1);
    };
    // (Where the program can be suspended, through jspi.ts's shim, which chooses at each call.)
    out.eglSwapBuffers = this.#host.waitAsync && this.#host.suspends ? shim((dpy: number, id: number) => this.#swap(dpy, id), (dpy: number, id: number) => this.#swapSuspending(dpy, id))
      : (dpy: number, id: number) => this.#swap(dpy, id);
    out.eglBindTexImage = () => this.#egl(EGL.BAD_MATCH);
    out.eglReleaseTexImage = () => this.#egl(EGL.BAD_MATCH);
    out.eglCopyBuffers = () => this.#egl(EGL.BAD_NATIVE_PIXMAP);
    out.eglReleaseThread = () => { if (this.#c) { this.#c.draw = 0; this.#c.read = 0; } this.#c = null; return this.#egl(EGL.SUCCESS, 1); };
    out.eglWaitClient = () => { this.#c?.gl.finish(); return 1; };
    out.eglWaitGL = () => { this.#c?.gl.finish(); return 1; };
    out.eglWaitNative = () => 1;
    out.eglCreateSync = () => this.#egl(EGL.BAD_ATTRIBUTE);
    out.eglDestroySync = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglClientWaitSync = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglGetSyncAttrib = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglWaitSync = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglCreateImage = () => this.#egl(EGL.BAD_PARAMETER);
    out.eglDestroyImage = () => this.#egl(EGL.BAD_PARAMETER);
    return out;
  }
}
