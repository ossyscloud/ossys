// The page's half of HostFS: the user's own files, as the browser gives them to the page.
//
// What comes in (a drop, a paste, a chooser) is a set of references (File objects) the page numbers and hands
// to HostFS's worker over a port of their own; HostFS has each set at /host/dropped/<n> (not listed: reached by
// that path alone), and the page then tells the Wimp, which tells the program, its paths. Nothing is read here.
// What goes out comes back from HostFS as a Blob to save as a download, at once if the Wimp says the user just
// acted, otherwise after asking; a PDF closed in /host/print (lpr's) is printed the same way, by the browser's
// own print of a frame holding it. A host folder (Chromium's showDirectoryPicker) is no longer connected here: it is
// chosen to be mounted where the user says (Configure ▸ Storage), and kept by the page's storage (storage.ts), which
// a chooser for "mount" asks.
import { safeName, type FromHostFs, type HostEntry, type ToHostFs } from "@ossys/abi";

/** What HostFS's page half needs of the desktop: a box that asks (its button pressed is the user's own gesture), and the Wimp. */
export interface HostUi {
  ask(title: string, message: string, go: string, then: () => void): void;
  chosen(owner: number, paths: string[]): void;
  /** A message, when something could not be done. */
  say(message: string): void;
  /** A host folder chosen to be mounted (within a gesture): its number and name, or null (cancelled, or no chooser here). */
  mountFolder(writable: boolean): Promise<{ id: string; name: string } | null>;
  /** Every host folder the browser wants allowed again, asked (within a gesture). */
  allowFolders(): void;
}

/** How long a download waits for the Wimp's word before the page asks anyway. */
const WORD_MS = 5000;
/** How long a frame printed stays (with its PDF): past any print dialog left open a while. */
const PRINT_KEEP_MS = 10 * 60_000;
const sizeOf = (blob: Blob) => blob.size < 1024 ? `${blob.size} bytes` : blob.size < 1024 ** 2 ? `${(blob.size / 1024).toFixed(1)} KB` : `${(blob.size / 1024 ** 2).toFixed(1)} MB`;
const activeNow = () => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true;

/**
 * Everything under a dropped or pasted item, as entries of a set: walked here (Firefox has no handles to hand over), but
 * only names and File references. `unnamed` takes the folders holding something the browser gives no name for (a name
 * that is not UTF-8, on the computer): left out, since its entry stands for the folder it is in, and a walk into it
 * would never end.
 */
async function walk(entry: FileSystemEntry, into: HostEntry[], unnamed: string[], at = ""): Promise<void> {
  if (entry.name === "" && at) { unnamed.push(at); return; }
  const path = at ? `${at}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((done, fail) => (entry as FileSystemFileEntry).file(done, fail)).catch(() => null);
    if (file) into.push({ path, file });
    return;
  }
  into.push({ path, file: null });
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (;;) {
    const some = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail)).catch(() => []);
    if (some.length === 0) break;
    for (const e of some) await walk(e, into, unnamed, path);
  }
}

export class HostFiles {
  #port: MessagePort | null = null;
  readonly #ui: HostUi;
  /** Every set handed over, kept to hand to HostFS again if it is loaded afresh (references only). */
  readonly #sets = new Map<number, HostEntry[]>();
  #next = 1;
  /** Downloads (and jobs to print) waiting for the other half: the Blob from HostFS, or the Wimp's word on asking. */
  readonly #blobs = new Map<number, { name: string; blob: Blob; print: boolean; timer: ReturnType<typeof setTimeout> }>();
  readonly #words = new Map<number, boolean>();
  /** Files asked for to be dragged out (`readOut`), by token. */
  readonly #reads = new Map<number, (blob: Blob | null) => void>();
  #readToken = 0;

  constructor(ui: HostUi) { this.#ui = ui; }

  /** HostFS's worker has started (again): a new port, to which everything handed over before is handed again. */
  attach(port: MessagePort): void {
    this.#port?.close();
    this.#port = port;
    // (Files asked of the HostFS that went are not coming.)
    for (const done of this.#reads.values()) done(null);
    this.#reads.clear();
    port.onmessage = (e: MessageEvent<FromHostFs>) => this.#heard(e.data);
    for (const [n, entries] of this.#sets) this.#post({ op: "add", n, entries });
  }

  #post(m: ToHostFs): void { this.#port?.postMessage(m); }

  /** A set brought in: handed to HostFS, and its paths (each thing at its top) given back. */
  bring(entries: HostEntry[]): string[] {
    if (entries.length === 0) return [];
    const n = this.#next++;
    this.#sets.set(n, entries);
    this.#post({ op: "add", n, entries });
    const tops = [...new Set(entries.map((e) => safeName(e.path.split("/").filter(Boolean)[0] ?? "")))];
    return tops.map((t) => `/host/dropped/${n}/${t}`);
  }

  /**
   * What a drop or a paste carries, as entries. The items must be asked for while the event is being handled
   * (the browser empties them after), so this is called at once; the walk through folders comes after.
   */
  grab(data: DataTransfer): Promise<HostEntry[]> {
    const entries = [...data.items].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry?.() ?? null);
    const files = [...data.files];
    return (async () => {
      const out: HostEntry[] = [];
      const unnamed: string[] = [];
      if (entries.length > 0 && entries.every((e) => e)) for (const e of entries) await walk(e!, out, unnamed);
      else for (const f of files) out.push({ path: f.name, file: f });
      if (unnamed.length) {
        const where = [...new Set(unnamed)];
        const one = unnamed.length === 1;
        this.#ui.say(`${one ? "One item was" : `${unnamed.length} items were`} left out. The browser cannot read ${one ? "its name, which is" : "their names, which are"} not UTF-8 on your computer, so ${one ? "it" : "they"} cannot be named here. ${one ? "It is in the folder" : "They are in the folders"}:\n\n${where.slice(0, 8).join("\n")}${where.length > 8 ? `\nand ${where.length - 8} more` : ""}`);
      }
      return out;
    })();
  }

  /** A program asked for the user to choose something of theirs (choose-from-host): at once within the user's gesture, else asked first. */
  choose(owner: number, what: string, gesture: boolean): void {
    const go = () => this.#pick(owner, what);
    if (gesture && activeNow()) return go();
    const words = what === "files" ? ["choose files from your computer", "Choose files..."]
      : what === "folder" ? ["choose a folder from your computer", "Choose a folder..."]
      : what === "allow-folders" ? ["use its host folders again", "Allow..."]
      : ["choose a host folder to mount", "Choose a folder..."];
    this.#ui.ask("Your computer", `A program asks to ${words[0]}.`, words[1]!, go);
  }

  /** Opens the browser's own chooser (within a gesture). */
  #pick(owner: number, what: string): void {
    if (what === "files" || what === "folder") {
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = true;
      if (what === "folder") input.webkitdirectory = true;
      input.hidden = true;
      input.dataset.hostChooser = what;
      input.addEventListener("change", () => {
        const entries = [...(input.files ?? [])].map((f) => ({ path: f.webkitRelativePath || f.name, file: f as Blob }));
        input.remove();
        const paths = this.bring(entries);
        if (paths.length) this.#ui.chosen(owner, paths);
      }, { once: true });
      input.addEventListener("cancel", () => input.remove(), { once: true });
      document.body.append(input);
      input.click();
      return;
    }
    if (what === "allow-folders") return this.#ui.allowFolders();
    // A host folder to be mounted: kept by the page's storage, which says its number; the program says where.
    void this.#ui.mountFolder(what === "mount-write").then((f) => { if (f) this.#ui.chosen(owner, [`folder:${f.id}:${f.name}`]); });
  }

  #heard(m: FromHostFs): void {
    if (m.op === "disconnected") return;
    if (m.op === "read-out") { this.#reads.get(m.token)?.(m.blob); this.#reads.delete(m.token); return; }
    const print = m.op === "print";
    const word = this.#words.get(m.token);
    if (word !== undefined) { this.#words.delete(m.token); return this.#out(m.name, m.blob, print, word); }
    // (The Wimp's word comes another way: wait for it, a while.)
    this.#blobs.set(m.token, { name: m.name, blob: m.blob, print, timer: setTimeout(() => {
      const b = this.#blobs.get(m.token);
      this.#blobs.delete(m.token);
      if (b) this.#out(b.name, b.blob, b.print, false);
    }, WORD_MS) });
  }

  /** A file of OSSys's whole, for a drag out to the computer: null if it is not a regular file of `most` bytes or fewer, or HostFS is not there. */
  readOut(path: string, most: number): Promise<Blob | null> {
    if (!this.#port) return Promise.resolve(null);
    const token = ++this.#readToken;
    this.#post({ op: "read-out", token, path, most });
    return new Promise((done) => this.#reads.set(token, done));
  }

  /** The Wimp's word on a download: whether it may go at once. */
  download(token: number, gesture: boolean): void {
    const b = this.#blobs.get(token);
    if (!b) { this.#words.set(token, gesture); return; }
    clearTimeout(b.timer);
    this.#blobs.delete(token);
    this.#out(b.name, b.blob, b.print, gesture);
  }

  #out(name: string, blob: Blob, print: boolean, gesture: boolean): void {
    if (print) this.#print(name, blob, gesture);
    else this.#save(name, blob, gesture);
  }

  /**
   * A PDF to print. In Chromium it is put in a frame of its own, out of sight, whose window is asked to print once it
   * has loaded: the browser's own print dialog for the document (its PDF viewer is of the page's origin). Firefox's
   * pdf.js is not (a frame's print() is refused), so there the PDF opens in a tab of its own, which the user prints.
   * At once if the Wimp says the user just acted on the program (and for a tab, the browser's own activation is still
   * fresh); otherwise a box asks first, naming the document, and its button is the gesture. A frame stays a few
   * minutes, past its dialog, then goes.
   */
  #print(name: string, blob: Blob, gesture: boolean): void {
    const tab = /\bFirefox\//.test(navigator.userAgent);
    const go = () => {
      const url = URL.createObjectURL(blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" }));
      setTimeout(() => URL.revokeObjectURL(url), PRINT_KEEP_MS);
      if (tab) {
        if (!window.open(url, "_blank")) this.#ui.say(`${name} could not be opened to print: the browser refused a new tab.`);
        return;
      }
      const frame = document.createElement("iframe");
      frame.title = `Printing ${name}`;
      frame.dataset.print = name;
      // (Not display: none, nor zero-sized: a PDF viewer that is not laid out prints nothing in Chromium.)
      frame.style.cssText = "position: fixed; right: 0; bottom: 0; width: 1px; height: 1px; border: 0; opacity: 0; pointer-events: none;";
      const hook = (window as unknown as { __ossysPrint?: (frame: HTMLIFrameElement, name: string) => void }).__ossysPrint;
      if (!hook) frame.addEventListener("load", () => {
        // (The viewer is ready for print() a moment after its frame's load.)
        setTimeout(() => {
          try {
            frame.contentWindow?.focus();
            frame.contentWindow?.print();
          } catch {
            this.#ui.say(`${name} could not be printed here.`);
          }
        }, 100);
      }, { once: true });
      frame.src = url;
      document.body.append(frame);
      setTimeout(() => frame.remove(), PRINT_KEEP_MS);
      // (A test hook stands in for the dialog, which no test can answer: headless Chromium has no PDF viewer, so no load.)
      if (hook) hook(frame, name);
    };
    if (gesture && (!tab || activeNow())) return go();
    const where = tab ? "\n\nIt opens in a tab of its own, to be printed from there." : "";
    this.#ui.ask("Print", `A program asks to print:\n\n${name} (${sizeOf(blob)})${where}`, "Print...", go);
  }

  #save(name: string, blob: Blob, gesture: boolean): void {
    const go = () => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.hidden = true;
      document.body.append(a);
      a.click();
      a.remove();
      // (Long enough for the browser to have taken it.)
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    };
    if (gesture) return go();
    this.#ui.ask("Download", `A program offers a file to save on your computer:\n\n${name} (${sizeOf(blob)})`, "Download", go);
  }
}
