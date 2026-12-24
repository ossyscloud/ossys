// Style the page's own script sets, kept within the Content-Security-Policy (packages/desktop/policy.ts: `style-src
// 'self'`, so no inline <style> element and no style attribute from markup). Style set from script by the CSSOM and by
// constructed style sheets is not the policy's to stop, and what is here uses only those: injected markup gains nothing.

/** Adopts a constructed style sheet of `css` into `root` (a document or a shadow root), before those it has. */
export function adoptSheet(root: Document | ShadowRoot, css: string): CSSStyleSheet {
  // (A sheet is adopted only by the document it was made for: a frame's is made by the frame's own constructor. And a
  // frame's document is no instance of this window's Document.)
  const view = (root.nodeType === Node.DOCUMENT_NODE ? root as Document : (root as ShadowRoot).ownerDocument).defaultView ?? window;
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(css);
  root.adoptedStyleSheets = [sheet, ...root.adoptedStyleSheets];
  return sheet;
}

/** Takes an adopted sheet back. */
export function dropSheet(root: Document | ShadowRoot, sheet: CSSStyleSheet): void {
  root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
}

/**
 * Stands in for a <style> element a library makes (xterm.js makes three for each terminal): its text becomes a
 * constructed sheet adopted by the document or shadow root it is in, for as long as it is there, in place of an inline
 * style sheet the policy refuses. It shows nothing itself.
 */
class SheetElement extends HTMLElement {
  #text = "";
  #sheet: CSSStyleSheet | null = null;
  #root: Document | ShadowRoot | null = null;
  override get textContent(): string { return this.#text; }
  override set textContent(text: string | null) {
    this.#text = text ?? "";
    this.#sheet?.replaceSync(this.#text);
  }
  connectedCallback(): void {
    const root = this.getRootNode();
    if (!(root instanceof Document || root instanceof ShadowRoot)) return;
    this.#root = root;
    this.#sheet = adoptSheet(root, this.#text);
  }
  disconnectedCallback(): void {
    if (this.#root && this.#sheet) dropSheet(this.#root, this.#sheet);
    this.#root = this.#sheet = null;
  }
}

let defined = false;
/**
 * Runs `make` (a library's code that builds its elements, such as xterm.js's `open`) with the page's document making a
 * SheetElement wherever it is asked for a <style>. Only for the length of the call: anything else made then is made as
 * ever.
 */
export function withSheetsForStyles<T>(make: () => T): T {
  if (!defined) { customElements.define("ossys-sheet", SheetElement); defined = true; }
  const own = Object.getOwnPropertyDescriptor(document, "createElement");
  document.createElement = function (this: Document, name: string, options?: ElementCreationOptions) {
    return name.toLowerCase() === "style" ? new SheetElement() : Document.prototype.createElement.call(this, name, options);
  } as Document["createElement"];
  try { return make(); } finally {
    if (own) Object.defineProperty(document, "createElement", own); else delete (document as { createElement?: unknown }).createElement;
  }
}

let routed = false;
/**
 * A library's `setAttribute("style", ...)` on an element of the page (xterm.js colours a cell of 24-bit colour so) is
 * made by the CSSOM instead, which sets the same attribute: the policy refuses a style attribute only from markup or from
 * setAttribute, and an attribute the page's own script sets is no injection. Every other attribute, and every element of
 * another document (Browse's frame), is as ever.
 */
export function routeStyleAttributes(): void {
  if (routed) return;
  routed = true;
  const set = Element.prototype.setAttribute;
  HTMLElement.prototype.setAttribute = function (this: HTMLElement, name: string, value: string) {
    if (name.length === 5 && name.toLowerCase() === "style") { this.style.cssText = value; return; }
    set.call(this, name, value);
  };
}
