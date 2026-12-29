// Console: the system console as a terminal device (see tty.ts for what a terminal does).
import type { ModuleDefinition } from "@ossys/kernel";
import { createTerminal, deviceNumber, terminalsOf } from "./tty.ts";
import { treesOf } from "./trees.ts";

export default {
  manifest: {
    title: "Console", version: "0.4.3", kind: "js", entry: "modules/console", isolation: "kernel",
    exports: ["ossys:io/console@0.2.0", "ossys:io/terminals@0.2.0"], imports: ["ossys:kernel/process@0.2"],
  },
  async init(ctx) {
    // The console is /dev/console (5:1); every terminal of the system is in the table it lists (tty.ts).
    const terminal = createTerminal(ctx.host.console, await ctx.lookup("ossys:kernel/process@0.2"), (m) => ctx.log(m), { trees: treesOf(ctx.host) });
    const table = terminalsOf(ctx.host);
    const rdev = deviceNumber(5, 1);
    table.add(rdev, "/dev/console", terminal);
    return {
      exports: {
        "ossys:io/console@0.2.0": { open: () => terminal.open() },
        "ossys:io/terminals@0.2.0": { list: () => table.list() },
      },
      final() { terminal.hangUp(); table.remove(rdev, terminal); },
    };
  },
} satisfies ModuleDefinition;
