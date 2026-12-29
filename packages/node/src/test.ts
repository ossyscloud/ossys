// node:test and `node --test`: where their parts come from. They are not in the runtime's bundle, so that `node` starts no
// slower for them: the image has each file of src/test/ as /usr/lib/node/test/<name>.js (packages/image/src/node-test.ts, its types
// taken out), read and compiled here when a program first asks for it. `lib` is all a part is given.
import { argType, argValue, nodeError, outOfRange } from "./errors.ts";
import { cleanStack, RUNTIME_FRAME } from "./lib/process.ts";
import { loop } from "./loop.ts";
import { builtin } from "./registry.ts";

export const TEST_DIR = "/usr/lib/node/test";

interface Parts {
  runner: ReturnType<typeof import("./test/runner.ts").make>;
  mock: ReturnType<typeof import("./test/mock.ts").make>;
  reporters: ReturnType<typeof import("./test/reporters.ts").make>;
  files: ReturnType<typeof import("./test/files.ts").make>;
}

/** Set by runNode: the command line's options about tests, in order (a flag's value is ""), whether the main program's top level is still running, and the loader's. */
export const testing: {
  options: [string, string][]; loading: boolean;
  compile(body: string, params: string[], file: string): (...a: unknown[]) => unknown; import(spec: string, opts: undefined, from: string): Promise<object>;
} = { options: [], loading: false, compile: () => { throw new Error("no loader"); }, import: () => Promise.reject(new Error("no loader")) };
/** Those that take a value, which may be the next argument. */
const VALUED = /^--(experimental-)?test-(name-pattern|skip-pattern|reporter|reporter-destination|concurrency|timeout|shard|isolation|global-setup|rerun-failures|coverage-(include|exclude|lines|branches|functions))$/;
export const isTestOption = (name: string): boolean => /^--(no-)?(experimental-)?test(-|$)/.test(name);
export const takesValue = (arg: string): boolean => VALUED.test(arg);

const parts = new Map<string, unknown>();
export const lib = {
  builtin,
  argType, argValue, nodeError, outOfRange,
  get options(): [string, string][] { return testing.options; },
  loading: (): boolean => testing.loading,
  idle: (): boolean => loop.idle(),
  takesValue,
  ownFrame: (line: string): boolean => RUNTIME_FRAME.test(line),
  /** An error, and its cause, as the reporters show them: without the runtime's own frames. */
  shown(e: unknown): unknown {
    if (!(e instanceof Error)) return e;
    const cause = lib.shown(e.cause);
    if (cause === e.cause) return cleanStack(e);
    return cleanStack(Object.create(Object.getPrototypeOf(e) as object, { ...Object.getOwnPropertyDescriptors(e), cause: { value: cause, enumerable: !!Object.getOwnPropertyDescriptor(e, "cause")?.enumerable } }) as Error);
  },
  import: (spec: string, from: string): Promise<object> => testing.import(spec, undefined, from),
  /** As many as run at once by default is one fewer (each file is a program of its own, with its own worker and memory: at most four). */
  cpus: (): number => Math.min((builtin("os") as { availableParallelism(): number }).availableParallelism(), 5),
  coloured(): boolean {
    const p = builtin("process") as { env: Record<string, string | undefined>; stdout: { isTTY?: boolean; getColorDepth?(): number } };
    return p.env.FORCE_COLOR !== undefined ? p.env.FORCE_COLOR !== "0" && p.env.FORCE_COLOR !== "false" : !!p.stdout.isTTY && (p.stdout.getColorDepth?.() ?? 1) > 2;
  },
  part<K extends keyof Parts>(name: K): Parts[K] {
    if (!parts.has(name)) {
      const text = (builtin("fs") as { readFileSync(p: string, e: string): string }).readFileSync(`${TEST_DIR}/${name}.js`, "utf8");
      const make = testing.compile(text, [], `node:internal/test/${name}`)() as (l: Lib) => unknown;
      parts.set(name, make(lib));
    }
    return parts.get(name) as Parts[K];
  },
};
export type Lib = typeof lib;
