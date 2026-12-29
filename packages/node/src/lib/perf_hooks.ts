// node:perf_hooks: the worker's own `performance`, with Node's extras where cheap.
type Perf = Performance & Record<string, unknown>;

/** Puts Node's own over the global `performance`. */
export function extendPerformance(): void {
  const perf = performance as Perf;
  const define = (name: string, value: unknown) => { Object.defineProperty(perf, name, { value, writable: true, configurable: true, enumerable: false }); };
  if (!perf.eventLoopUtilization) define("eventLoopUtilization", () => ({ idle: 0, active: 0, utilization: 0 }));
  if (!perf.timerify) define("timerify", (fn: unknown) => fn);
  // (Over the host's own too, under Node: the same everywhere.)
  define("markResourceTiming", (t: FetchTiming, name: string, by: string, _global: unknown, cache: string, body?: BodySizes, status?: number, delivery?: string) => markResourceTiming(perf, t, name, by, cache, body, status, delivery));
}

interface FetchTiming { startTime?: number; endTime?: number; finalServiceWorkerStartTime?: number; redirectStartTime?: number; redirectEndTime?: number; postRedirectStartTime?: number; finalNetworkRequestStartTime?: number; finalNetworkResponseStartTime?: number; finalConnectionTimingInfo?: Record<string, unknown> | null }
interface BodySizes { encodedBodySize?: number; decodedBodySize?: number }
type Entry = PerformanceEntry & Record<string, unknown>;
/** How many entries are kept, as the Resource Timeline does by default: the rest are dropped. */
const KEPT = 250;
let resources: Entry[] | null = null;

/**
 * performance.markResourceTiming, which programs that bring their own fetch call after each request (undici). A browser
 * makes such entries itself and lets no script add one, so these are objects of our own with the entry's properties, kept
 * beside the browser's: getEntries and its two companions give both, clearResourceTimings drops both. An observer is not told.
 */
function markResourceTiming(perf: Perf, t: FetchTiming, name: string, initiatorType: string, cacheMode: string, body: BodySizes = {}, responseStatus = 0, deliveryType = ""): Entry {
  const c = t.finalConnectionTimingInfo, start = t.startTime ?? 0;
  const values: Record<string, unknown> = {
    name, entryType: "resource", startTime: start, duration: (t.endTime ?? 0) - start, initiatorType, nextHopProtocol: c?.ALPNNegotiatedProtocol, workerStart: t.finalServiceWorkerStartTime,
    redirectStart: t.redirectStartTime, redirectEnd: t.redirectEndTime, fetchStart: t.postRedirectStartTime, domainLookupStart: c?.domainLookupStartTime, domainLookupEnd: c?.domainLookupEndTime,
    connectStart: c?.connectionStartTime, connectEnd: c?.connectionEndTime, secureConnectionStart: c?.secureConnectionStartTime, requestStart: t.finalNetworkRequestStartTime,
    responseStart: t.finalNetworkResponseStartTime, responseEnd: t.endTime, transferSize: cacheMode === "local" ? 0 : (body.encodedBodySize ?? 0) + 300,
    encodedBodySize: body.encodedBodySize, decodedBodySize: body.decodedBodySize, deliveryType, responseStatus,
  };
  const proto = (globalThis as { PerformanceResourceTiming?: { prototype: object } }).PerformanceResourceTiming?.prototype ?? Object.prototype;
  const entry = Object.create(proto, { ...Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value, enumerable: true }])), toJSON: { value: () => ({ ...values }) } }) as Entry;
  if (!resources) {
    const list = resources = [] as Entry[];
    for (const [method, field] of [["getEntries", ""], ["getEntriesByName", "name"], ["getEntriesByType", "entryType"]] as const) {
      const was = (perf[method] as (...a: unknown[]) => Entry[]).bind(perf);
      Object.defineProperty(perf, method, { configurable: true, writable: true, enumerable: false, value: (...a: unknown[]) => {
        const more = field ? list.filter((e) => e[field] === a[0] && (method !== "getEntriesByName" || a[1] === undefined || e.entryType === a[1])) : list;
        return more.length ? [...was(...a), ...more].sort((x, y) => x.startTime - y.startTime) : was(...a);
      } });
    }
    const clear = perf.clearResourceTimings.bind(perf);
    Object.defineProperty(perf, "clearResourceTimings", { configurable: true, writable: true, enumerable: false, value: () => { list.length = 0; clear(); } });
  }
  if (resources.length < KEPT) resources.push(entry);
  return entry;
}

export function makePerfHooks(): Record<string, unknown> {
  const perf = performance as Perf;
  return {
    performance: perf,
    PerformanceObserver: (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver ?? class PerformanceObserver { observe() {} disconnect() {} static supportedEntryTypes = [] },
    PerformanceEntry: (globalThis as { PerformanceEntry?: unknown }).PerformanceEntry,
    PerformanceMark: (globalThis as { PerformanceMark?: unknown }).PerformanceMark,
    PerformanceMeasure: (globalThis as { PerformanceMeasure?: unknown }).PerformanceMeasure,
    PerformanceResourceTiming: (globalThis as { PerformanceResourceTiming?: unknown }).PerformanceResourceTiming,
    constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16 },
    monitorEventLoopDelay: () => ({ enable() {}, disable() {}, reset() {}, percentile: () => 0, min: 0, max: 0, mean: 0, stddev: 0, percentiles: new Map(), exceeds: 0 }),
    createHistogram: () => ({ record() {}, recordDelta() {}, reset() {}, percentile: () => 0, min: 0, max: 0, mean: 0, stddev: 0, count: 0, percentiles: new Map() }),
  };
}
