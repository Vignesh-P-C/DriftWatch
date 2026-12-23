import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "./overlap.js";
import { CodeSymbol, SymbolGraph, addSymbol } from "../graph/types.js";

let changedRoot: string; // worktree where the symbol changed
let otherRoot: string; // worktree that uses it

function write(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function graphOf(root: string, relPath: string, name: string, kind: CodeSymbol["kind"]): SymbolGraph {
  const graph: SymbolGraph = new Map();
  addSymbol(graph, { name, kind, filePath: join(root, relPath), startLine: 1, endLine: 3 });
  return graph;
}

/** Candidates for "symbol changed in A, used in B". */
function run(graph: SymbolGraph) {
  return detectConflicts(graph, new Map(), changedRoot, otherRoot);
}

beforeEach(() => {
  changedRoot = mkdtempSync(join(tmpdir(), "dw-changed-"));
  otherRoot = mkdtempSync(join(tmpdir(), "dw-other-"));
});

afterEach(() => {
  rmSync(changedRoot, { recursive: true, force: true });
  rmSync(otherRoot, { recursive: true, force: true });
});

describe("false positives that must no longer be reported", () => {
  it("ignores a member call to an npm package that shares the changed function's name (watch vs chokidar.watch)", () => {
    write(changedRoot, "src/watcher/index.ts", "export function watch(a: string, b: string) {}\n");
    write(
      otherRoot,
      "src/other.ts",
      `import chokidar from "chokidar";\nchokidar.watch(["x"], { ignoreInitial: true });\n`
    );
    expect(run(graphOf(changedRoot, "src/watcher/index.ts", "watch", "function"))).toEqual([]);
  });

  it("ignores a plain call to a same-named function imported from an npm package", () => {
    write(changedRoot, "src/util.ts", "export function parse(s: string) {}\n");
    write(otherRoot, "src/a.ts", `import { parse } from "some-lib";\nparse("x");\n`);
    expect(run(graphOf(changedRoot, "src/util.ts", "parse", "function"))).toEqual([]);
  });

  it("ignores a call to a same-named function declared locally in a different file", () => {
    write(changedRoot, "src/util.ts", "export function run() {}\n");
    write(otherRoot, "src/util.ts", "export function run() {}\n");
    write(otherRoot, "src/other.ts", "function run() {}\nrun();\n");
    const found = run(graphOf(changedRoot, "src/util.ts", "run", "function"));
    // Only the call inside the same file (src/util.ts) can refer to the changed symbol.
    expect(found.every((c) => c.usageLocation.filePath.endsWith("util.ts"))).toBe(true);
    expect(found.some((c) => c.usageLocation.filePath.endsWith("other.ts"))).toBe(false);
  });

  it("ignores a plain call to a name when only a method of that name changed", () => {
    write(changedRoot, "src/calc.ts", "export class Calc { add(a: number) {} }\n");
    write(otherRoot, "src/a.ts", "function add(a: number) {}\nadd(1);\n");
    expect(run(graphOf(changedRoot, "src/calc.ts", "add", "method"))).toEqual([]);
  });

  it("ignores a method call whose receiver is an npm package import", () => {
    write(changedRoot, "src/calc.ts", "export class Calc { get(a: number) {} }\n");
    write(otherRoot, "src/a.ts", `import axios from "axios";\naxios.get("/x");\n`);
    expect(run(graphOf(changedRoot, "src/calc.ts", "get", "method"))).toEqual([]);
  });

  it("ignores an import of the same name from a different relative file", () => {
    write(changedRoot, "src/util.ts", "export function format(a: number) {}\n");
    write(otherRoot, "src/a.ts", `import { format } from "./other-util.js";\nformat(1);\n`);
    write(otherRoot, "src/other-util.ts", "export function format(a: number) {}\n");
    expect(run(graphOf(changedRoot, "src/util.ts", "format", "function"))).toEqual([]);
  });
});

describe("real conflicts that must still be reported", () => {
  it("reports a direct call imported from the changed file (with a .js specifier)", () => {
    write(changedRoot, "src/graph/sample.ts", "export function add(a: number, b: number, c: number) {}\n");
    write(otherRoot, "src/use.ts", `import { add } from "./graph/sample.js";\nadd(2, 3);\n`);
    const found = run(graphOf(changedRoot, "src/graph/sample.ts", "add", "function"));
    expect(found).toHaveLength(1);
    expect(found[0].usageLocation.line).toBe(2);
  });

  it("reports a namespace-style call (ns.fn()) when the namespace is the changed file", () => {
    write(changedRoot, "src/util.ts", "export function add(a: number) {}\n");
    write(otherRoot, "src/a.ts", `import * as util from "./util.js";\nutil.add(1);\n`);
    expect(run(graphOf(changedRoot, "src/util.ts", "add", "function"))).toHaveLength(1);
  });

  it("reports a call resolved through an index file import", () => {
    write(changedRoot, "src/lib/index.ts", "export function add(a: number) {}\n");
    write(otherRoot, "src/a.ts", `import { add } from "./lib";\nadd(1);\n`);
    expect(run(graphOf(changedRoot, "src/lib/index.ts", "add", "function"))).toHaveLength(1);
  });

  it("reports a same-file call when the changed function is declared in that file", () => {
    write(changedRoot, "src/graph/sample.ts", "function add(a: number, b: number, c: number) {}\n");
    write(otherRoot, "src/graph/sample.ts", "function add(a: number, b: number) {}\nfunction useAdd() { return add(2, 3); }\n");
    expect(run(graphOf(changedRoot, "src/graph/sample.ts", "add", "function"))).toHaveLength(1);
  });

  it("reports a constructor call (new Foo()) for a changed class", () => {
    write(changedRoot, "src/foo.ts", "export class Foo { constructor(a: number, b: number) {} }\n");
    write(otherRoot, "src/a.ts", `import { Foo } from "./foo.js";\nconst f = new Foo(1);\n`);
    expect(run(graphOf(changedRoot, "src/foo.ts", "Foo", "class"))).toHaveLength(1);
  });

  it("reports a method call on an object of unknown type", () => {
    write(changedRoot, "src/calc.ts", "export class Calc { add(a: number, b: number) {} }\n");
    write(otherRoot, "src/a.ts", "function f(c: any) { return c.add(1); }\n");
    expect(run(graphOf(changedRoot, "src/calc.ts", "add", "method"))).toHaveLength(1);
  });

  it("keeps a call whose name cannot be resolved (conservative: unknown stays a candidate)", () => {
    write(changedRoot, "src/util.ts", "export function add(a: number) {}\n");
    write(otherRoot, "src/a.ts", "function f() { return add(1); }\n");
    expect(run(graphOf(changedRoot, "src/util.ts", "add", "function"))).toHaveLength(1);
  });
});

describe("aliased imports", () => {
  it("follows `import { add as plus }`: a call to the alias is a usage of `add`", () => {
    write(changedRoot, "src/util.ts", "export function add(a: number) {}\n");
    write(otherRoot, "src/a.ts", `import { add as plus } from "./util.js";\nplus(1);\n`);
    expect(run(graphOf(changedRoot, "src/util.ts", "add", "function"))).toHaveLength(1);
  });
  it("still drops an aliased import from a different file", () => {
    write(changedRoot, "src/util.ts", "export function add(a: number) {}\n");
    write(otherRoot, "src/a.ts", `import { add as plus } from "./other.js";\nplus(1);\n`);
    write(otherRoot, "src/other.ts", "export function add() {}\n");
    expect(run(graphOf(changedRoot, "src/util.ts", "add", "function"))).toEqual([]);
  });
});
