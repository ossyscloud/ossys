// HelloNode: a desktop application that is a Node program. Not in the image: an
// example of how one is written. Its window and menu are objects of its Res file (the Toolbox), its
// waits for the desktop are promises, and a timer goes on ticking in the window while it waits.
// The source is TypeScript, typechecked by packages/node/example/tsconfig.json; the !Run file runs the JavaScript made
// from it with the types taken out (!RunImage.js: packages/node/test/ossys.test.ts makes it with
// packages/quickjs/tools/strip.ts).
import * as ossys from "ossys";
import * as toolbox from "ossys/toolbox";

const tb = toolbox.load(); // $APP/Res, its "auto" objects made: the window "main"
const main = tb.window("main")!;
const env: ossys.SystemEnv = ossys.lookup("ossys:system/env@1");

let ticks = 0;
const timer = setInterval(() => main.set({ ticks: `${++ticks} ticks` }), 100);

await tb.run({
  hello: () => console.log(`hello from ${env.get("USER") ?? "nobody"} after ${ticks > 0 ? "some" : "no"} ticks`),
  quit: () => false,
  "main.closed": () => false,
});
clearInterval(timer);
console.log("bye");
