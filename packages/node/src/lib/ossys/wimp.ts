// `ossys/wimp` for Node programs: windows, icons and menus, as QuickJS programs have them (shared/wimp.ts is a generated
// copy of packages/quickjs/lib/wimp.ts), but for the waits. `poll` and `pollInput` give promises and wait with the
// event loop (wait.ts), so timers, sockets and child processes go on while a program waits for the desktop;
// `pollSync` and `pollInputSync` are QuickJS's blocking forms, which hold the loop up.
//
//     const wimp = require("ossys/wimp");
//     const win = wimp.createText("Notes");
//     for (;;) if ((await wimp.poll()).kind === "window-closed") break;
//
// Pixel surfaces are QuickJS's `Surface` (attach, `pixels`, present, wait, resize), over surfaces.ts: in a browser each
// present carries the rows it changed out of the sandbox, a copy more than a C program's.
import type { DesktopEvent } from "./shared/ossys.ts";
import * as shared from "./shared/wimp.ts";
import { waiter } from "./wait.ts";

export * from "./shared/wimp.ts";

const NOTHING = (): DesktopEvent => ({ kind: "none", target: 0, button: 0, index: -1, text: "", shift: false, x: 0, y: 0 });

/** The next event, waiting up to timeoutMs for one (-1: as long as it takes) with the event loop. Its kind is "none" if the time ran out. */
export const poll: (timeoutMs?: number) => Promise<DesktopEvent> = waiter((ms) => shared.poll(ms), (e) => e.kind === "none", NOTHING);
/** The blocking form of poll, as QuickJS's: the event loop waits with it. */
export const pollSync = shared.poll;

/** Up to `most` events with their raw input details, waiting up to timeoutMs for the first with the event loop; [] if the time ran out. */
export function pollInput(timeoutMs = -1, most = 64): Promise<shared.InputEvent[]> {
  return inputWaiter(most)(timeoutMs);
}
const inputWaiters = new Map<number, (timeoutMs?: number) => Promise<shared.InputEvent[]>>();
const inputWaiter = (most: number) => {
  let w = inputWaiters.get(most);
  if (!w) inputWaiters.set(most, (w = waiter((ms) => shared.pollInput(ms, most), (l) => l.length === 0, () => [])));
  return w;
};
/** The blocking form of pollInput, as QuickJS's. */
export const pollInputSync = shared.pollInput;

