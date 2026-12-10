// What the kernel's worker can do. Probed at boot, never assumed.

/** What the worker the kernel is running in can actually do. Probed at boot, never assumed. */
export interface KernelCaps {
  /** `self.crossOriginIsolated` inside the kernel's own global scope. */
  crossOriginIsolated: boolean;
  /** `SharedArrayBuffer` is constructible here (needed for the call rings). */
  sharedArrayBuffer: boolean;
  /** The kernel can spawn dedicated workers itself (one per process). */
  nestedWorkers: boolean;
}

interface ProbeScope {
  crossOriginIsolated?: boolean;
  SharedArrayBuffer?: unknown;
  Worker?: unknown;
}

export function probeCaps(scope: ProbeScope = globalThis as ProbeScope): KernelCaps {
  let sharedArrayBuffer = false;
  if (typeof scope.SharedArrayBuffer === "function") {
    try {
      new (scope.SharedArrayBuffer as SharedArrayBufferConstructor)(8);
      sharedArrayBuffer = true;
    } catch {
      sharedArrayBuffer = false;
    }
  }
  return {
    crossOriginIsolated: scope.crossOriginIsolated === true,
    sharedArrayBuffer,
    nestedWorkers: typeof scope.Worker === "function",
  };
}
