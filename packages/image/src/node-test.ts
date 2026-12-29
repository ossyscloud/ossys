// node:test's parts (packages/node/src/test), as the image has them in /usr/lib/node/test, whence the Node personality reads them
// when a program asks for it (packages/node/src/test.ts): their types taken out, and `make`, the one thing each exports, given
// back by the function its text is compiled as.
import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { strip } from "../../quickjs/tools/strip.ts";

const from = fileURLToPath(new URL("../../node/src/test/", import.meta.url));
export function nodeTestParts(): { path: string; data: Uint8Array }[] {
  const parts = readdirSync(from).sort().map((name) => {
    const text = strip(readFileSync(`${from}${name}`, "utf8")).replace(/^export function make\(/m, "function make(");
    return { path: `usr/lib/node/test/${basename(name, ".ts")}.js`, data: new TextEncoder().encode(`${text}\nreturn make;\n`) };
  });
  // (They follow Node's own closely, so its notice goes with them.)
  return [...parts, { path: "usr/lib/node/test/NOTICE", data: readFileSync(fileURLToPath(new URL("../../node/NOTICE", import.meta.url))) }];
}
