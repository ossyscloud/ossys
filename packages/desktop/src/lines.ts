// A toolbar's field of several lines (desktop 0.45.0, `lines`): three lines high, higher as more is written in it up to a third of
// its window, then scrolling. Set again with the toolbar it stays the very element it was, with its caret and its undo.
import type { FormControl } from "@ossys/kernel";
import { element } from "./dom.ts";
import { notePasted } from "./pasted.ts";

/** What the program last had put in each, and what is to be done once it has put something else there. */
const fields = new WeakMap<HTMLTextAreaElement, () => void>();

export const isLines = (c: FormControl): boolean => c.kind === "field" && c.options.includes("lines");

interface Hears { changed(value: string): void; entered(): void; pasted(is: boolean): void; /** It grew by so many pixels (or shrank): its window is to stay the size it is. */ grew(by: number): void }

/** Its height by what is in it. */
function fit(area: HTMLTextAreaElement, win: HTMLElement, hears: Hears): void {
  if (!area.isConnected || area.offsetHeight === 0) return;
  const had = area.offsetHeight, most = win.offsetHeight / 3, at = area.scrollTop;
  area.style.height = "auto";
  const least = area.offsetHeight, wants = area.scrollHeight + area.offsetHeight - area.clientHeight;
  if (wants > least) area.style.height = `${Math.round(Math.max(least, Math.min(wants, most)))}px`;
  area.scrollTop = at;
  if (area.offsetHeight !== had) hears.grew(area.offsetHeight - had);
}

/** The field for a control: the one the bar has of that name, else a new one. */
export function linesField(c: FormControl, bar: HTMLElement, win: HTMLElement, hears: Hears): HTMLTextAreaElement {
  const had = [...bar.querySelectorAll("textarea")].find((a) => a.dataset.name === c.name);
  if (had) {
    if (!c.options.includes("keep") && had.value !== c.value) { had.value = c.value; fields.get(had)?.(); }
    return had;
  }
  const area = element("textarea", "", { rows: "3", "aria-label": c.label, placeholder: c.label, enterkeyhint: "send" });
  area.dataset.name = c.name;
  area.value = c.value;
  const reset = notePasted(area, win, hears.pasted), fits = () => fit(area, win, hears);
  fields.set(area, () => { reset(); fits(); });
  area.addEventListener("input", () => { hears.changed(area.value); fits(); });
  area.addEventListener("keydown", (e) => {
    // (Not the Return that ends what an input method is composing.)
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) hears.entered();
  });
  new ResizeObserver(fits).observe(win);
  return area;
}
