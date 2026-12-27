// The policy `ossys-worker`: the addresses of the page's own workers' scripts and of its service worker.
//
// Why it is needed: a worker is started from an address, and there is no other way to start one. The page starts the
// kernel's worker and registers `sw.js`; the kernel's worker starts the modules' and the processes' workers (it has this
// policy too: a worker is held to the policy its script came with).
//
// What it lets through: an address of the page's own origin, and nothing else. Every address given to it is one the
// build wrote (`import url from "./x.ts?worker&url"`) or `/sw.js`; none is made from anything a program, a file or a
// site supplied.
import { policy } from "./make.ts";

const made = policy("ossys-worker", {
  createScriptURL: (text) => {
    const url = new URL(text, location.href);
    if (url.origin !== location.origin) throw new TypeError(`not a script of OSSys's own: ${url.origin}`);
    return url.href;
  },
});

/** The address of one of the page's own scripts, for `new Worker` or `serviceWorker.register`. */
export const ownScript = (url: string): string => made.scriptURL(url);
