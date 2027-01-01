import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "../detector/overlap.js";
import { addSymbol, CodeSymbol, SymbolGraph } from "../graph/types.js";

let root: string, a: string, b: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dw-pye2e-"));
  a = join(root, "a"); b = join(root, "b");
  mkdirSync(a); mkdirSync(b);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(dir: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}
function graph(...syms: Array<Omit<CodeSymbol, "filePath"> & { file: string }>): SymbolGraph {
  const g: SymbolGraph = new Map();
  for (const { file, ...s } of syms) addSymbol(g, { ...s, filePath: join(a, file) });
  return g;
}
const lines = (cs: ReturnType<typeof detectConflicts>, file: string) =>
  cs.filter((c) => c.usageLocation.filePath === join(b, file)).map((c) => c.usageLocation.line).sort((x, y) => x - y);

const SERVICE = `def compute(x):\n    return x\n\nclass Repo:\n    def save(self):\n        pass\n\nclass SubRepo(Repo):\n    pass\n\nclass Cache:\n    def save(self):\n        pass\n`;

describe("python end to end", () => {
  it("function change: reports exactly the real call sites", () => {
    write(a, { "service.py": SERVICE });
    write(b, {
      "service.py": SERVICE,
      "other.py": "def compute(x): return 1\n",
      "use.py": [
        "import os",
        "from service import compute",
        "from other import compute as other_compute",
        "import service",
        "import other",
        "",
        "compute(1)", // 7 keep
        "other_compute(2)", // 8 drop (different function)
        "service.compute(3)", // 9 keep
        "other.compute(4)", // 10 drop
        "os.compute(5)", // 11 drop (stdlib)
        "def f(compute):", // 12
        "    compute(6)", // 13 drop (shadowed)
        "x = [compute(i) for i in range(3)]", // 14 keep
      ].join("\n") + "\n",
    });
    const cs = detectConflicts(graph({ name: "compute", kind: "function", startLine: 1, endLine: 2, file: "service.py" }), new Map(), a, b);
    expect(lines(cs, "use.py")).toEqual([7, 9, 14]);
    expect(cs.every((c) => c.changedIn === "A" && c.usedIn === "B" && c.symbolName === "compute")).toBe(true);
    expect(cs.find((c) => c.usageLocation.line === 7)!.changedAt).toEqual({ filePath: join(a, "service.py"), startLine: 1, endLine: 2 });
  });

  it("method change: related receivers kept, unrelated dropped, unknown kept", () => {
    write(a, { "service.py": SERVICE });
    write(b, {
      "service.py": SERVICE,
      "use.py": [
        "from service import Repo, SubRepo, Cache",
        "",
        "class Child(SubRepo):",
        "    def go(self):",
        "        self.save()", // 5 keep
        "        super().save()", // 6 keep
        "",
        "class Stranger:",
        "    def go(self):",
        "        self.save()", // 10 drop
        "",
        "def handle(r: Repo, c: Cache, u, o: 'Repo | None' = None):",
        "    r.save()", // 13 keep
        "    c.save()", // 14 drop
        "    u.save()", // 15 keep (unknown)
        "    o.save()", // 16 keep
        "    Cache().save()", // 17 drop
        "    SubRepo().save()", // 18 keep
        "    save()", // 19 drop (not a member call)
      ].join("\n") + "\n",
    });
    const cs = detectConflicts(graph({ name: "save", kind: "method", className: "Repo", startLine: 5, endLine: 6, file: "service.py" }), new Map(), a, b);
    expect(lines(cs, "use.py")).toEqual([5, 6, 13, 15, 16, 18]);
  });

  it("changes in B are reported against usages in A (both directions)", () => {
    write(a, { "m.py": "def foo(): pass\n", "u.py": "from m import foo\nfoo()\n" });
    write(b, { "m.py": "def foo(): pass\n", "u.py": "from m import foo\nfoo()\n" });
    const gB: SymbolGraph = new Map();
    addSymbol(gB, { name: "foo", kind: "function", filePath: join(b, "m.py"), startLine: 1, endLine: 1 });
    const cs = detectConflicts(new Map(), gB, a, b);
    expect(cs.map((c) => [c.changedIn, c.usedIn, c.usageLocation.filePath, c.usageLocation.line])).toEqual([["B", "A", join(a, "u.py"), 2]]);
  });

  it("a .py usage never matches a .ts symbol and vice versa", () => {
    write(a, { "lib.ts": "export function foo() {}\n", "lib.py": "def foo(): pass\n" });
    write(b, { "use.py": "foo()\n", "use.ts": "foo();\n" });
    const tsOnly = detectConflicts(graph({ name: "foo", kind: "function", startLine: 1, endLine: 1, file: "lib.ts" }), new Map(), a, b);
    expect(tsOnly.map((c) => c.usageLocation.filePath)).toEqual([join(b, "use.ts")]);
    const pyOnly = detectConflicts(graph({ name: "foo", kind: "function", startLine: 1, endLine: 1, file: "lib.py" }), new Map(), a, b);
    expect(pyOnly.map((c) => c.usageLocation.filePath)).toEqual([join(b, "use.py")]);
  });

  it("symbols in both languages share one graph entry", () => {
    write(a, { "lib.ts": "export function foo() {}\n", "lib.py": "def foo(): pass\n" });
    write(b, { "use.py": "from lib import foo\nfoo()\n", "use.ts": "import { foo } from './lib';\nfoo();\n" });
    const cs = detectConflicts(
      graph(
        { name: "foo", kind: "function", startLine: 1, endLine: 1, file: "lib.ts" },
        { name: "foo", kind: "function", startLine: 1, endLine: 1, file: "lib.py" }
      ),
      new Map(), a, b
    );
    expect(cs.map((c) => [c.changedAt.filePath.slice(-6), c.usageLocation.filePath.slice(-6)]).sort()).toEqual([["lib.py", "use.py"], ["lib.ts", "use.ts"]]);
  });

  it("package-internal re-exports, relative imports and function-local imports", () => {
    write(a, { "pkg/__init__.py": "from .impl import compute\n", "pkg/impl.py": "def compute(): pass\n" });
    write(b, {
      "pkg/__init__.py": "from .impl import compute\n",
      "pkg/impl.py": "def compute(): pass\n",
      "pkg/other.py": "def compute(): pass\n",
      "app.py": "from pkg import compute\ncompute()\n",
      "pkg/rel.py": "from .impl import compute\nfrom .other import compute as oc\ndef f():\n    from .other import compute\n    compute()\ncompute()\noc()\n",
    });
    const cs = detectConflicts(graph({ name: "compute", kind: "function", startLine: 1, endLine: 1, file: "pkg/impl.py" }), new Map(), a, b);
    expect(lines(cs, "app.py")).toEqual([2]);
    expect(lines(cs, "pkg/rel.py")).toEqual([6]);
  });

  it("broken and huge files do not abort the scan", () => {
    write(a, { "m.py": "def foo(): pass\n" });
    write(b, { "bad.py": "def (:\n  foo(\n", "good.py": "foo()\n", "big.py": Array.from({ length: 6000 }, (_, i) => `v${i} = ${i}`).join("\r\n") + "\r\nfoo()\r\n" });
    const cs = detectConflicts(graph({ name: "foo", kind: "function", startLine: 1, endLine: 1, file: "m.py" }), new Map(), a, b);
    expect(lines(cs, "good.py")).toEqual([1]);
    expect(lines(cs, "big.py")).toEqual([6001]);
  });
});
