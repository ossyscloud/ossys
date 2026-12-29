// Runtime descriptions of interfaces, as emitted by tools/gen.ts. The codec walks these to
// encode and decode calls, so there is no per-method generated code.

export type PrimDesc =
  | "bool" | "u8" | "u16" | "u32" | "u64" | "s8" | "s16" | "s32" | "s64" | "f32" | "f64" | "char" | "string";

export type TypeDesc =
  | PrimDesc
  | { k: "list"; t: TypeDesc }
  | { k: "option"; t: TypeDesc }
  | { k: "result"; ok: TypeDesc | null; err: TypeDesc | null }
  | { k: "tuple"; ts: readonly TypeDesc[] }
  /** (`name`: the type's WIT name, for describing an interface to people; the codec does not use it.) */
  | { k: "record"; fields: readonly (readonly [string, TypeDesc])[]; name?: string }
  | { k: "enum"; cases: readonly string[]; name?: string }
  | { k: "flags"; n: number; name?: string }
  /** A handle that moves to the receiver. `res` is "<interface id>#<resource>". */
  | { k: "own"; res: string }
  /** A handle lent for the duration of the call. */
  | { k: "borrow"; res: string };

export interface FuncDesc {
  /** WIT name, as passed to `bind`. */
  name: string;
  /** camelCase name used by the TS bindings. */
  js: string;
  params: readonly TypeDesc[];
  result: TypeDesc | null;
  /** The parameters' WIT names, for describing the interface to people. */
  names?: readonly string[];
}

export interface ResourceDesc {
  /** "<interface id>#<resource>". */
  key: string;
  methods: readonly FuncDesc[];
}

export interface InterfaceDesc {
  /** e.g. "ossys:fs/filesystem@0.2.1". */
  id: string;
  funcs: readonly FuncDesc[];
  /** Resources this interface defines, by WIT name. */
  resources: Readonly<Record<string, ResourceDesc>>;
}

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const err = <E>(error: E): { ok: false; error: E } => ({ ok: false, error });

export type MaybePromise<T> = T | Promise<T>;

/** Who is making a call. Passed as the last argument to every implementation method. */
export interface Caller {
  readonly id: number;
  readonly kind: "kernel" | "module" | "process";
  /** A module's title, or a process's program name. */
  readonly name: string;
  /**
   * For a call that may wait a long time (a read from the terminal, a wait for a child):
   * registers what to do if a signal arrives for the caller meanwhile, which is to stop
   * waiting and answer `intr`. Returns a function that removes the registration; call it
   * when the wait ends by itself.
   */
  onInterrupt(stop: () => void): () => void;
  /**
   * A process held to a confined personality's reach: the personality's name, and the paths it may
   * reach, each with whether it may change them. Absent for everyone else. Only the kernel's worker sees the paths
   * (FileSwitch, which checks them, is always there): a module in a worker of its own is told the name alone, `files` empty.
   */
  readonly confined?: { readonly name: string; readonly files: readonly (readonly [string, boolean])[] };
  /**
   * A process of a personality's program, confined or not (ADR 0138): the name of the personality whose manifest the
   * kernel found for the mark its program carries, and every process it starts. For showing whose it is (a window's label,
   * a kept icon), never for what it may reach or do: nothing that grants or refuses may key on it.
   */
  readonly personality?: string;
  /**
   * A process whose program a grant covers: the program's real path, as the kernel found it from the file it
   * loaded when the process started, never from its arguments (ADR 0115). Absent for every other caller.
   */
  readonly program?: string;
}

/** What every client-side handle has, whatever its interface. */
export interface Handle {
  /** The handle number in the holder's table. */
  readonly handle: number;
  /** Closes the handle (blocking form; process workers only). */
  drop(): void;
  dropAsync(): Promise<void>;
}

export interface ParsedId {
  /** "ossys:fs/filesystem" */
  base: string;
  version: [number, number, number] | null;
  /** How many version parts were written: "@0.1" is 2. */
  parts: number;
}

/** Splits "ossys:fs/filesystem@0.3" into its name and (possibly partial) version. */
export function parseId(id: string): ParsedId | null {
  const m = /^([a-z][a-z0-9-]*:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)(?:@(\d+)(?:\.(\d+))?(?:\.(\d+))?)?$/.exec(id);
  if (!m) return null;
  if (m[2] === undefined) return { base: m[1]!, version: null, parts: 0 };
  const parts = m[4] !== undefined ? 3 : m[3] !== undefined ? 2 : 1;
  return { base: m[1]!, version: [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)], parts };
}

/**
 * Whether an implementation at `have` satisfies a request for `want`: the major must match and
 * the rest must be at least what was asked for, under 1.0 as from it (a newer 0.x minor has
 * only additions and satisfies an older request; a breaking change takes a new name or a new
 * major). A request with no version accepts anything.
 */
export function satisfies(have: string, want: string): boolean {
  const h = parseId(have);
  const w = parseId(want);
  if (!h || !w || h.base !== w.base || !h.version) return false;
  if (!w.version) return true;
  const [hM, hm, hp] = h.version;
  const [wM, wm, wp] = w.version;
  if (hM !== wM) return false;
  return hm > wm || (hm === wm && hp >= wp);
}

/** Orders full interface ids by version, newest first. */
export function compareVersions(a: string, b: string): number {
  const va = parseId(a)?.version ?? [0, 0, 0];
  const vb = parseId(b)?.version ?? [0, 0, 0];
  return vb[0] - va[0] || vb[1] - va[1] || vb[2] - va[2];
}
