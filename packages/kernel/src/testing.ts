// A host for running the kernel in tests, with no browser underneath.
import type { ConsolePort, DisplayCommand, DisplayEvent, DisplayPort, KernelHost, ModuleDefinition, ProcessInit } from "./module.ts";

export interface TestHost extends KernelHost {
  /** Everything written to the console so far, as text. */
  output(): string;
  /** Types on the console. "\r" is the Enter key. */
  type(text: string): void;
  logs: string[];
  /** A stand-in screen: what the Wimp module has told it, and a way to act as the user. */
  display: DisplayPort;
  displayed: DisplayCommand[];
  user(event: DisplayEvent): void;
  /** Init messages of the processes started, in order. */
  started: { init: ProcessInit; terminated: boolean; crash: (message: string) => void }[];
  /** Resolves once the console output contains `text`. */
  waitFor(text: string, timeoutMs?: number): Promise<void>;
}

export function createTestHost(
  modules: Record<string, ModuleDefinition | (() => Promise<ModuleDefinition | null>)> = {},
  startProcess?: KernelHost["startProcess"],
): TestHost {
  const chunks: Uint8Array[] = [];
  const output = () => {
    const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.length; }
    // The terminal sends CR LF for each newline, as terminals do; tests read plain lines.
    return new TextDecoder().decode(all).replaceAll("\r\n", "\n");
  };
  const consolePort: ConsolePort = { write: (bytes) => { chunks.push(bytes.slice()); }, onInput: null, rows: 24, cols: 80, onResize: null };
  const host: TestHost = {
    console: consolePort,
    display: { send: (command) => { host.displayed.push(command); }, onEvent: null },
    displayed: [],
    user: (event) => host.display.onEvent?.(event),
    logs: [],
    started: [],
    log: (message) => { host.logs.push(message); },
    output,
    type: (text) => consolePort.onInput?.(new TextEncoder().encode(text)),
    async loadModule(name) {
      const found = modules[name.toLowerCase()];
      return typeof found === "function" ? found() : (found ?? null);
    },
    startProcess: startProcess ?? ((init, crash) => {
      const entry = { init, terminated: false, crash };
      host.started.push(entry);
      return { terminate: () => { entry.terminated = true; } };
    }),
    async waitFor(text, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!output().includes(text)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${JSON.stringify(text)}; console shows:\n${output()}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };
  return host;
}
