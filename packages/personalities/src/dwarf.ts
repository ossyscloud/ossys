// A reader of DWARF, for stop points (stops.ts, ADR 0150): only what a debugger of C compiled by clang for
// wasm32 at -O0 needs. DWARF 4, 32-bit, as clang writes for WebAssembly (its default there): the line table's rows, and
// from .debug_info the functions (their range, the WebAssembly local that holds their frame base, their parameters and
// variables), the global variables, and the types those have. Written from the DWARF standard and LLVM's notes on
// WebAssembly's debugging information; a unit of another version is passed over and counted.
//
// What a full reader would add: DWARF 5 (its unit and line headers, the strx and addrx forms and their tables),
// location lists (.debug_loc: a variable that lives in different places, as optimised code has them) and the rest
// of the expression language, DW_AT_ranges (a function or block in several pieces), inlined subroutines and abstract
// origins, block scopes (a variable here belongs to its whole function), bit fields, enumerators, C++ (namespaces,
// classes, references, templates), split DWARF and type units, and .debug_frame (which clang does not write for
// WebAssembly).

export const TAG = { array: 0x01, enumeration: 0x04, parameter: 0x05, block: 0x0b, member: 0x0d, pointer: 0x0f, unit: 0x11, structure: 0x13, typedef: 0x16, union: 0x17, inlined: 0x1d, subrange: 0x21, base: 0x24, constant: 0x26, subprogram: 0x2e, variable: 0x34, volatile: 0x35 } as const;
/** DW_ATE: what a base type's bytes are. */
export const ENCODING = { boolean: 2, float: 4, signed: 5, signedChar: 6, unsigned: 7, unsignedChar: 8 } as const;

export interface Type { tag: number; name?: string; size?: number; encoding?: number; /** What it points to, names, qualifies or is an array of: a type's place. */ to?: number; /** An array's elements. */ count?: number; members?: { name: string; at: number; type: number }[] }
/** A variable or parameter: at `fb` from its function's frame base, or at the address `addr`; neither when it is somewhere this does not read. */
export interface Variable { name: string; type: number; fb?: number; addr?: number; parameter: boolean }
/** A function: its code from `low` to `high` (offsets in the code section, as DWARF for WebAssembly counts), and the local holding its frame base (-1: none this reads). */
export interface Func { name: string; low: number; high: number; base: number; vars: Variable[] }
export interface Info { funcs: Func[]; /** Types by their place in .debug_info. */ types: Map<number, Type>; globals: Variable[]; /** Units of a version not read. */ skipped: number }
/** The line table, a row an index: `flags` 1 begins a statement, 2 ends a sequence, 4 ends a function's prologue. */
export interface Lines { addr: number[]; line: number[]; file: number[]; flags: number[]; files: string[] }
export const ROW = { statement: 1, end: 2, prologueEnd: 4 } as const;

const text = new TextDecoder();

class Reader {
  b: Uint8Array;
  at: number;
  constructor(b: Uint8Array, at = 0) { this.b = b; this.at = at; }
  u8(): number { return this.b[this.at++]!; }
  u16(): number { const v = this.b[this.at]! | (this.b[this.at + 1]! << 8); this.at += 2; return v; }
  u32(): number { const b = this.b, p = this.at; this.at += 4; return (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) >>> 0; }
  uleb(): number {
    let value = 0, shift = 0, byte: number;
    do { byte = this.b[this.at++]!; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80);
    return value;
  }
  sleb(): number {
    let value = 0, shift = 0, byte: number;
    do { byte = this.b[this.at++]!; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80);
    return byte & 0x40 ? value - 2 ** shift : value;
  }
  string(): string { const from = this.at; while (this.b[this.at]) this.at++; return text.decode(this.b.subarray(from, this.at++)); }
}

interface Abbrev { tag: number; children: boolean; /** Attribute, form, and the value of an implicit constant: three numbers each. */ attrs: number[] }

function abbrevs(section: Uint8Array, at: number): Map<number, Abbrev> {
  const table = new Map<number, Abbrev>(), r = new Reader(section, at);
  for (let code = r.uleb(); code !== 0; code = r.uleb()) {
    const a: Abbrev = { tag: r.uleb(), children: r.u8() !== 0, attrs: [] };
    for (;;) {
      const attr = r.uleb(), form = r.uleb();
      const implicit = form === 0x21 ? r.sleb() : 0;
      if (attr === 0 && form === 0) break;
      a.attrs.push(attr, form, implicit);
    }
    table.set(code, a);
  }
  return table;
}

/** One attribute's value: a number (a reference is made a place in the section), a string, or an expression's or block's bytes. */
function value(r: Reader, form: number, unit: number, implicit: number, strings: Uint8Array): number | string | Uint8Array {
  const block = (n: number) => { const from = r.at; r.at += n; return r.b.subarray(from, r.at); };
  switch (form) {
    case 0x01: case 0x06: case 0x17: case 0x10: return r.u32();        // addr, data4, sec_offset, ref_addr
    case 0x0b: case 0x0c: return r.u8();                               // data1, flag
    case 0x05: return r.u16();                                         // data2
    case 0x07: { const low = r.u32(); return low + r.u32() * 2 ** 32; } // data8
    case 0x0d: return r.sleb();                                        // sdata
    case 0x0f: return r.uleb();                                        // udata
    case 0x08: return r.string();                                      // string
    case 0x0e: return new Reader(strings, r.u32()).string();           // strp
    case 0x19: return 1;                                               // flag_present
    case 0x21: return implicit;                                        // implicit_const
    case 0x11: return unit + r.u8();                                   // ref1
    case 0x12: return unit + r.u16();                                  // ref2
    case 0x13: return unit + r.u32();                                  // ref4
    case 0x15: return unit + r.uleb();                                 // ref_udata
    case 0x0a: return block(r.u8());                                   // block1
    case 0x03: return block(r.u16());                                  // block2
    case 0x04: return block(r.u32());                                  // block4
    case 0x09: case 0x18: return block(r.uleb());                      // block, exprloc
    case 0x1e: return block(16);                                       // data16
    case 0x14: case 0x20: return block(8);                             // ref8, ref_sig8
    case 0x16: return value(r, r.uleb(), unit, implicit, strings);     // indirect
    default: throw new Error(`DWARF form 0x${form.toString(16)} is not read`);
  }
}

/** A whole expression that is one operation with one operand: DW_OP_fbreg (0x91), DW_OP_addr (0x03), or DW_OP_WASM_location (0xed) of a local, then DW_OP_stack_value. */
function operand(e: number | string | Uint8Array | undefined, op: number): number | undefined {
  if (!(e instanceof Uint8Array) || e[0] !== op) return undefined;
  const r = new Reader(e, 1);
  if (op === 0x03) return e.length === 5 ? r.u32() : undefined;
  if (op === 0x91) { const v = r.sleb(); return r.at === e.length ? v : undefined; }
  if (r.u8() !== 0) return undefined;                                  // (0: a local; 1 and 3 a global; 2 the operand stack)
  const local = r.uleb();
  return r.at === e.length || (e[r.at] === 0x9f && r.at + 1 === e.length) ? local : undefined;
}

/** The functions, variables and types of .debug_info. `section` gives a section of the program by name. */
export function readInfo(section: (name: string) => Uint8Array | undefined): Info {
  const out: Info = { funcs: [], types: new Map(), globals: [], skipped: 0 };
  const info = section(".debug_info"), abbrev = section(".debug_abbrev"), strings = section(".debug_str") ?? new Uint8Array();
  if (!info || !abbrev) return out;
  const tables = new Map<number, Map<number, Abbrev>>();
  const r = new Reader(info);
  while (r.at + 11 <= info.length) {
    const unit = r.at, end = unit + 4 + r.u32(), version = r.u16(), table = r.u32(), address = r.u8();
    if (version < 2 || version > 4 || address !== 4) { out.skipped++; r.at = end; continue; }
    if (!tables.has(table)) tables.set(table, abbrevs(abbrev, table));
    const abbr = tables.get(table)!;
    // The entries that have children and are still open, innermost last: a function (its blocks stand for it), a
    // type that has members or a subrange, the unit itself, or nothing this keeps.
    const open: (Func | Type | "unit" | null)[] = [];
    while (r.at < end) {
      const at = r.at, code = r.uleb();
      if (code === 0) { open.pop(); continue; }
      const a = abbr.get(code);
      if (!a) throw new Error(`DWARF abbreviation ${code} is not in its table`);
      const v = new Map<number, number | string | Uint8Array>();
      let offsetHigh = false;
      for (let i = 0; i < a.attrs.length; i += 3) {
        v.set(a.attrs[i]!, value(r, a.attrs[i + 1]!, unit, a.attrs[i + 2]!, strings));
        if (a.attrs[i] === 0x12 && a.attrs[i + 1] !== 0x01) offsetHigh = true;
      }
      const num = (attr: number) => (typeof v.get(attr) === "number" ? v.get(attr) as number : undefined);
      const name = typeof v.get(0x03) === "string" ? v.get(0x03) as string : "";
      const parent = open.at(-1) ?? null;
      let mine: Func | Type | "unit" | null = null;
      switch (a.tag) {
        case TAG.unit: mine = "unit"; break;
        case TAG.subprogram: {
          const low = num(0x11), high = num(0x12);
          const f: Func = { name, low: low ?? 0, high: (offsetHigh ? (low ?? 0) : 0) + (high ?? 0), base: operand(v.get(0x40), 0xed) ?? -1, vars: [] };
          // (A function the linker dropped keeps its entry, with no code: address 0 or all ones.)
          if (low !== undefined && high !== undefined && low !== 0 && low !== 0xffffffff && f.high > f.low) out.funcs.push(f);
          mine = f;
          break;
        }
        case TAG.block: case TAG.inlined: mine = parent && parent !== "unit" && "vars" in parent ? parent : null; break;
        case TAG.parameter: case TAG.variable: {
          const fb = operand(v.get(0x02), 0x91), addr = operand(v.get(0x02), 0x03);
          const one: Variable = { name, type: num(0x49) ?? -1, parameter: a.tag === TAG.parameter, ...(fb !== undefined ? { fb } : {}), ...(addr !== undefined ? { addr } : {}) };
          if (parent === "unit") { if (addr !== undefined && name) out.globals.push(one); }
          else if (parent && "vars" in parent && name) parent.vars.push(one);
          break;
        }
        case TAG.member: if (parent && parent !== "unit" && "tag" in parent) (parent.members ??= []).push({ name, at: num(0x38) ?? 0, type: num(0x49) ?? -1 }); break;
        case TAG.subrange: if (parent && parent !== "unit" && "tag" in parent && parent.count === undefined) parent.count = num(0x37) ?? (num(0x2f) !== undefined ? num(0x2f)! + 1 : 0); break;
        case TAG.base: case TAG.pointer: case TAG.structure: case TAG.union: case TAG.typedef: case TAG.constant: case TAG.volatile: case TAG.array: case TAG.enumeration: {
          const t: Type = { tag: a.tag, ...(name ? { name } : {}), ...(num(0x0b) !== undefined ? { size: num(0x0b)! } : {}), ...(num(0x3e) !== undefined ? { encoding: num(0x3e)! } : {}), ...(num(0x49) !== undefined ? { to: num(0x49)! } : {}) };
          out.types.set(at, t);
          mine = t;
          break;
        }
      }
      if (a.children) open.push(mine);
    }
    r.at = end;
  }
  out.funcs.sort((x, y) => x.low - y.low);
  return out;
}

/** The rows of .debug_line, every unit's, in the order written (each sequence ascending). */
export function readLines(section: (name: string) => Uint8Array | undefined): Lines {
  const out: Lines = { addr: [], line: [], file: [], flags: [], files: [] };
  const lines = section(".debug_line");
  if (!lines) return out;
  const known = new Map<string, number>();
  const r = new Reader(lines);
  while (r.at + 10 <= lines.length) {
    const end = r.at + 4 + r.u32(), version = r.u16();
    if (version < 2 || version > 4) { r.at = end; continue; }
    const program = r.at + 4 + r.u32();
    const unit = r.u8();
    if (version >= 4) r.u8();                                          // (operations in an instruction: 1)
    const statement = r.u8() !== 0, lineBase = (r.u8() << 24) >> 24, lineRange = r.u8(), opcodeBase = r.u8();
    const lengths: number[] = [];
    for (let i = 1; i < opcodeBase; i++) lengths.push(r.u8());
    const dirs = [""];
    for (let d = r.string(); d; d = r.string()) dirs.push(d);
    // This unit's files, by their number in it, as numbers in `out.files`.
    const files = [0];
    const file = (name: string, dir: number) => {
      const full = dir && !name.startsWith("/") ? `${dirs[dir] ?? ""}/${name}` : name;
      if (!known.has(full)) { known.set(full, out.files.length); out.files.push(full); }
      files.push(known.get(full)!);
    };
    for (let f = r.string(); f; f = r.string()) { file(f, r.uleb()); r.uleb(); r.uleb(); }
    r.at = program;
    let addr = 0, line = 1, at = 1, stmt = statement, prologue = false;
    const row = (last: boolean) => {
      out.addr.push(addr); out.line.push(line); out.file.push(files[at] ?? 0);
      out.flags.push((stmt ? ROW.statement : 0) | (last ? ROW.end : 0) | (prologue ? ROW.prologueEnd : 0));
      prologue = false;
    };
    while (r.at < end) {
      const op = r.u8();
      if (op >= opcodeBase) {
        const adjusted = op - opcodeBase;
        addr += Math.floor(adjusted / lineRange) * unit; line += lineBase + (adjusted % lineRange);
        row(false);
      } else if (op === 0) {
        const length = r.uleb(), next = r.at + length, sub = r.u8();
        if (sub === 1) { row(true); addr = 0; line = 1; at = 1; stmt = statement; }
        else if (sub === 2) addr = r.u32();
        else if (sub === 3) { file(r.string(), r.uleb()); }
        r.at = next;
      } else if (op === 1) row(false);
      else if (op === 2) addr += r.uleb() * unit;
      else if (op === 3) line += r.sleb();
      else if (op === 4) at = r.uleb();
      else if (op === 6) stmt = !stmt;
      else if (op === 8) addr += Math.floor((255 - opcodeBase) / lineRange) * unit;
      else if (op === 9) addr += r.u16();
      else if (op === 10) prologue = true;
      else for (let n = lengths[op - 1] ?? 0; n > 0; n--) r.uleb();    // set_column, basic_block, epilogue_begin, set_isa, any other
    }
    r.at = end;
  }
  return out;
}

/** The function whose code holds `addr`, if any. */
export function funcAt(info: Info, addr: number): Func | undefined {
  let lo = 0, hi = info.funcs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, f = info.funcs[mid]!;
    if (addr < f.low) hi = mid - 1; else if (addr >= f.high) lo = mid + 1; else return f;
  }
  return undefined;
}

/** The file and line of the code at `addr`: the row at or last before it, within `f`. */
export function lineAt(lines: Lines, f: Func, addr: number): { file: string; line: number } | undefined {
  let best = -1;
  for (let i = 0; i < lines.addr.length; i++) {
    const a = lines.addr[i]!;
    if (a >= f.low && a <= addr && !(lines.flags[i]! & ROW.end) && (best < 0 || a >= lines.addr[best]!)) best = i;
  }
  return best < 0 ? undefined : { file: lines.files[lines.file[best]!]!, line: lines.line[best]! };
}
