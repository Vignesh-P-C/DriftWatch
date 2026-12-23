import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "./overlap.js";
import { SymbolGraph, addSymbol } from "../graph/types.js";

let c: string;
let o: string;
function w(root: string, rel: string, content: string) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}
beforeEach(() => {
  c = mkdtempSync(join(tmpdir(), "dw-dd-c-"));
  o = mkdtempSync(join(tmpdir(), "dw-dd-o-"));
});
afterEach(() => {
  rmSync(c, { recursive: true, force: true });
  rmSync(o, { recursive: true, force: true });
});

function sym(graph: SymbolGraph, file: string, kind: "function" | "class" | "method", start = 1) {
  addSymbol(graph, { name: "foo", kind, filePath: join(c, file), startLine: start, endLine: start + 2 });
}

describe("candidate dedupe", () => {
  it("reports a symbol once when the same file/name appears twice in the graph (overloads)", () => {
    const g: SymbolGraph = new Map();
    sym(g, "a.ts", "function", 1);
    sym(g, "a.ts", "function", 10);
    w(o, "x.ts", "foo();\n");
    expect(detectConflicts(g, new Map(), c, o)).toHaveLength(1);
  });

  it("reports an unknown-bound usage once per changed file when two files change the same name", () => {
    // Policy: recall over precision. An unresolved call may target either
    // changed symbol, so it is reported once for each (file, name), never twice for the same one.
    const g: SymbolGraph = new Map();
    sym(g, "a.ts", "function");
    sym(g, "b.ts", "function");
    sym(g, "b.ts", "function", 20);
    w(o, "x.ts", "foo();\n");
    const res = detectConflicts(g, new Map(), c, o);
    expect(res.map((r) => r.changedAt.filePath).sort()).toEqual([join(c, "a.ts"), join(c, "b.ts")]);
  });

  it("does not merge distinct usages on different lines", () => {
    const g: SymbolGraph = new Map();
    sym(g, "a.ts", "function");
    w(o, "x.ts", "foo();\nfoo();\n");
    expect(detectConflicts(g, new Map(), c, o)).toHaveLength(2);
  });

  it("keeps A->B and B->A candidates separate", () => {
    const g: SymbolGraph = new Map();
    sym(g, "a.ts", "function");
    w(o, "x.ts", "foo();\n");
    w(c, "y.ts", "foo();\n");
    const res = detectConflicts(g, g, c, o);
    expect(res.map((r) => r.changedIn).sort()).toEqual(["A", "B"]);
  });
});

describe("new ns.Foo() through detectConflicts", () => {
  function cls(file: string) {
    const g: SymbolGraph = new Map();
    addSymbol(g, { name: "Foo", kind: "class", filePath: join(c, file), startLine: 1, endLine: 3 });
    return g;
  }
  it("keeps it for a relative namespace import of the changed file", () => {
    w(o, "src/a.ts", `import * as ns from "./lib/util";\nnew ns.Foo();\n`);
    expect(detectConflicts(cls("src/lib/util.ts"), new Map(), c, o)).toHaveLength(1);
  });
  it("drops it for a relative namespace import of a different file", () => {
    w(o, "src/a.ts", `import * as ns from "./lib/other";\nnew ns.Foo();\n`);
    expect(detectConflicts(cls("src/lib/util.ts"), new Map(), c, o)).toEqual([]);
  });
  it("drops it for a package namespace import", () => {
    w(o, "src/a.ts", `import * as ns from "lib";\nnew ns.Foo();\n`);
    expect(detectConflicts(cls("src/lib/util.ts"), new Map(), c, o)).toEqual([]);
  });
  it("keeps a deep unknown receiver", () => {
    w(o, "src/a.ts", `declare const a: any;\nnew a.b.Foo();\n`);
    expect(detectConflicts(cls("src/lib/util.ts"), new Map(), c, o)).toHaveLength(1);
  });
});
