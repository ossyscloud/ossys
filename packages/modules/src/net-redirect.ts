// What a sign-in page sends back to OSSys (net 0.4.0). A program that signs in with
// OAuth 2.0 (the authorization code flow, as a single-page application) opens the sign-in page in a
// tab of the host browser (the Wimp's open-url); when the user has signed in, that tab is sent back
// to REDIRECT_PATH on OSSys's own origin, a static page (packages/desktop/public/oauth/callback.html)
// that posts what it was given on the BroadcastChannel CHANNEL and closes. This worker, of the same
// origin, hears it and keeps it, by its state, until the program that chose that state takes it.
// The state is the only key: it is random, chosen by the program and put in the sign-in address,
// so only that program knows it (and the code is worth nothing without the program's PKCE verifier).
import { err, ok, type Caller, type NetError, type Result } from "@ossys/abi";

export const CHANNEL = "ossys-oauth-redirect";
export const REDIRECT_PATH = "/oauth/callback.html";
/** How long what came back is kept for its taker, and how many are kept at most. */
const KEEP_MS = 10 * 60_000;
const KEEP_MOST = 16;
const STATE = /^[A-Za-z0-9_-]{22,256}$/;

interface Came { query: string; at: number }

export class Redirects {
  readonly #came = new Map<string, Came>();
  readonly #waiting = new Map<string, (r: Result<string, NetError>) => void>();
  readonly #channel: BroadcastChannel | null = null;
  readonly #uri: string;

  constructor(origin = (globalThis as { location?: { origin?: string } }).location?.origin ?? "") {
    this.#uri = /^https?:\/\//.test(origin) ? `${origin}${REDIRECT_PATH}` : "";
    if (typeof BroadcastChannel !== "function") return;
    this.#channel = new BroadcastChannel(CHANNEL);
    this.#channel.onmessage = (e: MessageEvent) => this.came(e.data);
    // (Node's holds its thread open otherwise: tests.)
    (this.#channel as { unref?: () => void }).unref?.();
  }

  /** The address sign-in pages send the browser back to ("" with no page to come back to). */
  uri(): string { return this.#uri; }

  /** A message from the page: { state, query }. Anything else is ignored. */
  came(data: unknown): void {
    const { state, query } = (data ?? {}) as { state?: unknown; query?: unknown };
    if (typeof state !== "string" || typeof query !== "string" || !STATE.test(state) || query.length > 16384) return;
    const waiter = this.#waiting.get(state);
    if (waiter) { waiter(ok(query)); return; }
    const now = Date.now();
    for (const [k, v] of this.#came) if (now - v.at > KEEP_MS) this.#came.delete(k);
    if (this.#came.size >= KEEP_MOST) this.#came.delete(this.#came.keys().next().value!);
    this.#came.set(state, { query, at: now });
  }

  async take(state: string, timeoutMs: number, caller: Caller): Promise<Result<string, NetError>> {
    if (!STATE.test(state)) return err("invalid");
    const kept = this.#came.get(state);
    this.#came.delete(state);
    if (kept && Date.now() - kept.at <= KEEP_MS) return ok(kept.query);
    if (timeoutMs <= 0) return err("again");
    return new Promise((resolve) => {
      let stop = () => {};
      const end = (r: Result<string, NetError>) => {
        clearTimeout(timer);
        stop();
        if (this.#waiting.get(state) === end) this.#waiting.delete(state);
        resolve(r);
      };
      const timer = setTimeout(() => end(err("again")), timeoutMs);
      stop = caller.onInterrupt(() => end(err("intr")));
      // (One waiter for a state: one already waiting for it gives up.)
      this.#waiting.get(state)?.(err("again"));
      this.#waiting.set(state, end);
    });
  }

  close(): void { this.#channel?.close(); }
}
