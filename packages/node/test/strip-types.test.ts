// The type stripper (src/loader/strip-types.ts) against Node's own: the same positions, the same text where Node keeps it.
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { stripTypes } from "../src/loader/strip-types.ts";

const cases: Record<string, string> = {
  annotations: 'const a: number = 1;\nlet b: string[] | undefined, c!: Map<string, number[]>;\nfunction f<T extends object = {}>(x: T, y?: number, ...rest: string[]): asserts x is T { return; }\nconst g = async <T,>(x: T): Promise<T> => x;\nconst h = (x: number): number => x * 2;\nconst o = { m(a: string): void {}, n: (q: number) => q, t: true ? 1 : 2 };\n',
  expressions: 'const v = (x as unknown as string).length;\nconst w = { a: 1 } satisfies Record<string, number>;\nconst z = maybe!.value!.x;\nconst m = new Map<string, number>();\nconst r = call<number>(1);\nconst cmp = a < b && c > d;\nconst t = cond ? (x) : (y);\n',
  declarations: 'type A<T> = { a: T } | null;\ninterface B extends C<D> { x: number; y(): void }\ndeclare const q: number;\ndeclare function dd(x: number): void;\nexport type { A };\nexport interface E { z: 1 }\nexport type F = string;\nimport type { G } from "./g";\nimport { type H, i, type J as K } from "./h";\nimport type L from "./l";\nexport { type A as AA, i };\nconsole.log(i);\n',
  classes: 'abstract class P<T> extends Q<T> implements R, S<T> {\n  private x: number = 1;\n  public readonly y?: string;\n  static z: number;\n  declare w: number;\n  [key: string]: any;\n  abstract foo(): void;\n  constructor(a: number, b?: string) { super(); }\n  get v(): number { return 1; }\n  bar<U>(u: U): U;\n  bar(u: any): any { return u; }\n  protected override baz = (n: number): number => n;\n  q!: Foo;\n  async *gen(): AsyncGenerator<number> {}\n}\nexport class X {}\n',
  overloads: 'function f(a: string): string;\nfunction f(a: number): number;\nfunction f(a: any): any { return a; }\nexport default function g(this: Window, a: number): void {}\n',
  tricky: 'const re = /a<b>/g, s = "x as T", t = `${a as number}: ${b}`;\nlabel: for (const k of [1]) { break label; }\nswitch (n) { case 1: { break; } }\nconst fn = function (this: void, a: number) {};\nfor (let i: number = 0; i < 3; i++) {}\nconst { p, q }: { p: number; q: number } = obj;\nconst tern = a ? b : c ? d : e;\nconst arr: Array<{ k: [string, number] }> = [];\ntype Fn = (a: number, b: string) => void;\nlet u: typeof import("x") | keyof Foo | `a${string}`;\n',
};

describe("stripping types", () => {
  for (const [name, src] of Object.entries(cases)) {
    it(name, () => {
      const got = stripTypes(src);
      expect(got).toBe(stripTypeScriptTypes(src, { mode: "strip" }));
      expect(got.length).toBe(src.length);
    });
  }
  it("refuses what cannot be erased, as Node does", () => {
    for (const [src, what] of [["enum E { A }", "enum"], ["namespace N { export const a = 1; }", "namespace"], ["class C { constructor(private x: number) {} }", "parameter property"], ["import a = require('a');", "import equals declaration"]] as const) {
      expect(() => stripTypes(src)).toThrow(`TypeScript ${what} is not supported in strip-only mode`);
    }
  });
});
