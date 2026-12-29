// A session on a phone (ADR 0173, docs/ref/desktop.md, "Phones"): loaded by boot.ts only where the main pointer is a
// finger. A phone freezes a page about a minute after it is left, and may then end it with no further word. So:
//  - the browser is asked not to clear what OSSys keeps in it, once /home is somewhere (changes may wait here to be sent);
//  - the desktop is told when the page has been left (system.away: the Filer may then keep the session);
//  - a note in this browser says that OSSys is running, so that the next start can say that it was ended;
//  - the page says it can be put on the home screen (public/manifest.webmanifest).
import { HOME_PROVIDERS } from "@ossys/abi";

/** How long the page has been out of sight before it counts as left: not for a file chooser, or a provider's own page, just opened. */
const LEFT_MS = 2000;
/** The note that OSSys is running here: kept from the start to its proper end. */
const NOTE = "ossys-running";
interface Note { id: string; at: number; away: boolean; home: string }

export interface PhoneHost {
  /** The provider /home is kept with, or "" (in memory). */
  home(): string;
  notify(summary: string, body: string): void;
  away(away: boolean): void;
}

/** What is said of a session that ended with no word, from the note it left. `sure`: the browser says it threw the page away. */
export function endedWords(note: Pick<Note, "at" | "away" | "home">, sure: boolean): [summary: string, body: string] {
  const at = new Date(note.at), today = at.toDateString() === new Date().toDateString();
  const when = at.toLocaleString([], { ...(today ? {} : { day: "numeric", month: "long" }), hour: "2-digit", minute: "2-digit" });
  const kept = HOME_PROVIDERS.find((k) => k.id === note.home)?.name;
  const files = kept ? `Your files are as they were last saved (${kept}).` : "Your home was only in memory, so its files are gone.";
  return note.away
    ? ["Your phone ended OSSys", `It was ended ${sure ? "to save memory" : "(or its tab was closed)"} some time after you left it at ${when}. ${files}`]
    : ["OSSys ended suddenly last time", `The browser stopped it while you were using it, perhaps for want of memory. What was not saved to your storage is gone.`];
}

export class PhoneSession {
  readonly #host: PhoneHost;
  readonly #id = crypto.randomUUID();
  #running = false;
  #going = false;
  #left = false;
  #asked = false;
  /** The note the last session here left, if it ended with no word: said once the desktop is shown. */
  #found: Note | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(host: PhoneHost) {
    this.#host = host;
    const link = document.createElement("link");
    link.rel = "manifest";
    // (With the session's cookie: a sign-in gate may stand before it.)
    link.crossOrigin = "use-credentials";
    link.href = "/manifest.webmanifest";
    document.head.append(link);
    document.addEventListener("visibilitychange", () => this.#seen());
    // (A page that goes is told that it is hidden after its pagehide: no note is written then.)
    window.addEventListener("pagehide", () => { this.#forget(); this.#going = true; });
    // (Brought back whole by the browser after all.)
    window.addEventListener("pageshow", (event) => { if (event.persisted) { this.#going = false; this.#write(); } });
  }

  /** This tab runs OSSys from now. `tookOver`: from another tab, whose note it is that is there. */
  start(tookOver: boolean): void {
    this.#found = tookOver ? null : read();
    this.#running = true;
    this.#write();
  }

  /** The desktop has been shown. */
  shown(): void {
    const note = this.#found;
    this.#found = null;
    if (note) this.#host.notify(...endedWords(note, (document as { wasDiscarded?: boolean }).wasDiscarded === true));
    this.#keep();
  }

  /** OSSys has ended here as it should, or gone to another tab. */
  over(): void {
    this.#forget();
    this.#running = false;
    clearTimeout(this.#timer);
  }

  #seen(): void {
    if (!this.#running || this.#going) return;
    clearTimeout(this.#timer);
    this.#write();
    if (document.visibilityState === "hidden") {
      this.#timer = setTimeout(() => { this.#left = true; this.#host.away(true); }, LEFT_MS);
      return;
    }
    if (this.#left) { this.#left = false; this.#host.away(false); }
    this.#keep();
  }

  #write(): void {
    if (!this.#running) return;
    const note: Note = { id: this.#id, at: Date.now(), away: document.visibilityState === "hidden", home: this.#host.home() };
    try { localStorage.setItem(NOTE, JSON.stringify(note)); } catch { /* no storage: nothing is said next time */ }
  }

  #forget(): void {
    try { if (this.#running && read()?.id === this.#id) localStorage.removeItem(NOTE); } catch { /* no storage */ }
  }

  /** Chrome answers by itself, by how much the site is used; a browser that asks the user asks once a session. */
  #keep(): void {
    if (this.#asked || !this.#host.home() || !navigator.storage?.persist) return;
    this.#asked = true;
    void navigator.storage.persisted().then((kept) => kept || navigator.storage.persist()).catch(() => {});
  }
}

function read(): Note | null {
  try {
    const n = JSON.parse(localStorage.getItem(NOTE) ?? "null") as Partial<Note> | null;
    return n && typeof n.id === "string" && typeof n.at === "number" ? { id: n.id, at: n.at, away: n.away === true, home: typeof n.home === "string" ? n.home : "" } : null;
  } catch { return null; }
}
