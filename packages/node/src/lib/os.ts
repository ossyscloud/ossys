// node:os: what the system is (Linux on wasm32, as `uname` says), its processors, memory, load, uptime, user and
// directories, from the kernel and the environment.
import { KERNEL_RELEASE } from "../../../abi/src/client.ts";
import type { KernelSystemStats } from "../../../abi/src/process.ts";
import { ERRNO } from "../errors.ts";
import { sys, SIGNALS } from "../sys.ts";

export { KERNEL_RELEASE };
const TOTAL = 2 ** 30;

export function makeOs(env: () => Record<string, string | undefined>): Record<string, unknown> {
  const stats = (): KernelSystemStats | null => { try { return sys().kernel.stats(); } catch { return null; } };
  const cpuCount = () => Math.max(1, (globalThis.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency ?? 1);
  const priority = { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 };
  const errno = Object.fromEntries(Object.entries(ERRNO).map(([k, [n]]) => [k, n]));
  return {
    EOL: "\n",
    devNull: "/dev/null",
    constants: { signals: { ...SIGNALS }, errno, priority, dlopen: { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0 }, UV_UDP_REUSEADDR: 4 },
    arch: () => "wasm32",
    machine: () => "wasm32",
    platform: () => "linux",
    type: () => "Linux",
    release: () => KERNEL_RELEASE,
    version: () => `ossys ${KERNEL_RELEASE}`,
    hostname: () => "ossys",
    endianness: () => "LE",
    homedir: () => env().HOME ?? "/home",
    tmpdir: () => { const t = env().TMPDIR ?? env().TMP ?? env().TEMP ?? "/tmp"; return t.length > 1 && t.endsWith("/") ? t.slice(0, -1) : t; },
    userInfo: (o?: { encoding?: string }) => {
      void o;
      const s = sys();
      return { uid: s.uid, gid: s.gid, username: env().USER ?? env().LOGNAME ?? "user", homedir: env().HOME ?? "/home", shell: env().SHELL ?? "/bin/bash" };
    },
    cpus: () => Array.from({ length: cpuCount() }, () => ({ model: "WebAssembly (browser)", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } })),
    availableParallelism: cpuCount,
    totalmem: () => TOTAL,
    freemem: () => Math.max(0, TOTAL - Number(stats()?.memory ?? 0n)),
    loadavg: () => { const l = stats()?.load; return l ? [l[0] / 65536, l[1] / 65536, l[2] / 65536] : [0, 0, 0]; },
    uptime: () => Number(stats()?.uptime ?? 0n) / 1e6,
    networkInterfaces: () => ({ lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }] }),
    getPriority: () => 0,
    setPriority: () => {},
  };
}
