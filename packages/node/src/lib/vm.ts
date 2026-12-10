// node:vm, in part. A worker has one realm, so there is no new context: code runs in the program's own.
// runInThisContext, Script and compileFunction are exact; runInContext and runInNewContext run the code in this realm with
// the context object's properties in scope (a `with` around it), so it reads and assigns them as globals, but anything else
// it reaches is this realm's (its Object, Array, globalThis). Enough for templates and configuration files; not a
// security boundary, as Node's own vm says of itself.
import { nodeError } from "../errors.ts";

const CONTEXT = Symbol("ossys.vm.context");
interface RunOptions { filename?: string; lineOffset?: number; columnOffset?: number; displayErrors?: boolean; timeout?: number }
const nameOf = (o: unknown): string => (typeof o === "string" ? o : (o as RunOptions | undefined)?.filename) ?? "evalmachine.<anonymous>";

function inThisContext(code: string, filename: string): unknown {
  // Indirect eval: the code's own scope is the global one, as Node's runInThisContext gives.
  return (0, eval)(`${code}\n//# sourceURL=${filename}`);
}
function inContext(code: string, context: object, filename: string): unknown {
  if (!isContext(context)) throw nodeError("ERR_INVALID_ARG_TYPE", 'The "contextifiedObject" argument must be an vm.Context', TypeError);
  // (Function, not eval: sloppy mode, so `with` is allowed; the result is the code's completion value by an inner eval.)
  const run = new Function("__ossys$ctx", "__ossys$code", "with (__ossys$ctx) { return eval(__ossys$code); }") as (c: object, s: string) => unknown;
  return run(context, `${code}\n//# sourceURL=${filename}`);
}
export function isContext(o: unknown): boolean { return typeof o === "object" && o !== null && CONTEXT in o; }
export function createContext(o: object = {}): object {
  if (!isContext(o)) Object.defineProperty(o, CONTEXT, { value: true, enumerable: false });
  return o;
}

export class Script {
  readonly #code: string;
  readonly #filename: string;
  readonly cachedDataRejected = false;
  constructor(code: string, options?: RunOptions | string) {
    this.#code = String(code);
    this.#filename = nameOf(options);
    // Compiled now, as Node does, so a syntax error is thrown by the constructor.
    new Function(this.#code);
  }
  runInThisContext(): unknown { return inThisContext(this.#code, this.#filename); }
  runInContext(context: object): unknown { return inContext(this.#code, context, this.#filename); }
  runInNewContext(context?: object): unknown { return inContext(this.#code, createContext(context ?? {}), this.#filename); }
  createCachedData(): Uint8Array { return new Uint8Array(0); }
}

export function makeVm(): Record<string, unknown> {
  return {
    Script, isContext, createContext,
    runInThisContext: (code: string, o?: RunOptions | string) => inThisContext(String(code), nameOf(o)),
    runInContext: (code: string, ctx: object, o?: RunOptions | string) => inContext(String(code), ctx, nameOf(o)),
    runInNewContext: (code: string, ctx?: object, o?: RunOptions | string) => inContext(String(code), createContext(ctx ?? {}), nameOf(o)),
    compileFunction: (code: string, params: string[] = [], o?: { filename?: string; contextExtensions?: object[] }) => {
      const fn = (0, eval)(`(function (${params.join(", ")}) {${code}\n})\n//# sourceURL=${o?.filename ?? "evalmachine.<anonymous>"}`) as (...a: unknown[]) => unknown;
      return fn;
    },
    measureMemory: () => Promise.reject(nodeError("ERR_OSSYS_NOT_SUPPORTED", "vm.measureMemory is not available in OSSys's Node")),
    constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol("vm_dynamic_import_main_context_default"), DONT_CONTEXTIFY: Symbol("vm_context_no_contextify") },
  };
}
