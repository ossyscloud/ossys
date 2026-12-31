// Whether the text of a field was all typed (was-pasted, desktop 0.44): what was pasted or dropped in may be somebody else's
// words, and Angus reads no file named in it (ADR 0171).

/** What was last said of each window's fields: a program may set its toolbar again with the text the user left in it. */
const said = new WeakMap<HTMLElement, Map<string, string>>();

/** The kinds of change that are the user's own typing (or take text away, or bring back what was there and was judged then). */
const TYPED = /^(insertText|insertCompositionText|insertFromComposition|insertLineBreak|insertReplacementText|delete.*|history.*)$/;

/**
 * Whether a change of a field put in something not typed. An on-screen keyboard's offer of what is on the clipboard comes
 * as typed text, all at once: so a piece that comes in one and has a "/" within it counts as pasted, since that is what a
 * path has and nobody types two characters at a time.
 */
export function putIn(event: { isTrusted: boolean; inputType: string; data: string | null }): boolean {
  return !event.isTrusted || !TYPED.test(event.inputType) || ((event.data?.length ?? 0) > 1 && event.data!.includes("/"));
}

/** Watches a field: `tell` is told when what is in it comes to hold pasted text, and when it no longer does (it was emptied). What it gives is called once the program has put other text there. */
export function notePasted(input: HTMLInputElement | HTMLTextAreaElement, win: HTMLElement | undefined, tell: (pasted: boolean) => void): () => void {
  const name = input.dataset.name ?? "";
  let kept = win && said.get(win);
  if (win && !kept) said.set(win, (kept = new Map<string, string>()));
  let pasted = kept?.has(name) === true && kept.get(name) === input.value && input.value !== "";
  if (kept?.has(name) && !pasted) { kept.delete(name); tell(false); }
  // (Before the "input" its owner hears of the text by. A paste the desktop makes itself is a command, which says so by the event it began with.)
  let pasting = false;
  input.addEventListener("paste", () => { pasting = true; setTimeout(() => { pasting = false; }, 0); });
  input.addEventListener("input", (event) => {
    const now = input.value !== "" && (pasted || pasting || putIn(event as InputEvent));
    if (now) kept?.set(name, input.value); else kept?.delete(name);
    if (now !== pasted) { pasted = now; tell(now); }
  });
  return () => { kept?.delete(name); if (pasted) { pasted = false; tell(false); } };
}
