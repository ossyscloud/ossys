// The debugger's half of a stop-point session that reads the program's DWARF (ADR 0150): lines to stop points, the
// call stack as functions and lines, variables by name. What reaches the program is left to the test: the region
// itself (ports.test.ts, in Node), or a program in OSSys that holds the region, told what to do through its terminal
// (tests/e2e/llvm.spec.ts, in the browsers).
import { ENCODING, funcAt, lineAt, ROW, TAG, type Func, type Type } from "../src/dwarf.ts";
import type { Plan } from "../src/stops.ts";

export abstract class Session {
  readonly plan: Plan;
  constructor(plan: Plan) { this.plan = plan; }
  /** The frames at the stop, innermost first: function, place in the code section, frame base. */
  protected abstract raw(): [number, number, number][];
  /** `length` bytes of the program's memory at `addr`. */
  abstract peek(addr: number, length: number): Promise<DataView>;
  /** Runs the program on (a COMMAND) to its next stop: the stop point, or null if it ended. */
  abstract resume(command: number): Promise<number | null>;

  /** The stop points of a line. */
  at(file: string, line: number): number[] {
    const { lines, stops } = this.plan;
    return lines.addr.flatMap((a, i) => (lines.line[i] === line && lines.flags[i]! & ROW.statement && lines.files[lines.file[i]!]!.endsWith(file) ? [stops.indexOf(a)] : [])).filter((id) => id >= 0);
  }
  /** The call stack, innermost first: each frame's function, line and frame base ("?" for a function with no DWARF). */
  frames(): { name: string; line: number; base: number; fn?: Func }[] {
    return this.raw().map(([, pc, base]) => {
      const fn = funcAt(this.plan.info, pc);
      return fn ? { name: fn.name, line: lineAt(this.plan.lines, fn, pc)?.line ?? 0, base, fn } : { name: "?", line: 0, base };
    });
  }
  #type(type: number): Type {
    let t = this.plan.info.types.get(type);
    while (t && (t.tag === TAG.typedef || t.tag === TAG.constant || t.tag === TAG.volatile)) t = this.plan.info.types.get(t.to ?? -1);
    if (!t) throw new Error(`type ${type} is not known`);
    return t;
  }
  #size(type: number): number {
    const t = this.#type(type);
    return t.tag === TAG.array ? (t.count ?? 0) * this.#size(t.to!) : t.size ?? 4;
  }
  /** The value of type `type` at `addr`: a number, a string for a pointer to characters, an object for a structure, a list for an array. */
  async value(type: number, addr: number): Promise<unknown> {
    const t = this.#type(type);
    if (t.tag === TAG.structure) { const out: Record<string, unknown> = {}; for (const m of t.members ?? []) out[m.name] = await this.value(m.type, addr + m.at); return out; }
    if (t.tag === TAG.array) { const out = []; for (let i = 0; i < (t.count ?? 0); i++) out.push(await this.value(t.to!, addr + i * this.#size(t.to!))); return out; }
    const v = await this.peek(addr, t.tag === TAG.pointer ? 4 : t.size ?? 4);
    if (t.tag === TAG.pointer) {
      const to = v.getUint32(0, true), target = t.to === undefined ? undefined : this.#type(t.to);
      if (target?.tag !== TAG.base || target.size !== 1) return to;
      const text = new Uint8Array((await this.peek(to, 256)).buffer);
      return new TextDecoder().decode(text.subarray(0, text.indexOf(0)));
    }
    if (t.encoding === ENCODING.float) return t.size === 8 ? v.getFloat64(0, true) : v.getFloat32(0, true);
    return t.size === 1 ? v.getInt8(0) : t.size === 2 ? v.getInt16(0, true) : v.getInt32(0, true);
  }
  /** A variable of frame `frame` (counting those of functions with DWARF) by name (through a pointer with `deref`), or a global. */
  async read(name: string, frame = 0, deref = false): Promise<unknown> {
    const f = this.frames().filter((f) => f.fn)[frame]!;
    const local = f.fn?.vars.find((v) => v.name === name), found = local ?? this.plan.info.globals.find((v) => v.name === name);
    if (!found) throw new Error(`no variable ${name}`);
    const addr = found.fb !== undefined ? f.base + found.fb : found.addr!;
    if (!deref) return this.value(found.type, addr);
    return this.value(this.#type(found.type).to!, (await this.peek(addr, 4)).getUint32(0, true));
  }
  /**
   * One line on: `command` again until the place is another line or another call; "ended" if the program ends first.
   * (Another call is another frame base, not another number of frames: Firefox shows 128 at most, and a return 150
   * calls deep leaves as many showing.)
   */
  async line(command: number): Promise<string> {
    const from = this.frames(), same = (now: typeof from) => now[0]!.base === from[0]!.base && now[0]!.line === from[0]!.line && now[0]!.name === from[0]!.name;
    do { if ((await this.resume(command)) === null) return "ended"; } while (same(this.frames()));
    return this.where();
  }
  where(): string { return this.frames().filter((f) => f.fn).map((f) => `${f.name}:${f.line}`).join(" < "); }
}
