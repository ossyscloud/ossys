// The debugger's half of a stop-point session that reads the program's DWARF (ADR 0150): lines to stop points, the
// call stack as functions and lines, variables by name. What reaches the program is a program in OSSys, a ptrace
// tracer (fixtures/stops-debugger.c), told what to do through its terminal: the test says how a line is put to it
// (ports.test.ts, in Node, where it is built by ossys-cc; tests/e2e/llvm.spec.ts, in the browsers, by clang in OSSys).
import { ENCODING, funcAt, lineAt, ROW, TAG, type Func, type Type } from "../src/dwarf.ts";
import { COMMAND, type Plan } from "../src/stops.ts";

export class Session {
  readonly plan: Plan;
  /** The frames at the last stop, innermost first: place in the code section, frame base. */
  #frames: [number, number][] = [];
  /** Whether the engine showed only part of the stack at the last stop. */
  cut = false;
  /** The program's end, once it has come: its status, and the milliseconds since it was last told to run. */
  end: [number, number] | null = null;
  readonly #ask: (line: string) => Promise<string>;
  /** `ask`: puts a line to the debugger and gives what it answered, up to its next prompt or its end. */
  constructor(plan: Plan, ask: (line: string) => Promise<string>) { this.plan = plan; this.#ask = ask; }
  /** What the debugger said of a stop: the stop point, or null if the program ended. */
  took(answer: string): number | null {
    const [what, ...rest] = answer.trim().split(",");
    const n = rest.map(Number);
    if (what === "ended") { this.end = [n[0]!, n[1]!]; return null; }
    if (what !== "stop") throw new Error(`the debugger said ${JSON.stringify(answer)}`);
    this.cut = n[1] === 1;
    this.#frames = [];
    for (let i = 2; i + 1 < n.length; i += 2) this.#frames.push([n[i]!, n[i + 1]!]);
    return n[0]!;
  }
  /** `length` bytes of the program's memory at `addr`. */
  async peek(addr: number, length: number): Promise<DataView> {
    const hex = (await this.#ask(`p ${addr >>> 0} ${length}`)).trim();
    return new DataView(Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)).buffer);
  }
  /** Runs the program on (a COMMAND) to its next stop: the stop point, or null if it ended. */
  async resume(command: number): Promise<number | null> { return this.took(await this.#ask("gsnf"[command - 1]!)); }
  /** The program's process number. */
  async pid(): Promise<number> { return Number(/^pid (\d+)/.exec(await this.#ask("i"))?.[1]); }
  /** Sets or clears the breakpoint of a line of stops.c: the stop point. */
  async mark(line: number, on: boolean): Promise<number> {
    const ids = this.at("stops.c", line);
    if (ids.length !== 1) throw new Error(`line ${line} has ${ids.length} stop points`);
    const said = await this.#ask(`m ${ids[0]} ${on ? 1 : 0}`);
    if (said.trim() !== `marked ${on ? 1 : 0}`) throw new Error(`the debugger said ${JSON.stringify(said)}`);
    return ids[0]!;
  }
  /** Runs to a line, by a breakpoint set for that (and then cleared, unless `keep`). */
  async to(line: number, keep = false): Promise<void> {
    const id = await this.mark(line, true), at = await this.resume(COMMAND.go);
    if (at !== id) throw new Error(`it stopped at ${at}, not at line ${line} (${id})`);
    if (!keep) await this.mark(line, false);
  }

  /** The stop points of a line. */
  at(file: string, line: number): number[] {
    const { lines, stops } = this.plan;
    return lines.addr.flatMap((a, i) => (lines.line[i] === line && lines.flags[i]! & ROW.statement && lines.files[lines.file[i]!]!.endsWith(file) ? [stops.indexOf(a)] : [])).filter((id) => id >= 0);
  }
  /** The call stack, innermost first: each frame's function, line, frame base and place ("?" for a function with no DWARF). */
  frames(): { name: string; line: number; base: number; pc: number; fn?: Func }[] {
    return this.#frames.map(([pc, base]) => {
      const fn = funcAt(this.plan.info, pc);
      return fn ? { name: fn.name, line: lineAt(this.plan.lines, fn, pc)?.line ?? 0, base, pc, fn } : { name: "?", line: 0, base, pc };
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
