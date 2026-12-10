// `ossys/templates` for Node programs: windows made by name from a Templates file, as QuickJS programs
// have them (shared/templates.ts is a generated copy of packages/quickjs/lib/templates.ts).
//
//     const templates = require("ossys/templates"), wimp = require("ossys/wimp");
//     const t = templates.load(`${process.env.APP}/Templates`);
//     const w = t.create("main", { title: "Hello" });
//     for (;;) { const e = templates.event(await wimp.poll()); if (e?.kind === "clicked") break; }
export * from "./shared/templates.ts";
