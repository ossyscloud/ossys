/**
 * The line shown above an icon or applet of the icon bar while the pointer rests on it (ADR 0209): what its owner last said of it
 * (`icon.set-status`), or, for an icon without one while the bar shows no names, its name. It changes as the owner changes it. Text alone, and
 * the pointer passes through it.
 */
const REST_MS = 450;       // (how long the pointer rests before the first; from one icon to the next there is no wait)

export class BarStatus {
  readonly #root: HTMLElement;
  readonly #tip = document.createElement("div");
  readonly #scale: () => number;
  #on = true;
  #over: HTMLElement | null = null;
  #timer = 0;

  constructor(root: HTMLElement, bar: HTMLElement, scale: () => number) {
    this.#root = root;
    this.#scale = scale;
    this.#tip.id = "bar-status";
    this.#tip.setAttribute("role", "tooltip");
    this.#tip.hidden = true;
    root.append(this.#tip);
    bar.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch" || event.buttons) return;
      const el = (event.target as HTMLElement).closest<HTMLElement>("[data-icon]");
      if (el === this.#over) return;
      const shown = !this.#tip.hidden;
      this.hide();
      this.#over = el;
      if (el) this.#timer = window.setTimeout(() => this.#show(), shown ? 0 : REST_MS);
    });
    bar.addEventListener("pointerleave", () => this.hide());
    // (Pressed, it is out of the way of what opens; it is back with the owner's next word if the pointer is still there.)
    bar.addEventListener("pointerdown", () => { clearTimeout(this.#timer); this.#tip.hidden = true; }, true);
  }

  /** The option iconbar.status. */
  allow(on: boolean): void { this.#on = on; if (!on) this.#tip.hidden = true; }

  /** What the owner of `el` says of it now; "" for nothing. */
  said(el: HTMLElement, text: string): void {
    if (text) el.dataset.status = text; else delete el.dataset.status;
    if (el === this.#over && (!this.#tip.hidden || !this.#waiting)) this.#show();
  }

  /** An icon has gone from the bar. */
  gone(el: Element | null): void { if (el && el === this.#over) this.hide(); }

  hide(): void {
    clearTimeout(this.#timer);
    this.#timer = 0;
    this.#over = null;
    this.#tip.hidden = true;
  }

  get #waiting(): boolean { return this.#timer !== 0; }

  #show(): void {
    this.#timer = 0;
    const el = this.#over;
    const text = el?.dataset.status ?? (el?.classList.contains("icon") && this.#root.classList.contains("no-bar-names") ? el.querySelector("span")?.textContent : "") ?? "";
    this.#tip.hidden = !this.#on || !text || !el?.isConnected || this.#root.querySelector(".menu") !== null;
    if (this.#tip.hidden || !el) return;
    this.#tip.textContent = text;
    // Over the middle of what it is about, and within the desktop.
    const k = this.#scale(), at = el.getBoundingClientRect(), all = this.#root.getBoundingClientRect(), width = this.#tip.offsetWidth;
    const middle = (at.left + at.width / 2 - all.left) / k;
    this.#tip.style.left = `${Math.max(4, Math.min(middle - width / 2, this.#root.clientWidth - width - 4))}px`;
  }
}
