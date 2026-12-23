import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "./overlap.js";
import { SymbolGraph, addSymbol } from "../graph/types.js";

let c: string, o: string;
const w = (root: string, rel: string, s: string) => { const f = join(root, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); };
beforeEach(() => { c = mkdtempSync(join(tmpdir(), "rv-c-")); o = mkdtempSync(join(tmpdir(), "rv-o-")); });
afterEach(() => { rmSync(c, { recursive: true, force: true }); rmSync(o, { recursive: true, force: true }); });
function g(rel: string, name = "foo", kind: any = "function", start = 1): SymbolGraph {
  const m: SymbolGraph = new Map();
  addSymbol(m, { name, kind, filePath: join(c, rel), startLine: start, endLine: start + 1 });
  return m;
}
const run = (gr: SymbolGraph) => detectConflicts(gr, new Map(), c, o);
const CH = "export function foo() {}\n";

describe("recall repros (each should be 1)", () => {
  it("1 nested require inside function", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `export function t(){ const { foo } = require("./foo"); foo(); }\n`);
    expect(run(g("src/foo.ts"))).toHaveLength(1);
  });
  it("2 nested dynamic import destructure", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `export async function t(){ const { foo } = await import("./foo.js"); foo(); }\n`);
    expect(run(g("src/foo.ts"))).toHaveLength(1);
  });
  it.fails("KNOWN-LIMITATION 3 nested lazy namespace import then member call", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `export async function t(){ const m = await import("./foo.js"); m.foo(); }\n`);
    expect(run(g("src/foo.ts"))).toHaveLength(1);
  });
  it.fails("KNOWN-LIMITATION 4 barrel via import+export {foo}", () => {
    w(c, "src/lib/foo.ts", CH);
    w(o, "src/lib/index.ts", `import { foo } from "./foo";\nexport { foo };\n`);
    w(o, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(g("src/lib/foo.ts"))).toHaveLength(1);
  });
  it("5 export type * barrel", () => {
    w(c, "src/lib/foo.ts", CH);
    w(o, "src/lib/index.ts", `export type * from "./foo";\n`);
    w(o, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(g("src/lib/foo.ts"))).toHaveLength(1);
  });
  it("6 object-pattern default hides foo in block", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `import { foo } from "./foo";\nexport function t(opts: any){ const { a = foo() } = opts;\nfoo(); return a; }\n`);
    // both calls are real usages
    expect(run(g("src/foo.ts")).length).toBeGreaterThanOrEqual(2);
  });
  it("7 object-pattern default in params", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `import { foo } from "./foo";\nexport function t({ a = foo() }: any){ return a; }\n`);
    expect(run(g("src/foo.ts"))).toHaveLength(1);
  });
  it("8 workspace package declared as dep", () => {
    w(c, "packages/core/src/foo.ts", CH);
    w(o, "packages/app/package.json", `{"dependencies":{"@org/core":"workspace:*"}}`);
    w(o, "packages/app/src/a.ts", `import { foo } from "@org/core";\nfoo();\n`);
    expect(run(g("packages/core/src/foo.ts"))).toHaveLength(1);
  });
  it.fails("KNOWN-LIMITATION 9 baseUrl import shadowing a node builtin name (util)", () => {
    w(c, "src/util/index.ts", CH);
    w(o, "package.json", `{}`);
    w(o, "src/a.ts", `import { foo } from "util";\nfoo();\n`);
    expect(run(g("src/util/index.ts"))).toHaveLength(1);
  });
  it.fails("KNOWN-LIMITATION 10 dir with package.json main (no index)", () => {
    w(c, "src/lib/impl.ts", CH);
    w(o, "src/lib/package.json", `{"main":"impl.ts"}`);
    w(o, "src/lib/impl.ts", CH);
    w(o, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(g("src/lib/impl.ts"))).toHaveLength(1);
  });
  it.fails("KNOWN-LIMITATION 11 .mts changed file via .mjs spec (walker skips .mts: informational)", () => {
    w(c, "src/foo.mts", CH);
    w(o, "src/foo.mts", CH);
    w(o, "src/a.ts", `import { foo } from "./foo.mjs";\nfoo();\n`);
    expect(run(g("src/foo.mts"))).toHaveLength(1);
  });
  it("12 same-name methods in one file deduped", () => {
    w(c, "src/k.ts", "class A { foo(){} }\nclass B { foo(){} }\n");
    const m: SymbolGraph = new Map();
    addSymbol(m, { name: "foo", kind: "method", filePath: join(c, "src/k.ts"), startLine: 1, endLine: 1 });
    addSymbol(m, { name: "foo", kind: "method", filePath: join(c, "src/k.ts"), startLine: 2, endLine: 2 });
    w(o, "src/a.ts", `declare const x: any;\nx.foo();\n`);
    expect(run(m)).toHaveLength(2);
  });
  it("13 renamed import (pre-existing)", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `import { foo as f } from "./foo";\nf();\n`);
    expect(run(g("src/foo.ts"))).toHaveLength(1);
  });
  it("14 missing target / .. escape does not throw", () => {
    w(c, "src/foo.ts", CH);
    w(o, "src/a.ts", `import { foo } from "../../../../x";\nfoo();\nimport { foo as q } from "./nope/";\n`);
    expect(() => run(g("src/foo.ts"))).not.toThrow();
  });
});
