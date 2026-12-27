// Trusted Types (ADR 0142, docs/ref/desktop.md): where the page's policy requires them, a string given to something
// that parses markup or loads script is refused unless a named policy made it. The page has three, each in a file of
// its own here with its reason, and their names are the ones the policy lists (`TRUSTED_TYPES` in ../../policy.ts).
// Everything else the page shows is built by DOM calls, which need none.

/** What a policy does with a string before a sink may have it: return it (changed or not), or throw. */
export interface Rules {
  createHTML?: (text: string) => string;
  createScriptURL?: (text: string) => string;
}

/** The browser's side, which TypeScript's DOM library does not describe yet. */
interface Factory { createPolicy(name: string, rules: Rules): { createHTML(text: string): unknown; createScriptURL(text: string): unknown } }

/**
 * A policy by its name: the browser's, or where a browser has no Trusted Types the rules themselves, so that the same
 * checks are made and plain strings come back (no more than that: nothing is refused there that is not refused here).
 * What it makes is typed as a string, which is what the sinks' types still ask for.
 */
export function policy(name: string, rules: Rules): { html(text: string): string; scriptURL(text: string): string } {
  const factory = (globalThis as { trustedTypes?: Factory }).trustedTypes;
  const made = factory?.createPolicy(name, rules);
  const none = (): string => { throw new TypeError(`the policy ${name} makes no such thing`); };
  return {
    html: (text) => (made ? made.createHTML(text) : (rules.createHTML ?? none)(text)) as string,
    scriptURL: (text) => (made ? made.createScriptURL(text) : (rules.createScriptURL ?? none)(text)) as string,
  };
}
