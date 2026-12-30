// A canvas that fills the screen (set-full-screen, desktop 0.43.0, ADR 0172; docs/ref/desktop.md, "Full screen").
//
// Only a class on the window and page.css do it: the window's own place and size, in its style, are never touched, so it
// comes back as it was. It is in effect while the window has the keyboard and is shown, and gives way at once to any
// other window that takes the keyboard. The way out is the page's, whatever the program does: Escape held for a second,
// or the mark of whose window it is (ADR 0135), which is over everything while a window fills the screen, says in words how
// to leave, and leaves when it is pressed.
import { drawOwner, ownerHost, type Owner } from "./owner-mark.ts";

/** How long Escape is held to leave: as a pointer grab's (live-canvas.ts). */
const HOLD_MS = 1000;
/** How long the mark says its words when a window fills the screen, once the user is there to read them. */
const TOLD_MS = 5000;
/** How long a press or a key in a window counts as the user's say-so for its filling the screen. */
const SAID_MS = 3000;

/** What it needs of the desktop. */
export interface FullHost {
  root: HTMLElement;
  /** The window with the keyboard. */
  focused(): number | null;
  window(id: number): HTMLElement | undefined;
  owner(id: number): Owner | null;
  /** Its contents have another size: its canvas follows. False if it is not shown, and so has none. */
  resized(id: number): boolean;
  /** The owner is told that its window no longer fills the screen, or was not let. */
  ended(id: number): void;
  /** Keeps what a canvas is (its size, fit and density); what comes back puts that back. */
  keep(id: number): () => void;
  /** Whether a finger is used here. */
  touched(): boolean;
}

type Keyboard = { lock?(keys: string[]): Promise<void>; unlock?(): void };

export class FullScreen {
  readonly #host: FullHost;
  /** The windows whose owners asked, each with what puts its canvas back. */
  readonly #asked = new Map<number, () => void>();
  /** The window that fills the screen now. */
  #filled: number | null = null;
  /** Windows whose owners were told that they do not fill the screen, and have not yet given it back. */
  readonly #ended = new Set<number>();
  /** Windows the user took out of full screen, until they press something in them again. */
  readonly #refused = new Set<number>();
  /** Windows out of sight when they were to have their own size again: they have it when they are next seen. */
  readonly #unsized = new Set<number>();
  /** Where the user last pressed a button or a key, and when. */
  #said = { id: -1, at: -Infinity };
  #holding: ReturnType<typeof setTimeout> | undefined;
  #telling: ReturnType<typeof setTimeout> | undefined;
  /** The mark waits for the user to do something before its words go. */
  #unread = false;
  #mark: HTMLElement | null = null;
  /** The browser itself is in full screen by our asking. */
  #browser = false;
  #settling = false;

  constructor(host: FullHost) {
    this.#host = host;
    const { root } = host;
    root.addEventListener("pointerdown", (event) => {
      if (!event.isTrusted) return;
      const content = (event.target as Element | null)?.closest?.(".window > .content");
      if (content) this.#says(Number((content.parentElement as HTMLElement).dataset.window));
      this.#read();
    }, true);
    root.addEventListener("pointermove", () => { if (this.#unread) this.#read(); }, { capture: true, passive: true });
    // (On the window, before anything of the desktop's or a program's may stop it. The program has its Escape all the same.)
    window.addEventListener("keydown", (event) => {
      if (!event.isTrusted) return;
      const id = host.focused();
      if (!event.repeat && id !== null && !["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(event.key) && event.code !== "Backquote") this.#says(id);
      this.#read();
      // (A repeat counts too: the browser keeps the press itself when that ends its own full screen or a pointer lock.)
      if (event.key === "Escape" && this.#filled !== null) this.#holding ??= setTimeout(() => { this.#holding = undefined; this.leave(); }, HOLD_MS);
    }, true);
    window.addEventListener("keyup", (event) => { if (event.key === "Escape") this.#letGo(); }, true);
    window.addEventListener("blur", () => this.#letGo());
    window.addEventListener("resize", () => { if (this.#filled !== null) host.resized(this.#filled); });
    document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) { this.#browser = false; (navigator as { keyboard?: Keyboard }).keyboard?.unlock?.(); } });
  }

  #letGo(): void { clearTimeout(this.#holding); this.#holding = undefined; }
  #says(id: number): void { this.#said = { id, at: performance.now() }; this.#refused.delete(id); }

  /** Whether this window's owner asked for the screen (whether or not it fills it now), and whether it fills it now. */
  asked(id: number): boolean { return this.#asked.has(id); }
  /** Whether what the owner makes its canvas is for the screen (the window's own is kept), and whether it is for nothing, the owner not having heard. */
  holds(id: number): boolean { return this.#asked.has(id) || this.#ended.has(id); }
  over(id: number): boolean { return this.#ended.has(id); }
  fills(id: number): boolean { return this.#filled === id; }

  /** The owner asks for the screen, or gives it back. */
  set(id: number, on: boolean): void {
    this.#ended.delete(id);
    if (!on) return this.#end(id);
    if (this.#asked.has(id)) return;
    const said = this.#said.id === id && performance.now() - this.#said.at < SAID_MS, owner = this.#host.owner(id);
    // (A program held to a confinement has it only for a press of the user's in its window: one that could draw a desktop
    // of its own may not choose when. One whose owner is not known is taken for such a program.)
    if (this.#refused.has(id) || ((!owner || owner.confined) && !said)) return this.none(id);
    this.#asked.set(id, this.#host.keep(id));
    this.settle();
    if (said && this.#filled === id) this.#browserToo();
  }

  /** The user's way out. */
  leave(): void {
    const id = this.#filled;
    if (id === null) return;
    this.#end(id);
    this.#refused.add(id);
    this.none(id);
  }

  /** The owner is told that its window does not fill the screen. */
  none(id: number): void {
    this.#ended.add(id);
    this.#host.ended(id);
  }

  /** A window has gone. */
  closed(id: number): void {
    this.#refused.delete(id);
    this.#unsized.delete(id);
    this.#ended.delete(id);
    if (!this.#asked.delete(id)) return;
    this.settle();
    this.#leaveBrowser();
  }

  #end(id: number): void {
    const back = this.#asked.get(id);
    if (!back) return;
    this.#asked.delete(id);
    if (this.#filled === id) this.#empty();
    back();
    if (!this.#host.resized(id)) this.#unsized.add(id);
    this.#leaveBrowser();
  }

  /** Has the screen filled by the window it should be, if any: called when the keyboard has moved. */
  settle(): void {
    if (this.#unsized.size) for (const id of this.#unsized) if (this.#host.resized(id)) this.#unsized.delete(id);
    if (this.#asked.size === 0 && this.#filled === null) return;
    const id = this.#host.focused(), win = id === null ? undefined : this.#host.window(id);
    const to = id !== null && this.#asked.has(id) && win && !win.hidden && !win.matches(".off-workspace, .tab-hidden") ? id : null;
    if (to === this.#filled) return;
    this.#empty();
    if (to === null) return;
    this.#filled = to;
    win!.classList.add("full-screen");
    this.#host.root.dataset.full = "";
    const mark = this.#mark = ownerHost("screen");
    mark.addEventListener("pointerdown", (event) => event.preventDefault());
    // (By a finger the first tap shows the words, if they are not shown, and the next leaves.)
    mark.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      if ((event as PointerEvent).pointerType === "mouse" || mark.dataset.open !== undefined) return this.leave();
      this.#tell();
    });
    this.redraw(to);
    this.#host.root.append(mark);
    this.#tell(performance.now() - this.#said.at < SAID_MS);
    this.#host.resized(to);
  }

  /** The screen is the desktop's for now: before a window's frame is measured. It is filled again after, if it is still to be. */
  pause(): void {
    if (this.#filled === null) return;
    this.#empty();
    if (this.#settling) return;
    this.#settling = true;
    queueMicrotask(() => { this.#settling = false; this.settle(); });
  }

  /** What is known of the window's owner has changed. */
  redraw(id: number): void {
    if (this.#filled !== id || !this.#mark) return;
    drawOwner(this.#mark, this.#host.owner(id), this.#host.touched());
  }

  #empty(): void {
    const id = this.#filled;
    if (id === null) return;
    this.#filled = null;
    this.#letGo();
    clearTimeout(this.#telling);
    this.#unread = false;
    this.#mark?.remove();
    this.#mark = null;
    delete this.#host.root.dataset.full;
    const win = this.#host.window(id);
    win?.classList.remove("full-screen");
    if (win) this.#host.resized(id);
  }

  /** The mark says its words: for a while from when the user does something, and for a confined program's window always. */
  #tell(there = true): void {
    if (!this.#mark) return;
    this.#mark.dataset.open = "";
    clearTimeout(this.#telling);
    this.#unread = !there;
    if (!there || this.#filled === null || this.#host.owner(this.#filled)?.confined !== false) return;
    this.#telling = setTimeout(() => { delete this.#mark?.dataset.open; }, TOLD_MS);
  }
  #read(): void { if (this.#unread) this.#tell(); }

  /** The browser's own full screen, only in answer to a press (it gives it for nothing else): refused, the page is filled all the same. */
  #browserToo(): void {
    if (document.fullscreenElement || !document.fullscreenEnabled || !navigator.userActivation?.isActive) return;
    void document.documentElement.requestFullscreen({ navigationUI: "hide" }).then(() => {
      this.#browser = true;
      if (this.#asked.size === 0) return this.#leaveBrowser();
      // (Escape is then the program's, where the browser lets a page have it, and ends the browser's full screen when held.)
      return (navigator as { keyboard?: Keyboard }).keyboard?.lock?.(["Escape"]);
    }).catch(() => {});
  }
  #leaveBrowser(): void {
    if (this.#asked.size > 0 || !this.#browser) return;
    this.#browser = false;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }
}
