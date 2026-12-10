// Turns TypeScript into the JavaScript QuickJS runs: the types are taken out and nothing else
// changes (each line stays where it was, so an error's line number is the source's). Sources
// must keep to what can be erased (tsconfig's erasableSyntaxOnly: no enums, no namespaces).
//   node packages/quickjs/tools/strip.ts in.ts out.js
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

export function strip(source: string): string {
  // (Node marks the function experimental and says so once a process; that is not news to pass on.)
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    // A "#!" line is kept as it is: QuickJS skips it, and the kernel reads it.
    const shebang = source.startsWith("#!") ? source.slice(0, source.indexOf("\n")) : "";
    return shebang + stripTypeScriptTypes(source.slice(shebang.length), { mode: "strip" });
  } finally {
    process.emitWarning = warn;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) { console.error("usage: strip.ts in.ts out.js"); process.exit(2); }
  writeFileSync(to, strip(readFileSync(from, "utf8")));
}
