// How busy the user's whole computer is, as OSSys Helper tells it (tools/ossys-helper/USAGE.md, ADR 0204), for ossys:helper/usage.
//
// One connection, opened when a sample is first asked for and closed once none has been for ten seconds: the app measures only
// while there is one. A sample comes every second and the latest is kept; asking never waits. While the app is away it is tried
// again now and then, and only as samples are asked for.
import { err, ok, type HelperAbsence, type HelperSample, type Result } from "@ossys/abi";
import type { NetPort } from "@ossys/kernel";
import { enter, framed, json, line, type Frame, type HelperNeeds, type Line } from "./net-helper-models.ts";
import { frame, OP } from "./net-relay.ts";

/** The version of the job's words spoken here. */
export const USAGE = 1;
const ASK = 0x10, SAMPLE = 0x90;
/** How long the connection stays with nobody asking; how long the app may be silent; and the first and longest wait before it is tried again. */
const REST_MS = 10_000, SILENT_MS = 4000, AGAIN_MS = 2000, AGAIN_MOST_MS = 15_000;
/** The app's reasons for refusing, by its error codes: no yes for this job, a browser it does not know, the job off or the app paused. */
const REFUSED: Record<number, HelperAbsence> = { 7: "not-allowed", 9: "not-allowed", 14: "off" };

const whole = (v: unknown, most: number) => Math.min(most, Math.max(0, Math.round(Number(v)) || 0));
const bytes = (v: unknown) => BigInt(whole(v, Number.MAX_SAFE_INTEGER));
/** A sample as it is given on: what the app says is made to fit, and a card's name is one line of plain characters. */
function read(f: Frame): HelperSample {
  const s = json(f), cards = (Array.isArray(s.cards) ? s.cards.slice(0, 4) : []) as Record<string, unknown>[];
  return {
    processor: whole(s.cpu, 100), threads: whole(s.threads, 65535), memory: bytes(s.memory), used: bytes(s.used),
    // eslint-disable-next-line no-control-regex
    cards: cards.map((c) => ({ name: String(c.name).replace(/[\0-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").slice(0, 64), busy: whole(c.busy, 100), memory: bytes(c.memory), used: bytes(c.used) })),
  };
}

export function usage(port: NetPort | undefined, needs: HelperNeeds) {
  /** The connection (null: none), whether the app has said WELCOME on it, and the latest sample. */
  let now: Line<Frame> | null = null, ready = false, sample: HelperSample | null = null;
  let why: HelperAbsence = "waiting", asked = 0, cards = false, again = 0, pause = 0;

  const want = (l: Line<Frame>) => l.ws.send(frame(ASK, 0, new TextEncoder().encode(JSON.stringify({ cards }))));
  const begin = () => { now = null; ready = false; sample = null; };
  const reset = () => { const l = now; begin(); why = "waiting"; again = pause = 0; l?.ws.close(); };

  const follow = async (l: Line<Frame>, token: string, terms: ReturnType<HelperNeeds["terms"]>): Promise<void> => {
    const over = (reason: HelperAbsence, words: string) => { if (now !== l) return; begin(); why = reason; needs.told("", words); again = Date.now() + (pause = Math.min(AGAIN_MOST_MS, Math.max(AGAIN_MS, pause * 2))); };
    try {
      const e = await enter(l, terms, token, USAGE);
      if (now !== l) return;
      if (!e.ok) return over(REFUSED[e.error.code] ?? "away", e.error.why);
      needs.told(e.value, "");
      why = "waiting";
      ready = true;
      want(l);
      for (;;) {
        const f = await l.next(SILENT_MS);
        if (now !== l) return;
        if (!f) return over("away", "the connection was lost");
        if (f.op === OP.ERROR) return over(REFUSED[f.payload[0]!] ?? "away", new TextDecoder().decode(f.payload.subarray(2)).slice(0, 300));
        if (f.op === SAMPLE) { sample = read(f); pause = 0; }
        if (Date.now() - asked > REST_MS) return reset();
      }
    } catch { over("away", "it did not answer as expected"); } finally { l.ws.close(); }
  };

  return {
    /** The latest sample, or why there is none: at once. */
    latest(wanted: boolean): Result<HelperSample, HelperAbsence> {
      const p = needs.pairing();
      if (!port || !p?.token || !p.jobs.includes("usage")) return err("not-paired");
      asked = Date.now();
      if (cards !== wanted) { cards = wanted; if (now && ready) want(now); }
      if (!now && asked >= again) {
        try { now = line(port, needs.url, needs.openMs, framed); } catch { why = "away"; again = asked + AGAIN_MOST_MS; return err(why); }
        void follow(now, p.token, needs.terms(p));
      }
      return sample ? ok(sample) : err(why);
    },
    /** The pairing has changed: whatever was known is not. */
    reset,
  };
}
