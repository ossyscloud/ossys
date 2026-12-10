// `ossys/toolbox` for Node programs: an application's objects from its Res file, as QuickJS programs have
// them (shared/toolbox.ts is a generated copy of packages/quickjs/lib/toolbox.ts), but for the waits: a Toolbox's
// `poll` and `run` give promises and wait with the event loop (`run`'s handlers may be async: each is awaited), and
// `pollSync` and `runSync` are QuickJS's blocking forms.
//
//     const toolbox = require("ossys/toolbox");
//     const tb = toolbox.load();                     // $APP/Res, its "auto" objects made
//     await tb.run({ "main.ok.clicked": () => false });
import type { DesktopEvent } from "./shared/ossys.ts";
import * as shared from "./shared/toolbox.ts";
import { poll as wimpPoll } from "./wimp.ts";

export * from "./shared/toolbox.ts";

type Handlers = Record<string, (e: shared.ToolboxEvent) => unknown>;
/** A Toolbox as a Node program has it: QuickJS's, with poll and run that wait with the event loop. */
export type Toolbox = Omit<shared.Toolbox, "poll" | "run"> & {
  /** The next event for the program (name "" for a desktop event of its own; kind "none" when the time ran out). */
  poll(timeoutMs?: number): Promise<shared.ToolboxEvent>;
  /** Calls handlers[name](event) for each named event, otherwise(wimp event) for the rest, awaiting each, until one gives false. */
  run(handlers: Handlers, otherwise?: (e: DesktopEvent) => unknown, timeoutMs?: number): Promise<void>;
  pollSync: shared.Toolbox["poll"];
  runSync: shared.Toolbox["run"];
};

// (The class is QuickJS's: its blocking poll and run are kept under other names, and the waiting ones put in their place.)
const proto = shared.Toolbox.prototype as unknown as Record<string, unknown>;
const blocking = { poll: proto.poll, run: proto.run };
Object.defineProperties(proto, {
  pollSync: { value: blocking.poll, configurable: true, writable: true },
  runSync: { value: blocking.run, configurable: true, writable: true },
  poll: {
    configurable: true, writable: true,
    async value(this: shared.Toolbox, timeoutMs = -1): Promise<shared.ToolboxEvent> {
      const until = timeoutMs < 0 ? undefined : Date.now() + timeoutMs;
      for (;;) {
        const left = until === undefined ? -1 : Math.max(0, until - Date.now());
        const e = await wimpPoll(left);
        const out = this.event(e);
        if (out) return out;
        if (until !== undefined && Date.now() >= until) return { name: "", object: "", component: "", value: "", wimp: { ...e, kind: "none" } };
      }
    },
  },
  run: {
    configurable: true, writable: true,
    async value(this: Toolbox, handlers: Handlers, otherwise?: (e: DesktopEvent) => unknown, timeoutMs = -1): Promise<void> {
      for (;;) {
        const e = await this.poll(timeoutMs);
        if ((await (e.name ? handlers[e.name]?.(e) : otherwise?.(e.wimp))) === false) return;
      }
    },
  },
});

export const Toolbox = shared.Toolbox as unknown as new (...a: ConstructorParameters<typeof shared.Toolbox>) => Toolbox;
export const parse = shared.parse as unknown as (...a: Parameters<typeof shared.parse>) => Toolbox;
export const load = shared.load as unknown as (...a: Parameters<typeof shared.load>) => Toolbox;
