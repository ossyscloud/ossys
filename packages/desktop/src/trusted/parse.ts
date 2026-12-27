// The policy `ossys-parse`: markup from outside, parsed into a document of its own to be read, never shown.
//
// Why it is needed: Browse, Git, Mail and the help pages give the desktop HTML, which must be parsed to be cleaned
// (document.ts: a new tree is built from an allow-list, node by node; nothing parsed is ever adopted or serialised).
// Only a parser can read HTML as a browser would, so this cannot become DOM calls.
//
// What it lets through: any text, unchanged, since what is parsed is untrusted by definition and the safety is in where
// it goes: `DOMParser` makes an inert document (no script runs in it, nothing in it is fetched) that no window shows.
// The policy is not exported: the only thing that can be done with it is `parseInert`.
import { policy } from "./make.ts";

const made = policy("ossys-parse", { createHTML: (text) => text });

/** Parses HTML from anywhere into an inert document of its own, for the cleaner to read. */
export const parseInert = (html: string): Document => new DOMParser().parseFromString(made.html(html), "text/html");
