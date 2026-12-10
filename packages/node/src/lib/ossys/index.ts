// `ossys` for Node programs: the system API, as QuickJS programs have it
// (packages/quickjs/lib/ossys.ts, of which shared/ossys.ts is a generated copy).
//
//     const ossys = require("ossys");            // or: import * as ossys from "ossys";
//     const env = ossys.lookup("ossys:system/env@1");
//     console.log(env.get("HOME"));
//
// `lookup` gives a handle on an interface; its methods are the interface's in camelCase and wait for their answer (a WIT
// result<T, E> returns T or throws an OssysError whose `code` is E); `drop()` lets a handle go; `start` starts a program
// by its path; `handleOf(fd)` is the handle behind a descriptor. The desktop is `ossys/wimp`, `ossys/templates` and
// `ossys/toolbox`, whose waits for events keep the event loop turning.
export * from "./shared/ossys.ts";
