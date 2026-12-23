import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "./overlap.js";
import { SymbolGraph, addSymbol } from "../graph/types.js";

let changedRoot: string;
let otherRoot: string;

function write(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function graphOf(relPath: string, name: string): SymbolGraph {
  const graph: SymbolGraph = new Map();
  addSymbol(graph, { name, kind: "function", filePath: join(changedRoot, relPath), startLine: 1, endLine: 1 });
  return graph;
}

const run = (g: SymbolGraph) => detectConflicts(g, new Map(), changedRoot, otherRoot);

beforeEach(() => {
  changedRoot = mkdtempSync(join(tmpdir(), "dw-rc-"));
  otherRoot = mkdtempSync(join(tmpdir(), "dw-ro-"));
});
afterEach(() => {
  rmSync(changedRoot, { recursive: true, force: true });
  rmSync(otherRoot, { recursive: true, force: true });
});

describe("barrel / re-export imports are kept", () => {
  it("keeps ./lib/index.js when the barrel (in the using worktree) re-exports by name", () => {
    write(changedRoot, "src/lib/foo.ts", "export function foo() {}\n");
    write(otherRoot, "src/lib/index.ts", `export { foo } from "./foo";\n`);
    write(otherRoot, "src/a.ts", `import { foo } from "./lib/index.js";\nfoo();\n`);
    expect(run(graphOf("src/lib/foo.ts", "foo"))).toHaveLength(1);
  });

  it("keeps ./lib when the barrel does export * from", () => {
    write(changedRoot, "src/lib/foo.ts", "export function foo() {}\n");
    write(otherRoot, "src/lib/index.ts", `export * from "./foo";\n`);
    write(otherRoot, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(graphOf("src/lib/foo.ts", "foo"))).toHaveLength(1);
  });

  it("keeps a barrel that exists only in the changed worktree", () => {
    write(changedRoot, "src/lib/foo.ts", "export function foo() {}\n");
    write(changedRoot, "src/lib/index.ts", `export * from "./foo";\n`);
    write(otherRoot, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(graphOf("src/lib/foo.ts", "foo"))).toHaveLength(1);
  });

  it("keeps an index import whose file cannot be found (unknown)", () => {
    write(changedRoot, "src/lib/util.ts", "export function foo() {}\n");
    write(otherRoot, "src/caller.ts", `import { foo } from "./lib/index.js";\nfoo();\n`);
    expect(run(graphOf("src/lib/util.ts", "foo"))).toHaveLength(1);
  });

  it("keeps a namespace member call through a barrel", () => {
    write(changedRoot, "src/lib/foo.ts", "export function foo() {}\n");
    write(otherRoot, "src/lib/index.ts", `export * from "./foo";\n`);
    write(otherRoot, "src/a.ts", `import * as ns from "./lib/index";\nns.foo();\n`);
    expect(run(graphOf("src/lib/foo.ts", "foo"))).toHaveLength(1);
  });

  it("still drops an index file that is not a barrel and is a different file", () => {
    write(changedRoot, "src/lib/foo.ts", "export function foo() {}\n");
    write(otherRoot, "src/lib/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/a.ts", `import { foo } from "./lib";\nfoo();\n`);
    expect(run(graphOf("src/lib/foo.ts", "foo"))).toEqual([]);
  });
});

describe("specifier normalization", () => {
  it("resolves a trailing-slash directory import", () => {
    write(changedRoot, "src/lib/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/a.ts", `import { foo } from "./lib/";\nfoo();\n`);
    expect(run(graphOf("src/lib/index.ts", "foo"))).toHaveLength(1);
  });

  it('resolves "." to the sibling index file', () => {
    write(changedRoot, "src/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/a.ts", `import { foo } from ".";\nfoo();\n`);
    expect(run(graphOf("src/index.ts", "foo"))).toHaveLength(1);
  });

  it('resolves "." at the repository root', () => {
    write(changedRoot, "index.ts", "export function foo() {}\n");
    write(otherRoot, "x.ts", `import { foo } from ".";\nfoo();\n`);
    expect(run(graphOf("index.ts", "foo"))).toHaveLength(1);
  });

  it('resolves ".." to the parent index file', () => {
    write(changedRoot, "src/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/sub/a.ts", `import { foo } from "..";\nfoo();\n`);
    expect(run(graphOf("src/index.ts", "foo"))).toHaveLength(1);
  });

  it('resolves "../" to the parent index file', () => {
    write(changedRoot, "src/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/sub/a.ts", `import { foo } from "../";\nfoo();\n`);
    expect(run(graphOf("src/index.ts", "foo"))).toHaveLength(1);
  });

  it('still drops "." when the sibling index is a different non-barrel file', () => {
    write(changedRoot, "src/util.ts", "export function foo() {}\n");
    write(otherRoot, "src/index.ts", "export function foo() {}\n");
    write(otherRoot, "src/a.ts", `import { foo } from ".";\nfoo();\n`);
    expect(run(graphOf("src/util.ts", "foo"))).toEqual([]);
  });
});
