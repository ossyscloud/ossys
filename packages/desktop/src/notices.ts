// Notifications on the page (desktop 0.36.0, ADR 0101): what programs send with the Wimp's notify, shown as a small
// box in a corner of the desktop that goes by itself, or, while the tab is hidden and the user has allowed it
// (Configure's tick, desktop.notifications), as the browser's own notification. The page keeps the last HISTORY of the
// session's, listed by Notifications... on the OSSys menu (the Wimp passes on the unstored option system.notifications).
// Copyright (c) 2026, the OSSys authors. BSD-3-Clause.

/**
 * One notification, as the Wimp sends it: its texts are plain text, and are only ever shown as text. `program`: the
 * sender's program as the kernel recorded it, only for one a grant covers (ADR 0115); `system`: a module, or such a
 * program of the system image's (the Wimp 0.42.5), shown marked so, so that a program that names itself after a system
 * task ("/tmp/!Storage/!Run" is "Storage") is seen for what it is, unmarked.
 */
export interface Notice { from: string; summary: string; body: string; urgency: number; timeout: number; program?: string; system?: boolean }

/** Who sent it, as shown: always a name; the system's marked so; any other program's with where it is. */
export function senderOf(n: Notice): string {
  const name = n.from || "(unknown program)";
  return n.system ? `OSSys: ${name}` : n.program ? `${name}, ${n.program}` : name;
}

/** At most so many boxes at once; more wait their turn, at most WAITING of them (the oldest waiting go first). */
const SHOWN = 3;
const WAITING = 8;
/** How long a box stays when its sender left it to the desktop: a low one less, a critical one until it is clicked. */
const STAY_MS = [4000, 6000, 0];
/** How many past notifications the list keeps (this session's only: never stored). */
const HISTORY = 50;
/** How long a box takes to fade (none where motion is reduced: the style sheet says so). */
const FADE_MS = 250;
/** The browser's notifications (the tab hidden) from one sender: at most so many a minute, the rest only in the list. */
const OS_PER_MINUTE = 3;

export class Notices {
  readonly #root: HTMLElement;
  #corner: HTMLElement | null = null;
  readonly #waiting: Notice[] = [];
  /** The session's notifications, oldest first, and when each came. */
  readonly #past: { n: Notice; at: Date }[] = [];
  #listed: HTMLElement | null = null;
  /** Whether the user has allowed the browser's notifications (Configure's tick). */
  allowed = false;
  /** When each sender's last browser notifications were made (ms), for OS_PER_MINUTE. */
  readonly #sent = new Map<string, number[]>();

  constructor(root: HTMLElement) {
    this.#root = root;
    // (A box's time starts when it can be seen: one put up while the tab was hidden waits for it to come back.)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || !this.#corner) return;
      for (const box of this.#corner.querySelectorAll<HTMLElement>(".notice[data-stay]")) this.#time(box);
    });
  }

  show(n: Notice): void {
    if (this.#past.push({ n, at: new Date() }) > HISTORY) this.#past.shift();
    if (this.#listed?.isConnected) this.#fill();
    if (document.visibilityState === "hidden" && this.allowed && typeof Notification === "function" && Notification.permission === "granted") {
      // Tagged by sender, so that one sender's replaces its last rather than piling up in the system's centre; and at most
      // OS_PER_MINUTE a minute from one (a loop of notify-send, a job failing each minute): the rest are in the list only.
      // A sender is its program as the kernel found it, or a module; every program the kernel did not name is one sender,
      // since its name is its own to change (ADR 0115).
      const key = n.program ? `program:${n.program}` : n.system ? `system:${n.from}` : "unnamed", now = Date.now();
      const recent = (this.#sent.get(key) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= OS_PER_MINUTE) { this.#sent.set(key, recent); return; }
      try {
        const shown = new Notification(n.summary, { body: `${n.body}${n.body ? "\n" : ""}(${senderOf(n)})`, tag: `ossys ${key}`, silent: n.urgency === 0, requireInteraction: n.urgency === 2 });
        // A click brings OSSys's tab forward.
        shown.onclick = () => { window.focus(); shown.close(); };
        recent.push(now);
        this.#sent.set(key, recent);
        return;
      } catch { /* (Where the page may not make one itself, a box as when the tab is in view.) */ }
    }
    if ((this.#corner?.childElementCount ?? 0) >= SHOWN) {
      if (this.#waiting.push(n) > WAITING) this.#waiting.shift();
      return;
    }
    this.#box(n);
  }

  /** The list of this session's notifications, newest first, with Clear and Close (Escape closes it too); again closes it. */
  list(): void {
    if (this.#listed?.isConnected) { this.#listed.remove(); this.#listed = null; return; }
    const panel = document.createElement("div");
    panel.id = "notice-history";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Notifications");
    panel.tabIndex = -1;
    const heading = document.createElement("div");
    heading.className = "switch-heading";
    heading.textContent = "Notifications";
    const rows = document.createElement("div");
    rows.className = "notice-rows";
    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const button = (label: string, act: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", (event) => { event.stopPropagation(); act(); });
      return b;
    };
    const close = () => { panel.remove(); this.#listed = null; };
    buttons.append(button("Clear", () => { this.#past.length = 0; this.#fill(); }), button("Close", close));
    panel.append(heading, rows, buttons);
    panel.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } });
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    this.#root.append(panel);
    this.#listed = panel;
    this.#fill();
    panel.focus({ preventScroll: true });
  }

  #fill(): void {
    const rows = this.#listed?.querySelector(".notice-rows");
    if (!rows) return;
    rows.replaceChildren();
    if (this.#past.length === 0) {
      const none = document.createElement("p");
      none.className = "notice-none";
      none.textContent = "No notifications this session.";
      rows.append(none);
      return;
    }
    for (const { n, at } of [...this.#past].reverse()) {
      const row = document.createElement("div");
      row.className = "notice-row";
      if (n.urgency === 2) row.classList.add("critical");
      const summary = document.createElement("b");
      summary.textContent = n.summary;
      const when = document.createElement("small");
      when.textContent = `${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${senderOf(n)}`;
      if (n.system) row.classList.add("system");
      row.append(summary);
      if (n.body) { const body = document.createElement("p"); body.textContent = n.body; row.append(body); }
      row.append(when);
      rows.append(row);
    }
  }

  #box(n: Notice): void {
    if (!this.#corner?.isConnected) {
      this.#corner = document.createElement("div");
      this.#corner.id = "notices";
      this.#root.append(this.#corner);
    }
    const box = document.createElement("div");
    box.className = "notice";
    box.setAttribute("role", n.urgency === 2 ? "alert" : "status");
    if (n.urgency === 2) box.classList.add("critical");
    const summary = document.createElement("b");
    summary.textContent = n.summary;
    box.append(summary);
    if (n.body) {
      const body = document.createElement("p");
      body.textContent = n.body;
      box.append(body);
    }
    if (n.system) box.classList.add("system");
    const from = document.createElement("small");
    from.textContent = senderOf(n);
    box.append(from);
    // A click puts it away; it never takes the keyboard (a press on it leaves the focus where it was).
    box.addEventListener("mousedown", (event) => event.preventDefault());
    box.addEventListener("click", (event) => { event.stopPropagation(); this.#close(box); });
    const stay = n.timeout || STAY_MS[n.urgency] || 0;
    if (stay) box.dataset.stay = String(stay);
    this.#corner.append(box);
    // (A critical one has no time: it stays until it is clicked.)
    if (stay && document.visibilityState === "visible") this.#time(box);
  }

  #time(box: HTMLElement): void {
    const stay = Number(box.dataset.stay);
    delete box.dataset.stay;
    setTimeout(() => this.#close(box), stay);
  }

  #close(box: HTMLElement): void {
    if (box.classList.contains("going")) return;
    box.classList.add("going");
    const gone = () => {
      if (!box.isConnected) return;
      box.remove();
      const next = this.#waiting.shift();
      if (next) this.#box(next);
    };
    box.addEventListener("transitionend", gone, { once: true });
    // (Where nothing moves there is no transition to end.)
    setTimeout(gone, FADE_MS + 50);
  }
}
