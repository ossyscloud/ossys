// Generates the TypeScript bindings (types + interface descriptions) from wit/*.wit.
//   node tools/gen.ts          writes generated/abi.ts, and generated/abi-runtime.ts
//   node tools/gen.ts --check  fails if either is out of date
// abi.ts is the whole: types, their documentation and the descriptions. abi-runtime.ts is what runs of it (the
// descriptions, the flags' values), with the types re-exported from abi.ts by `export type *`, which leaves nothing at
// run time: so a process's worker, which loads the ABI at every start, reads and compiles about a tenth as much.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWit, type Func, type Interface, type Type, type TypeDef } from "./wit.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const pascal = (s: string) => s.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");
const camel = (s: string) => { const p = pascal(s); return p[0]!.toLowerCase() + p.slice(1); };
const NUMBER = new Set(["u8", "u16", "u32", "s8", "s16", "s32", "f32", "f64"]);

interface Resolved { iface: Interface; def: TypeDef }

export function generate(sources: { file: string; text: string }[]): string { return generateBoth(sources).full; }

/** Both files: `full` (generated/abi.ts) and `runtime` (generated/abi-runtime.ts). */
export function generateBoth(sources: { file: string; text: string }[]): { full: string; runtime: string } {
  const interfaces = sources.flatMap((s) => parseWit(s.text, s.file));
  const byId = new Map(interfaces.map((i) => [i.id, i]));

  function resolve(iface: Interface, name: string, seen = new Set<string>()): Resolved {
    const def = iface.types.find((t) => t.name === name);
    if (def) return { iface, def };
    for (const use of iface.uses) {
      const hit = use.names.find((n) => n.as === name);
      if (!hit) continue;
      const from = byId.get(use.from);
      if (!from) throw new Error(`${iface.id}: 'use' of unknown interface ${use.from}`);
      const key = `${from.id}#${hit.name}`;
      if (seen.has(key)) throw new Error(`${iface.id}: circular 'use' of ${name}`);
      return resolve(from, hit.name, seen.add(key));
    }
    throw new Error(`${iface.id}: unknown type '${name}'`);
  }

  const tsName = (r: Resolved) => pascal(r.iface.pkg) + pascal(r.def.name);
  const ifaceName = (i: Interface) => pascal(i.pkg) + pascal(i.name);
  const descConst = (r: Resolved) => `T_${r.iface.pkg}_${r.iface.name}_${r.def.name}`.replaceAll("-", "_");

  // --- TypeScript types -------------------------------------------------------------------
  // `impl` is true for the type an implementation returns: a new resource may be the
  // implementation object itself rather than a handle.
  function ts(iface: Interface, t: Type, impl = false): string {
    switch (t.k) {
      case "prim": return t.name === "bool" ? "boolean" : NUMBER.has(t.name) ? "number"
        : t.name === "u64" || t.name === "s64" ? "bigint" : "string";
      case "list": return t.t.k === "prim" && t.t.name === "u8" ? "Uint8Array" : `${wrap(ts(iface, t.t, impl))}[]`;
      case "option": return `${ts(iface, t.t, impl)} | undefined`;
      case "result": return `Result<${t.ok ? ts(iface, t.ok, impl) : "void"}, ${t.err ? ts(iface, t.err, impl) : "void"}>`;
      case "tuple": return `[${t.ts.map((x) => ts(iface, x, impl)).join(", ")}]`;
      case "borrow": return ts(iface, t.t);
      case "ref": {
        const r = resolve(iface, t.name);
        if (r.def.k === "alias") return ts(r.iface, r.def.type, impl);
        const n = tsName(r);
        return r.def.k === "resource" && impl ? `${n}Impl | ${n}` : n;
      }
    }
  }
  const wrap = (s: string) => (s.includes("|") ? `(${s})` : s);

  // --- Descriptions -------------------------------------------------------------------------
  function desc(iface: Interface, t: Type, borrowed = false): string {
    switch (t.k) {
      case "prim": return JSON.stringify(t.name);
      case "list": return `{ k: "list", t: ${desc(iface, t.t)} }`;
      case "option": return `{ k: "option", t: ${desc(iface, t.t)} }`;
      case "result": return `{ k: "result", ok: ${t.ok ? desc(iface, t.ok) : "null"}, err: ${t.err ? desc(iface, t.err) : "null"} }`;
      case "tuple": return `{ k: "tuple", ts: [${t.ts.map((x) => desc(iface, x)).join(", ")}] }`;
      case "borrow": return desc(iface, t.t, true);
      case "ref": {
        const r = resolve(iface, t.name);
        if (r.def.k === "alias") return desc(r.iface, r.def.type, borrowed);
        if (r.def.k === "resource") return `{ k: "${borrowed ? "borrow" : "own"}", res: "${r.iface.id}#${r.def.name}" }`;
        if (borrowed) throw new Error(`${iface.id}: borrow<${t.name}> is not a resource`);
        return descConst(r);
      }
    }
  }
  const funcDesc = (iface: Interface, f: Func) =>
    `{ name: "${f.name}", js: "${camel(f.name)}", params: [${f.params.map((p) => desc(iface, p.type)).join(", ")}], result: ${f.result ? desc(iface, f.result) : "null"}, names: [${f.params.map((p) => `"${p.name}"`).join(", ")}] }`;

  const out: string[] = [
    "// GENERATED by packages/abi/tools/gen.ts from packages/abi/wit/*.wit. Do not edit.",
    "// Regenerate with: pnpm --filter @ossys/abi generate",
    "",
    'import type { Caller, Handle, InterfaceDesc, MaybePromise, Result, TypeDesc } from "../src/desc.ts";',
    "",
  ];
  // What runs: every line of `out` that is not a type, kept also here.
  const run: string[] = [
    "// GENERATED by packages/abi/tools/gen.ts from packages/abi/wit/*.wit. Do not edit.",
    "// Regenerate with: pnpm --filter @ossys/abi generate",
    "// The part of abi.ts that runs (the descriptions and the flags' values); its types are abi.ts's, re-exported",
    "// type-only, so loading this loads nothing of abi.ts.",
    "",
    'import type { InterfaceDesc, TypeDesc } from "../src/desc.ts";',
    'export type * from "./abi.ts";',
    "",
  ];
  const both = (...lines: string[]) => { out.push(...lines); run.push(...lines.filter((l) => l !== "")); };
  const docs = (d: string, indent = "") => (d ? `${indent}/** ${d.replaceAll("\n", " ")} */\n` : "");
  const taken = new Set<string>();
  const claim = (n: string, what: string) => {
    if (taken.has(n)) throw new Error(`generated name ${n} is used twice (${what})`);
    taken.add(n);
  };

  const params = (iface: Interface, f: Func) => f.params.map((p) => `${camel(p.name)}: ${ts(iface, p.type)}`);
  const clientMethods = (iface: Interface, fs: Func[]) => fs.map((f) => {
    const ret = f.result ? ts(iface, f.result) : "void";
    const ps = params(iface, f).join(", ");
    return `${docs(f.docs, "  ")}  ${camel(f.name)}(${ps}): ${ret};\n  ${camel(f.name)}Async(${ps}): Promise<${ret}>;`;
  }).join("\n");
  // A method documented as "Optional: ..." may be left out of an implementation: the kernel
  // answers no-such-method for an object that does not have it.
  const implMethods = (iface: Interface, fs: Func[]) => fs.map((f) => {
    const ret = f.result ? ts(iface, f.result, true) : "void";
    const optional = f.docs.startsWith("Optional:") ? "?" : "";
    return `${docs(f.docs, "  ")}  ${camel(f.name)}${optional}(${[...params(iface, f), "caller: Caller"].join(", ")}): MaybePromise<${ret}>;`;
  }).join("\n");

  for (const iface of interfaces) {
    out.push(`// ---- ${iface.id} ${"-".repeat(Math.max(4, 80 - iface.id.length))}`, "");
    for (const def of iface.types) {
      const r = { iface, def };
      const n = tsName(r);
      if (def.k === "alias") continue;
      claim(n, `${iface.id}#${def.name}`);
      if (def.k === "record") {
        // (A field that is an option may be left out: so adding one to a record asks nothing of those who make it.)
        out.push(`${docs(def.docs)}export interface ${n} {\n${def.fields.map((f) => `  ${camel(f.name)}${f.type.k === "option" ? "?" : ""}: ${ts(iface, f.type)};`).join("\n")}\n}`);
        both(`const ${descConst(r)}: TypeDesc = { k: "record", fields: [${def.fields.map((f) => `["${camel(f.name)}", ${desc(iface, f.type)}]`).join(", ")}], name: "${def.name}" };`, "");
      } else if (def.k === "enum") {
        out.push(`${docs(def.docs)}export type ${n} = ${def.cases.map((c) => `"${c}"`).join(" | ")};`);
        both(`const ${descConst(r)}: TypeDesc = { k: "enum", cases: [${def.cases.map((c) => `"${c}"`).join(", ")}], name: "${def.name}" };`, "");
      } else if (def.k === "flags") {
        // (The type too: a name declared here hides the type re-exported from abi.ts.)
        out.push(`${docs(def.docs)}export type ${n} = number;`);
        run.push(`export type ${n} = number;`);
        both(`export const ${n} = { ${def.names.map((x, i) => `${camel(x)}: ${2 ** i}`).join(", ")} } as const;`);
        both(`const ${descConst(r)}: TypeDesc = { k: "flags", n: ${def.names.length}, name: "${def.name}" };`, "");
      } else {
        claim(`${n}Impl`, `${iface.id}#${def.name}`);
        out.push(`${docs(def.docs)}export interface ${n} extends Handle {\n${clientMethods(iface, def.methods)}\n}`);
        out.push(`export interface ${n}Impl {\n${implMethods(iface, def.methods)}\n  /** Called when the last handle to this object is closed. */\n  drop?(): MaybePromise<void>;\n}`, "");
      }
    }
    const n = ifaceName(iface);
    claim(n, iface.id);
    claim(`${n}Impl`, iface.id);
    out.push(`${docs(iface.docs)}export interface ${n} extends Handle {\n${clientMethods(iface, iface.funcs)}\n}`);
    out.push(`export interface ${n}Impl {\n${implMethods(iface, iface.funcs)}\n}`, "");
  }

  out.push("// ---- Descriptions " + "-".repeat(70), "");
  both("export const interfaces: Readonly<Record<string, InterfaceDesc>> = {");
  for (const iface of interfaces) {
    both(`  "${iface.id}": {`, `    id: "${iface.id}",`);
    both(`    funcs: [${iface.funcs.map((f) => `\n      ${funcDesc(iface, f)},`).join("")}${iface.funcs.length ? "\n    " : ""}],`);
    both("    resources: {");
    for (const def of iface.types) {
      if (def.k !== "resource") continue;
      both(`      "${def.name}": { key: "${iface.id}#${def.name}", methods: [${def.methods.map((f) => `\n        ${funcDesc(iface, f)},`).join("")}${def.methods.length ? "\n      " : ""}] },`);
    }
    both("    },", "  },");
  }
  both("};", "");

  out.push("/** Maps the names accepted by `lookup` to the client type they produce. */", "export interface InterfaceMap {");
  for (const iface of interfaces) {
    const [major, minor] = iface.id.split("@")[1]!.split(".");
    const base = iface.id.split("@")[0]!;
    // Under 1.0 a newer minor satisfies a request for an older one (`satisfies`), so every minor up
    // to this one names it: a lookup written against 0.2 still has its type when the interface is 0.3.
    const short = major === "0" ? Array.from({ length: Number(minor) + 1 }, (_, m) => `${base}@0.${m}`) : [`${base}@${major}`];
    out.push(`  "${iface.id}": ${ifaceName(iface)};`, ...short.filter((id) => id !== iface.id).map((id) => `  "${id}": ${ifaceName(iface)};`));
  }
  out.push("}", "");
  out.push("/** Maps full interface ids to the type a module implements to export them. */", "export interface ImplMap {");
  for (const iface of interfaces) out.push(`  "${iface.id}": ${ifaceName(iface)}Impl;`);
  out.push("}", "");
  return { full: out.join("\n"), runtime: `${run.join("\n")}\n` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const witDir = join(root, "wit");
  const sources = readdirSync(witDir).filter((f) => f.endsWith(".wit")).sort()
    .map((f) => ({ file: `wit/${f}`, text: readFileSync(join(witDir, f), "utf8") }));
  const both = generateBoth(sources);
  const files: [string, string][] = [[join(root, "generated", "abi.ts"), both.full], [join(root, "generated", "abi-runtime.ts"), both.runtime]];
  if (process.argv.includes("--check")) {
    for (const [target, text] of files) {
      let current = "";
      try { current = readFileSync(target, "utf8"); } catch { /* missing counts as stale */ }
      if (current !== text) {
        console.error(`generated/${target.split("/").pop()} is out of date. Run: pnpm --filter @ossys/abi generate`);
        process.exit(1);
      }
    }
  } else {
    for (const [target, text] of files) {
      writeFileSync(target, text);
      console.log(`wrote ${target}`);
    }
  }
}
