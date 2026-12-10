// Generates the C bindings from wit/*.wit, for programs written in C.
//   node tools/gen-c.ts          writes packages/c/include/ossys/abi.h
//   node tools/gen-c.ts --check  fails if that file is out of date
// One header: for every interface and resource, a function to a method, with the records,
// enums and lists it uses as C types. All of it is `static inline`, so a program carries only
// what it calls. The functions encode and decode through the small runtime in packages/c
// (ossys.h, ossys.c), which also says how what a call returns is kept and let go.
//
//   int ossys_<package>_<interface>_<method>(ossys_handle self, <parameters>, <T> *out, <E> *error);
//   (types are ossys_<package>_<name>_t; a list of T is ossys_<T>_list_t, with items and len)
//   int ossys_<package>_<resource>_<method>(ossys_handle self, ...);
//
// A function returns 0 when the call was made and succeeded; 1 when the method itself reported
// an error (a WIT result's error, put in *error); -1 when the call could not be made or the
// reply was not understood (ossys_error() says why). `out` and `error` are there only when the
// method has them, and either may be NULL.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWit, type Func, type Interface, type Type, type TypeDef } from "./wit.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const snake = (s: string) => s.replaceAll("-", "_");
const PRIMS: Record<string, string> = {
  bool: "bool", u8: "uint8_t", u16: "uint16_t", u32: "uint32_t", u64: "uint64_t", s8: "int8_t", s16: "int16_t", s32: "int32_t", s64: "int64_t",
  f32: "float", f64: "double", char: "uint32_t", string: "const char *",
};
// C's own words, which a field or parameter cannot be called.
const RESERVED = new Set(["default", "register", "signal", "long", "short", "int", "char", "float", "double", "void", "const", "static", "struct", "union", "enum", "switch", "case", "break", "continue", "return", "for", "while", "do", "if", "else", "goto", "sizeof", "typedef", "extern", "auto", "volatile", "unsigned", "signed", "inline", "restrict", "bool", "true", "false", "self", "out", "error"]);
const ident = (s: string) => (RESERVED.has(snake(s)) ? `${snake(s)}_` : snake(s));

/** A type in C: its name, a short name to build others' names from, and how to write and read a value of it. */
interface C { name: string; short: string; put(expr: string): string; get(lvalue: string): string }

export function generateC(sources: { file: string; text: string }[]): string {
  const interfaces = sources.flatMap((s) => parseWit(s.text, s.file));
  const byId = new Map(interfaces.map((i) => [i.id, i]));
  function resolve(iface: Interface, name: string): { iface: Interface; def: TypeDef } {
    const def = iface.types.find((t) => t.name === name);
    if (def) return { iface, def };
    for (const use of iface.uses) {
      const hit = use.names.find((n) => n.as === name);
      const from = hit && byId.get(use.from);
      if (hit && from) return resolve(from, hit.name);
    }
    throw new Error(`${iface.id}: unknown type '${name}'`);
  }

  const types: string[] = []; // definitions, each after what it is made of
  const made = new Map<string, C>();
  /** A composite type, defined once: `define` gives its typedef and the bodies of its put and get. */
  function composite(short: string, define: (name: string) => { typedef: string; put: string; get: string }): C {
    const hit = made.get(short);
    if (hit) return hit;
    const name = `ossys_${short}_t`;
    const c: C = { name, short, put: (e) => `ossys_put_${short}(&${e});`, get: (l) => `ossys_get_${short}(&${l});` };
    made.set(short, c);
    const d = define(name);
    types.push(d.typedef, `static inline void ossys_put_${short}(const ${name} *v) { ${d.put} }`, `static inline void ossys_get_${short}(${name} *v) { ${d.get} }`, "");
    return c;
  }
  const handle: C = { name: "ossys_handle", short: "handle", put: (e) => `ossys_w_u32(${e});`, get: (l) => `${l} = ossys_r_u32();` };

  function c(iface: Interface, t: Type): C {
    switch (t.k) {
      case "prim": return { name: PRIMS[t.name]!, short: t.name, put: (e) => `ossys_w_${t.name}(${e});`, get: (l) => `${l} = ossys_r_${t.name}();` };
      case "list": {
        if (t.t.k === "prim" && t.t.name === "u8") return { name: "ossys_bytes", short: "bytes", put: (e) => `ossys_w_bytes(${e}.data, ${e}.len);`, get: (l) => `${l} = ossys_r_bytes();` };
        const of = c(iface, t.t);
        return composite(`${of.short}_list`, (name) => ({
          typedef: `typedef struct { ${of.name}${of.name.endsWith("*") ? "" : " "}*items; uint32_t len; } ${name};`,
          put: `ossys_w_u32(v->len); for (uint32_t i = 0; i < v->len; i++) { ${of.put("v->items[i]")} }`,
          // (A count the rest of the reply cannot hold is a broken reply: nothing is read for it.)
          get: `v->len = ossys_r_count(); v->items = ossys_alloc(v->len * sizeof *v->items); for (uint32_t i = 0; i < v->len; i++) { ${of.get("v->items[i]")} }`,
        }));
      }
      case "option": {
        const of = c(iface, t.t);
        return composite(`${of.short}_option`, (name) => ({
          typedef: `typedef struct { bool some; ${of.name}${of.name.endsWith("*") ? "" : " "}value; } ${name};`,
          put: `ossys_w_u8(v->some); if (v->some) { ${of.put("v->value")} }`,
          get: `memset(v, 0, sizeof *v); v->some = ossys_r_u8() != 0; if (v->some) { ${of.get("v->value")} }`,
        }));
      }
      case "result": {
        const okT = t.ok ? c(iface, t.ok) : null, errT = t.err ? c(iface, t.err) : null;
        const field = (x: C | null, n: string) => (x ? ` ${x.name}${x.name.endsWith("*") ? "" : " "}${n};` : "");
        return composite(`${okT?.short ?? "none"}_or_${errT?.short ?? "none"}`, (name) => ({
          typedef: `typedef struct { bool ok;${field(okT, "value")}${field(errT, "error")} } ${name};`,
          put: `ossys_w_u8(!v->ok); if (v->ok) { ${okT?.put("v->value") ?? ""} } else { ${errT?.put("v->error") ?? ""} }`,
          get: `memset(v, 0, sizeof *v); v->ok = ossys_r_u8() == 0; if (v->ok) { ${okT?.get("v->value") ?? ""} } else { ${errT?.get("v->error") ?? ""} }`,
        }));
      }
      case "tuple": {
        const of = t.ts.map((x) => c(iface, x));
        return composite(`${of.map((x) => x.short).join("_")}_tuple`, (name) => ({
          typedef: `typedef struct { ${of.map((x, i) => `${x.name}${x.name.endsWith("*") ? "" : " "}f${i};`).join(" ")} } ${name};`,
          put: of.map((x, i) => x.put(`v->f${i}`)).join(" "),
          get: of.map((x, i) => x.get(`v->f${i}`)).join(" "),
        }));
      }
      case "borrow": return c(iface, t.t);
      case "ref": {
        const r = resolve(iface, t.name);
        const def = r.def;
        const short = `${snake(r.iface.pkg)}_${snake(def.name)}`;
        switch (def.k) {
          case "alias": return c(r.iface, def.type);
          case "resource": return handle;
          case "record": {
            const fields = def.fields.map((f) => ({ name: ident(f.name), c: c(r.iface, f.type) }));
            return composite(short, (name) => ({
              typedef: `typedef struct { ${fields.map((f) => `${f.c.name}${f.c.name.endsWith("*") ? "" : " "}${f.name};`).join(" ")} } ${name};`,
              put: fields.map((f) => f.c.put(`v->${f.name}`)).join(" "),
              get: fields.map((f) => f.c.get(`v->${f.name}`)).join(" "),
            }));
          }
          case "enum": {
            const wide = def.cases.length > 256;
            const upper = `OSSYS_${short.toUpperCase()}`;
            return composite(short, (name) => ({
              typedef: `typedef enum { ${def.cases.map((x) => `${upper}_${snake(x).toUpperCase()}`).join(", ")} } ${name};\n`
                + `static inline const char *ossys_${short}_name(${name} v) { static const char *const names[] = { ${def.cases.map((x) => `"${x}"`).join(", ")} }; return (unsigned)v < ${def.cases.length} ? names[v] : "?"; }`,
              put: wide ? "ossys_w_u32((uint32_t)*v);" : "ossys_w_u8((uint8_t)*v);",
              get: `*v = (${name})${wide ? "ossys_r_u32()" : "ossys_r_u8()"};`,
            }));
          }
          case "flags": {
            const upper = `OSSYS_${short.toUpperCase()}`;
            return composite(short, (name) => ({
              typedef: `typedef uint32_t ${name};\n${def.names.map((x, i) => `#define ${upper}_${snake(x).toUpperCase()} ${2 ** i}u`).join("\n")}`,
              put: "ossys_w_u32(*v);",
              get: "*v = ossys_r_u32();",
            }));
          }
        }
      }
    }
  }

  const functions: string[] = [];
  const taken = new Set<string>();
  const docs = (d: string) => (d ? `/* ${d.replaceAll("\n", " ").replaceAll("*/", "* /").replaceAll("/*", "/ *")} */\n` : "");
  function func(iface: Interface, owner: string, witName: string, f: Func): void {
    const name = `ossys_${owner}_${snake(f.name)}`;
    if (taken.has(name)) throw new Error(`generated name ${name} is used twice`);
    taken.add(name);
    const params = f.params.map((p) => ({ name: ident(p.name), c: c(iface, p.type) }));
    const top = f.result?.k === "result" ? f.result : null;
    const outT = top ? (top.ok ? c(iface, top.ok) : null) : f.result ? c(iface, f.result) : null;
    const errT = top?.err ? c(iface, top.err) : null;
    const decl = (x: C, n: string) => `${x.name}${x.name.endsWith("*") ? "" : " "}${n}`;
    const args = ["ossys_handle self", ...params.map((p) => decl(p.c, p.name)), ...(outT ? [decl(outT, "*out")] : []), ...(errT ? [decl(errT, "*error")] : [])];
    const read = (x: C | null, into: string) => (x ? `{ ${decl(x, "got")}; ${x.get("got")} if (${into}) *${into} = got; }` : "");
    const body = [
      `static uint32_t method_;`,
      `if (!method_ && !(method_ = ossys_bind("${iface.id}", "${witName}"))) return -1;`,
      `ossys_w_reset();${params.map((p) => ` ${p.c.put(p.name)}`).join("")}`,
      `if (ossys_call(method_, self) != 0) return -1;`,
      ...(top ? [`if (ossys_r_u8() != 0) { ${read(errT, "error")} return ossys_r_ok() ? 1 : -1; }`] : []),
      ...(outT ? [read(outT, "out")] : []),
      `return ossys_r_ok() ? 0 : -1;`,
    ];
    functions.push(`${docs(f.docs)}static inline int ${name}(${args.join(", ")}) {\n${body.map((l) => `  ${l}`).join("\n")}\n}`, "");
  }
  for (const iface of interfaces) {
    const [major, minor] = iface.id.split("@")[1]!.split(".");
    const base = iface.id.split("@")[0]!;
    const owner = `${snake(iface.pkg)}_${snake(iface.name)}`;
    functions.push(`/* ---- ${iface.id} ${"-".repeat(Math.max(4, 80 - iface.id.length))} */`, "");
    functions.push(`${docs(iface.docs)}#define OSSYS_${owner.toUpperCase()} "${major === "0" ? `${base}@0.${minor}` : `${base}@${major}`}"`, "");
    for (const def of iface.types) if (def.k === "resource") for (const f of def.methods) func(iface, `${snake(iface.pkg)}_${snake(def.name)}`, `${def.name}.${f.name}`, f);
    for (const f of iface.funcs) func(iface, owner, f.name, f);
  }

  return [
    "/* GENERATED by packages/abi/tools/gen-c.ts from the WIT files in packages/abi/wit. Do not edit.",
    "   Regenerate with: pnpm generate",
    "",
    "   The interfaces of OSSys for C programs: see the generator's head for the shape of a",
    "   function, and ossys.h for the runtime under them. */",
    "#ifndef OSSYS_ABI_H",
    "#define OSSYS_ABI_H",
    '#include "../ossys.h"',
    "",
    "/* ---- Types " + "-".repeat(76) + " */",
    "",
    ...types,
    ...functions,
    "#endif",
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const witDir = join(root, "wit");
  const sources = readdirSync(witDir).filter((f) => f.endsWith(".wit")).sort()
    .map((f) => ({ file: `wit/${f}`, text: readFileSync(join(witDir, f), "utf8") }));
  const text = generateC(sources);
  const target = join(root, "..", "c", "include", "ossys", "abi.h");
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = readFileSync(target, "utf8"); } catch { /* missing counts as stale */ }
    if (current !== text) {
      console.error("packages/c/include/ossys/abi.h is out of date. Run: pnpm generate");
      process.exit(1);
    }
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    console.log(`wrote ${target}`);
  }
}
