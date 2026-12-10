// A module for the tests of modules in workers of their own: it answers, and
// on request it hangs or crashes. It exports the Env interface because that is the smallest.
import type { Caller } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";

const ENV = "ossys:system/env@1.1.0";

export default {
  manifest: {
    title: "Faulty", version: "0.1.0", kind: "js", entry: "", isolation: "worker", exports: [ENV], imports: ["ossys:kernel/modules@0.2"],
    commands: [{ name: "faulty", syntax: "*faulty <text>", help: "Says the text back." }], events: ["test:event"],
  },
  async init(ctx, args) {
    if (args === "refuse") throw new Error("told to refuse");
    const modules = await ctx.lookup("ossys:kernel/modules@0.2");
    let heard = "";
    let told = false;
    return {
      exports: {
        [ENV]: {
          async get(name: string, caller: Caller) {
            if (name === "hang") for (;;) { /* never gives way */ }
            if (name === "crash") { setTimeout(() => { throw new Error("crashed on purpose"); }, 0); await new Promise(() => {}); }
            if (name === "wait") await new Promise(() => {});
            if (name === "throw") throw new Error("thrown on purpose");
            if (name === "who") return `${caller.kind} ${caller.name}`;
            if (name === "heard") return heard;
            // A wait that only the kernel's word ends (a signal for the caller, or the caller giving the call up).
            if (name === "until told") return new Promise<string>((done) => caller.onInterrupt(() => { told = true; done("told"); }));
            if (name === "told") return String(told);
            // A call out in each form: the async one, and the blocking one a worker may make.
            if (name === "modules") return `${(await modules.enumerateAsync()).length === modules.enumerate().length}`;
            return name.toUpperCase();
          },
          set() {}, unset() {}, all: () => [["args", args]] as [string, string][],
        },
      },
      command: async (_name, tail, out) => { await out.write(`${tail}\n`); return 3; },
      areas: () => [{ name: "nothing", bytes: 7 }],
      event: (topic, payload) => { heard = `${topic} ${payload.length}`; },
    };
  },
} satisfies ModuleDefinition;
