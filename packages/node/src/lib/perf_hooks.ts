// node:perf_hooks: the worker's own `performance`, with Node's extras where cheap.
export function makePerfHooks(): Record<string, unknown> {
  const perf = performance as Performance & Record<string, unknown>;
  if (!perf.eventLoopUtilization) perf.eventLoopUtilization = () => ({ idle: 0, active: 0, utilization: 0 });
  if (!perf.timerify) perf.timerify = (fn: unknown) => fn;
  return {
    performance: perf,
    PerformanceObserver: (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver ?? class PerformanceObserver { observe() {} disconnect() {} static supportedEntryTypes = [] },
    PerformanceEntry: (globalThis as { PerformanceEntry?: unknown }).PerformanceEntry,
    PerformanceMark: (globalThis as { PerformanceMark?: unknown }).PerformanceMark,
    PerformanceMeasure: (globalThis as { PerformanceMeasure?: unknown }).PerformanceMeasure,
    constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16 },
    monitorEventLoopDelay: () => ({ enable() {}, disable() {}, reset() {}, percentile: () => 0, min: 0, max: 0, mean: 0, stddev: 0, percentiles: new Map(), exceeds: 0 }),
    createHistogram: () => ({ record() {}, recordDelta() {}, reset() {}, percentile: () => 0, min: 0, max: 0, mean: 0, stddev: 0, count: 0, percentiles: new Map() }),
  };
}
