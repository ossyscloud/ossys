#!/usr/bin/env node
// The `ossys` command (cli.ts). Node's compile cache first, so that this process, like the workers it makes, does
// not strip and compile every TypeScript source again at each run.
import { enableCompileCache } from "node:module";

enableCompileCache(new URL("../../../.cache/node-compile-cache", import.meta.url).pathname);
const { main } = await import("./cli.ts");
process.exitCode = await main(process.argv.slice(2));
// (Workers and the kernel's timers would keep Node running after the program has ended.)
process.exit();
