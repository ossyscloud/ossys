// Fetching ahead for the applications a Filer viewer shows (ADR 0113). When a viewer of a directory of the image shows
// applications, what a first start of those visible would download is fetched at the lowest priority, so that the start
// finds it in the browser's HTTP cache rather than waiting on the network (ImageStore's fetchAhead). Only the page sees
// all it needs: the viewer's directory, which items are applications and which are in sight, the browser's word on the
// connection, and the busy dots of a start the user asked for; no interface, module or kernel line is involved.
import type { ImageStore } from "@ossys/abi";

/** At most this many applications of one viewer (those in sight, in the viewer's order). */
const AHEAD_APPS = 12;

/** What the browser says of the connection (Chromium's Network Information; Firefox says nothing). */
interface Connection { saveData?: boolean; effectiveType?: string; type?: string }

/**
 * Whether fetching ahead is allowed now: not offline, not with Data Saver on, not on a connection the browser calls slow
 * (anything below 4G) or metered (cellular). Where the browser says nothing of the connection, it is allowed.
 */
export function aheadAllowed(nav: { onLine?: boolean; connection?: Connection } = navigator as never): boolean {
  if (nav.onLine === false) return false;
  const c = nav.connection;
  return !c || (!c.saveData && (!c.effectiveType || c.effectiveType === "4g") && c.type !== "cellular");
}

export class FetchAhead {
  readonly #image: () => Promise<ImageStore | null>;
  /** Viewers fetched ahead for, by window id: the directory and the fetch's stop. */
  readonly #viewers = new Map<number, { dir: string; stop: AbortController }>();

  constructor(image: () => Promise<ImageStore | null>) { this.#image = image; }

  /**
   * A viewer's items have been set. Once the page is idle (nothing of the viewer's opening waits on this), the
   * applications in sight in it are fetched ahead, once a viewer and directory; nothing for a viewer of no applications.
   */
  shown(id: number, el: HTMLElement, content: HTMLElement): void {
    if (!content.querySelector(':scope > .item[data-kind="application"]') || !aheadAllowed()) return;
    const later = typeof requestIdleCallback === "function" ? (f: () => void) => requestIdleCallback(f, { timeout: 2000 }) : (f: () => void) => setTimeout(f, 200);
    later(() => {
      const dir = el.dataset.help ?? "";
      if (!el.isConnected || !dir.startsWith("/") || this.#viewers.get(id)?.dir === dir || !aheadAllowed()) return;
      this.closed(id);
      const view = content.getBoundingClientRect();
      const names: string[] = [];
      for (const item of content.querySelectorAll<HTMLElement>(':scope > .item[data-kind="application"]')) {
        const r = item.getBoundingClientRect();
        const name = item.querySelector("span")?.textContent ?? "";
        if (r.bottom > view.top && r.top < view.bottom && r.right > view.left && r.left < view.right && name.startsWith("!") && !name.includes("/")) names.push(name);
        if (names.length === AHEAD_APPS) break;
      }
      if (!names.length) return;
      const stop = new AbortController();
      this.#viewers.set(id, { dir, stop });
      const base = dir.replace(/^\/+|\/+$/g, "");
      void this.#image().then((image) => image?.fetchAhead(names.map((n) => (base ? `${base}/${n}` : n)), stop.signal)).catch(() => {});
    });
  }

  /** A viewer has closed (or shows another directory): what it had fetched ahead is stopped. */
  closed(id: number): void {
    this.#viewers.get(id)?.stop.abort();
    this.#viewers.delete(id);
  }

  /**
   * A start the user asked for is under way: it has the connection to itself, so everything fetched ahead for the viewers
   * open now stops, what is on its way too. (Let run, a second program's download took the bandwidth the start needed:
   * on a link of 50 Mbit/s Geany's first start was 0.8 s later than with no fetching ahead at all.)
   */
  starting(): void {
    for (const v of this.#viewers.values()) v.stop.abort();
  }
}
