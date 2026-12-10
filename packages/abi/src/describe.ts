// An interface's description put into words for people, as the kernel's `modules.describe`
// gives it (the task manager's Details ▸ Interfaces). Made from the same descriptions the codec
// walks: records, enums and flags by their WIT names, each spelled out once under "Types".

import type { FuncDesc, InterfaceDesc, TypeDesc } from "./desc.ts";

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const resource = (key: string) => key.slice(key.indexOf("#") + 1);

/** The lines describing `desc`: its id, its methods, its resources' methods, then the named types they use. */
export function describeInterface(desc: InterfaceDesc): string[] {
  const named = new Map<string, TypeDesc>();
  const type = (t: TypeDesc): string => {
    if (typeof t === "string") return t;
    switch (t.k) {
      case "list": return `list<${type(t.t)}>`;
      case "option": return `option<${type(t.t)}>`;
      case "result": return t.ok || t.err ? `result<${t.ok ? type(t.ok) : "_"}${t.err ? `, ${type(t.err)}` : ""}>` : "result";
      case "tuple": return `tuple<${t.ts.map(type).join(", ")}>`;
      case "own": return resource(t.res);
      case "borrow": return `borrow<${resource(t.res)}>`;
      default:
        if (!t.name) return t.k;
        if (!named.has(t.name)) {
          named.set(t.name, t);
          if (t.k === "record") t.fields.forEach(([, f]) => type(f));
        }
        return t.name;
    }
  };
  const func = (f: FuncDesc) =>
    `  ${f.name}(${f.params.map((p, i) => (f.names?.[i] ? `${f.names[i]}: ` : "") + type(p)).join(", ")})${f.result ? ` -> ${type(f.result)}` : ""}`;
  const lines = [desc.id, "", "Methods:", ...desc.funcs.map(func)];
  if (desc.funcs.length === 0) lines.push("  (none)");
  for (const [name, r] of Object.entries(desc.resources)) lines.push("", `Resource ${name}:`, ...r.methods.map(func));
  if (named.size) {
    lines.push("", "Types:");
    for (const [name, t] of named) {
      if (typeof t === "string") continue;
      if (t.k === "record") lines.push(`  record ${name} { ${t.fields.map(([f, ft]) => `${kebab(f)}: ${type(ft)}`).join(", ")} }`);
      else if (t.k === "enum") lines.push(`  enum ${name} { ${t.cases.join(", ")} }`);
      else if (t.k === "flags") lines.push(`  flags ${name} (${t.n})`);
    }
  }
  return lines;
}
