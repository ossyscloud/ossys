// OSSys kernel core: processes, handles, call dispatch, the interface registry, the module
// manager and the event bus. Anything else belongs in a module.
export * from "./caps.ts";
export * from "./kernel.ts";
export * from "./module.ts";
export { KObject, Principal } from "./objects.ts";
export type { Fifo } from "./pipe.ts";
export { pairContents, pipeContents } from "./pipe.ts";
