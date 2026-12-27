// The policy `ossys-frame`: the empty document a document window's frame starts from.
//
// Why it is needed: the frame is a `srcdoc` one (sandboxed, same origin, no script: document.ts), so that its document
// carries a Content-Security-Policy of its own from the start, before anything is in it. Made empty and filled by DOM
// calls, it would have that policy only once script had added it. That wall stays as it is, and `srcdoc` takes markup.
//
// What it lets through: nothing it is given. Whatever is asked, it makes the one skeleton, a constant of the page's own
// (`documentSrcdoc`), so no text from anywhere else can become a frame's document through it.
import { documentSrcdoc } from "../document.ts";
import { policy } from "./make.ts";

const made = policy("ossys-frame", { createHTML: () => documentSrcdoc() });

/** Gives a document window's frame its empty document. */
export function startDocument(frame: HTMLIFrameElement): void {
  frame.srcdoc = made.html("");
}
