// Generates the bindings for programs on QuickJS (/bin/qjs: TypeScript applications) from wit/*.wit.
//   node tools/gen-quickjs.ts          writes packages/quickjs/lib/abi.ts
//   node tools/gen-quickjs.ts --check  fails if that file is out of date
// The file has two halves. The types: each interface and resource as a TypeScript interface of
// blocking methods (a WIT result<T, E> returns T or throws), records, enums and flags. And the
// descriptions the runtime (packages/quickjs/lib/ossys.ts) walks to encode and decode calls,
// each interface's as a string of JSON that is parsed when the interface is first looked up:
// there is no per-method generated code, and a program pays only for the interfaces it uses.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWit, type Func, type Interface, type Type, type TypeDef } from "./wit.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pascal = (s: string) => s.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");
const camel = (s: string) => { const p = pascal(s); return p[0]!.toLowerCase() + p.slice(1); };

interface Resolved { iface: Interface; def: TypeDef }

export function generateQuickjs(sources: { file: string; text: string }[]): string {
  const interfaces = sources.flatMap((s) => parseWit(s.text, s.file));
  const byId = new Map(interfaces.map((i) => [i.id, i]));

  function resolve(iface: Interface, name: string): Resolved {
    const def = iface.types.find((t) => t.name === name);
    if (def) return { iface, def };
    for (const use of iface.uses) {
      const hit = use.names.find((n) => n.as === name);
      const from = hit && byId.get(use.from);
      if (hit && from) return resolve(from, hit.name);
    }
    throw new Error(`${iface.id}: unknown type '${name}'`);
  }
  const tsName = (r: Resolved) => pascal(r.iface.pkg) + pascal(r.def.name);
  const ifaceName = (i: Interface) => pascal(i.pkg) + pascal(i.name);
  const wrap = (s: string) => (s.includes("|") ? `(${s})` : s);

  // --- Types: 64-bit integers are numbers here (exact to 2^53: sizes, times and counts all fit).
  function ts(iface: Interface, t: Type): string {
    switch (t.k) {
      case "prim": return t.name === "bool" ? "boolean" : t.name === "string" || t.name === "char" ? "string" : "number";
      case "list": return t.t.k === "prim" && t.t.name === "u8" ? "Uint8Array" : `${wrap(ts(iface, t.t))}[]`;
      case "option": return `${ts(iface, t.t)} | undefined`;
      case "result": return `Result<${t.ok ? ts(iface, t.ok) : "void"}, ${t.err ? ts(iface, t.err) : "void"}>`;
      case "tuple": return `[${t.ts.map((x) => ts(iface, x)).join(", ")}]`;
      case "borrow": return ts(iface, t.t);
      case "ref": {
        const r = resolve(iface, t.name);
        return r.def.k === "alias" ? ts(r.iface, r.def.type) : tsName(r);
      }
    }
  }
  // What a method gives back: a result<T, E> at the top is T (E is thrown as an OssysError).
  const returns = (iface: Interface, f: Func) => !f.result ? "void" : f.result.k === "result" ? (f.result.ok ? ts(iface, f.result.ok) : "void") : ts(iface, f.result);
  const docs = (d: string, indent = "") => (d ? `${indent}/** ${d.replaceAll("\n", " ").replaceAll("*/", "* /")} */\n` : "");
  const methods = (iface: Interface, fs: Func[]) => fs.map((f) =>
    `${docs(f.docs, "  ")}  ${camel(f.name)}(${f.params.map((p, i) => `${camel(p.name)}${f.params.slice(i).every((q) => q.type.k === "option") ? "?" : ""}: ${ts(iface, p.type)}`).join(", ")}): ${returns(iface, f)};`).join("\n");

  // --- Descriptions: a type is a primitive's name, an index into the interface's table of
  // types (each distinct type once), or in that table an array starting with its kind.
  function describe(iface: Interface): string {
    const table: string[] = [];
    const index = new Map<string, number>();
    const keep = (json: string): number => {
      let at = index.get(json);
      if (at === undefined) { at = table.length; table.push(json); index.set(json, at); }
      return at;
    };
    function d(from: Interface, t: Type, borrowed = false): string {
      switch (t.k) {
        case "prim": return JSON.stringify(t.name);
        case "list": return String(keep(`["list",${d(from, t.t)}]`));
        case "option": return String(keep(`["option",${d(from, t.t)}]`));
        case "result": return String(keep(`["result",${t.ok ? d(from, t.ok) : "null"},${t.err ? d(from, t.err) : "null"}]`));
        case "tuple": return String(keep(`["tuple",[${t.ts.map((x) => d(from, x)).join(",")}]]`));
        case "borrow": return d(from, t.t, true);
        case "ref": {
          const r = resolve(from, t.name);
          const def = r.def;
          switch (def.k) {
            case "alias": return d(r.iface, def.type, borrowed);
            case "resource": return String(keep(`["${borrowed ? "borrow" : "own"}","${r.iface.id}#${def.name}"]`));
            case "record": return String(keep(`["record",[${def.fields.map((f) => `["${camel(f.name)}",${d(r.iface, f.type)}]`).join(",")}]]`));
            case "enum": return String(keep(`["enum",[${def.cases.map((c) => `"${c}"`).join(",")}]]`));
            case "flags": return String(keep(`["flags"]`));
          }
        }
      }
    }
    const func = (f: Func) => `"${camel(f.name)}":["${f.name}",[${f.params.map((p) => d(iface, p.type)).join(",")}],${f.result ? d(iface, f.result) : "null"}]`;
    const funcs = `{${iface.funcs.map(func).join(",")}}`;
    const resources = `{${iface.types.flatMap((def) => (def.k === "resource" ? [`"${def.name}":{${def.methods.map(func).join(",")}}`] : [])).join(",")}}`;
    return `{"types":[${table.join(",")}],"funcs":${funcs},"resources":${resources}}`;
  }

  const out: string[] = [
    "// GENERATED by packages/abi/tools/gen-quickjs.ts from packages/abi/wit/*.wit. Do not edit.",
    "// Regenerate with: pnpm generate",
    "",
    "/** A handle on an interface or on an object a module made: drop() lets go of it (a window closes, a file is closed). */",
    "export interface Handle { readonly kind: string; drop(): void }",
    "/** A result that is not a method's own (one inside a record or a list). */",
    "export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };",
    "",
  ];
  const taken = new Set<string>();
  const claim = (n: string) => { if (taken.has(n)) throw new Error(`generated name ${n} is used twice`); taken.add(n); };
  for (const iface of interfaces) {
    out.push(`// ---- ${iface.id} ${"-".repeat(Math.max(4, 80 - iface.id.length))}`, "");
    for (const def of iface.types) {
      if (def.k === "alias") continue;
      const n = tsName({ iface, def });
      claim(n);
      if (def.k === "record") out.push(`${docs(def.docs)}export interface ${n} {\n${def.fields.map((f) => `  ${camel(f.name)}${f.type.k === "option" ? "?" : ""}: ${ts(iface, f.type)};`).join("\n")}\n}`, "");
      else if (def.k === "enum") out.push(`${docs(def.docs)}export type ${n} = ${def.cases.map((c) => `"${c}"`).join(" | ")};`, "");
      else if (def.k === "flags") out.push(`${docs(def.docs)}export type ${n} = number;`, `export const ${n} = { ${def.names.map((x, i) => `${camel(x)}: ${2 ** i}`).join(", ")} } as const;`, "");
      else out.push(`${docs(def.docs)}export interface ${n} extends Handle {\n${methods(iface, def.methods)}\n}`, "");
    }
    claim(ifaceName(iface));
    out.push(`${docs(iface.docs)}export interface ${ifaceName(iface)} extends Handle {\n${methods(iface, iface.funcs)}\n}`, "");
  }
  out.push("/** Maps the names accepted by `lookup` to what they give. (Under 1.0 a newer minor satisfies an older request.) */", "export interface InterfaceMap {");
  for (const iface of interfaces) {
    const [major, minor] = iface.id.split("@")[1]!.split(".");
    const base = iface.id.split("@")[0]!;
    const short = major === "0" ? Array.from({ length: Number(minor) + 1 }, (_, m) => `${base}@0.${m}`) : [`${base}@${major}`];
    for (const id of new Set([iface.id, ...short])) out.push(`  "${id}": ${ifaceName(iface)};`);
  }
  out.push("}", "");
  out.push("/** Each interface's description, as JSON (see the head of this file's generator). */", "export const INTERFACES: Readonly<Record<string, string>> = {");
  for (const iface of interfaces) out.push(`  "${iface.id}": ${JSON.stringify(describe(iface))},`);
  out.push("};", "");
  return out.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const witDir = join(root, "wit");
  const sources = readdirSync(witDir).filter((f) => f.endsWith(".wit")).sort()
    .map((f) => ({ file: `wit/${f}`, text: readFileSync(join(witDir, f), "utf8") }));
  const text = generateQuickjs(sources);
  const target = join(root, "..", "quickjs", "lib", "abi.ts");
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = readFileSync(target, "utf8"); } catch { /* missing counts as stale */ }
    if (current !== text) {
      console.error("packages/quickjs/lib/abi.ts is out of date. Run: pnpm generate");
      process.exit(1);
    }
  } else {
    writeFileSync(target, text);
    console.log(`wrote ${target}`);
  }
}
