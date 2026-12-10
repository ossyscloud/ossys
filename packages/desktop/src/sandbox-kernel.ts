/// <reference lib="webworker" />
// The kernel worker's side of Node processes. A process whose personality is "node" never gets a worker
// of this origin: it runs in the sandbox, a hidden frame of the page on an origin of its own. Its call buffer stays
// here, served by the kernel as any process's; its relay's kernel half (packages/sandbox/src/relay.ts) feeds the buffer
// from, and drains it to, a port whose other end the page hands to the frame. The frame is made by the page when the
// first Node process of a session starts, never at boot.
import type { KernelHost, ProcessInit } from "@ossys/kernel";
import { kernelHalf } from "../../sandbox/src/relay.ts";
import type { NodeStart } from "../../sandbox/src/protocol.ts";
import type { FromKernel } from "./protocol.ts";

type Started = ReturnType<KernelHost["startProcess"]>;

/** Node processes' workers running, the first and each Worker's thread: what to tell them when the sandbox is lost. */
const running = new Set<(why: string) => void>();

/**
 * Starts the relay of a Node process's worker (its first, or a thread a Worker of node:worker_threads asked for), and
 * asks the page to start the worker in the sandbox. `user` is who it runs as (the kernel worker adds it to every
 * process's start); `onThread` passes on what a Worker hands over before it starts a thread (the kernel's threadImage).
 */
export function startNodeProcess(init: ProcessInit, onCrash: (message: string) => void, user: NodeStart["user"], onThread: (image: unknown) => void): Started {
  // (A Node process has no fork: its child_process starts programs afresh.)
  if (init.fork) {
    setTimeout(() => onCrash("a Node process cannot fork"), 0);
    return { terminate() {} };
  }
  let ended = false;
  const crash = (why: string) => { if (!ended) { ended = true; running.delete(crash); onCrash(why); } };
  const channel = new MessageChannel();
  const stop = kernelHalf(init.sab, channel.port1, crash, onThread);
  running.add(crash);
  const start: NodeStart = {
    pid: init.pid, ppid: init.ppid, personality: "node", args: init.args, env: init.env, stdio: init.stdio, preopens: init.preopens,
    boot: init.boot, cpu: init.cpu, ...(init.state ? { state: init.state } : {}), ...(user ? { user } : {}),
    // (A thread's: its id and what its Worker handed over. Not the process's call buffer: it cannot cross origins.)
    ...(init.thread ? { thread: { tid: init.thread.tid, image: init.thread.image } } : {}),
  };
  self.postMessage({ type: "node-process", pid: init.pid, start, port: channel.port2 } satisfies FromKernel, [channel.port2]);
  return {
    terminate() {
      ended = true;
      running.delete(crash);
      stop();
    },
  };
}

/** The page says the sandbox stopped answering (or could not be made): every Node process running ends, as crashed. */
export function sandboxLost(why: string): void {
  for (const crash of [...running]) crash(why);
}
