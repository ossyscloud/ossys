// How the page builds what it shows: by DOM calls, never from markup. Under Trusted Types (ADR 0142,
// docs/ref/desktop.md) a string given to `innerHTML` and its like is refused, so nothing here or in the files that use
// this takes one: an element is made, given its class and attributes, and filled with elements and text.

/**
 * An element with its class, its attributes and what it holds (elements, or strings as text). A piece made of many
 * elements that is wanted often (a window's furniture, a sprite's image) is made once so and copied with `cloneNode`.
 */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", attributes: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const name in attributes) el.setAttribute(name, attributes[name]!);
  for (const child of children) if (child !== "") el.append(child);
  return el;
}
