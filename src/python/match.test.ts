import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createPyClassIndex, indexPythonFile } from "./classes.js";
import { createPyMethodContext, isPythonUsageOfSymbol } from "./match.js";
import { findPythonUsagesInFile } from "./usages.js";
import type { CodeSymbol } from "../graph/types.js";

let root: string, a: string, b: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dw-pym-"));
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

const sym = (name: string, kind: CodeSymbol["kind"], file: string, className?: string): CodeSymbol => ({ name, kind, filePath: file, startLine: 1, endLine: 2, className });

/** Kept usage lines of `use.py` in B for a changed symbol in A. */
function kept(rel: CodeSymbol, usage: string, bFiles: Record<string, string> = {}, aFiles: Record<string, string> = {}): number[] {
  const symbol = { ...rel, filePath: join(a, rel.filePath) };
  write(a, { "m.py": "def foo(): pass\nclass Repo:\n    def run(self): pass\nclass Sub(Repo): pass\nclass Other:\n    def run(self): pass\n", ...aFiles });
  write(b, { "m.py": "def foo(): pass\nclass Repo:\n    def run(self): pass\nclass Sub(Repo): pass\nclass Other:\n    def run(self): pass\n", "use.py": usage, ...bFiles });
  const index = createPyClassIndex();
  indexPythonFile(symbol.filePath, index);
  const usages = findPythonUsagesInFile(join(b, "use.py"), [symbol.name], b, index);
  const ctx = createPyMethodContext(index);
  return usages.filter((u) => isPythonUsageOfSymbol(u, symbol, a, b, ctx)).map((u) => u.line);
}

describe("functions and classes", () => {
  const fn = sym("foo", "function", "m.py");
  it("from changed module: kept; from another module: dropped", () => {
    expect(kept(fn, `from m import foo\nfoo()\n`)).toEqual([2]);
    expect(kept(fn, `from n import foo\nfoo()\n`, { "n.py": "def foo(): pass\n" })).toEqual([]);
  });
  it("a package import is dropped, an unresolvable one kept", () => {
    expect(kept(fn, `from os import foo\nfoo()\n`)).toEqual([]);
    expect(kept(fn, `from nowhere import foo\nfoo()\n`)).toEqual([2]);
  });
  it("a local def in another file is dropped; the same file is kept", () => {
    expect(kept(fn, `def foo(): pass\nfoo()\n`)).toEqual([]);
    expect(kept(sym("foo", "function", "use.py"), `def foo(): pass\nfoo()\n`, {}, { "use.py": "" })).toEqual([2]);
  });
  it("unresolved names are kept", () => expect(kept(fn, `foo()\n`)).toEqual([1]));
  it("aliases key on the imported name", () => {
    expect(kept(fn, `from m import foo as f\nf()\n`)).toEqual([2]);
    expect(kept(fn, `from n import foo as f\nf()\n`, { "n.py": "def foo(): pass\n" })).toEqual([]);
  });
  it("a re-exporting __init__.py is kept", () => {
    expect(kept(fn, `from pkg import foo\nfoo()\n`, { "pkg/__init__.py": "from .impl import foo\n", "pkg/impl.py": "def foo(): pass\n" })).toEqual([2]);
  });
  it("a plain __init__.py without imports is not a re-export", () => {
    expect(kept(fn, `from pkg import foo\nfoo()\n`, { "pkg/__init__.py": "def foo(): pass\n" })).toEqual([]);
  });
  it("module member calls: changed module kept, other module/package dropped", () => {
    expect(kept(fn, `import m\nm.foo()\n`)).toEqual([2]);
    expect(kept(fn, `import n\nn.foo()\n`, { "n.py": "" })).toEqual([]);
    expect(kept(fn, `import os\nos.foo()\n`)).toEqual([]);
    expect(kept(fn, `import m as x\nx.foo()\n`)).toEqual([2]);
  });
  it("instance receivers and self are dropped for functions, unresolved import aliases kept", () => {
    expect(kept(fn, `class K:\n    def m(self):\n        self.foo()\n`)).toEqual([]);
    expect(kept(fn, `x = Cls()\nx.foo()\n`)).toEqual([]);
    expect(kept(fn, `import unknown_mod\nunknown_mod.foo()\n`)).toEqual([2]);
    expect(kept(fn, `unknown.foo()\n`)).toEqual([1]);
  });
  it("chains through call results and attributes keep", () => {
    expect(kept(fn, `make().foo()\nself.x.foo()\n`)).toEqual([1, 2]);
  });
  it("class symbols behave like functions", () => {
    const cls = sym("Repo", "class", "m.py");
    expect(kept(cls, `from m import Repo\nRepo()\n`)).toEqual([2]);
    expect(kept(cls, `from n import Repo\nRepo()\n`, { "n.py": "class Repo: pass\n" })).toEqual([]);
    expect(kept(cls, `import m\nm.Repo()\n`)).toEqual([2]);
  });
  it("import in a try/except ImportError alternate is kept", () => {
    expect(kept(fn, `try:\n    from n import foo\nexcept ImportError:\n    def foo(): pass\nfoo()\n`, { "n.py": "def foo(): pass\n" })).toEqual([5]);
  });
});

describe("methods", () => {
  const run = sym("run", "method", "m.py", "Repo");
  it("only member calls match methods", () => {
    expect(kept(run, `run()\n`)).toEqual([]);
  });
  it("self/cls/super require a related enclosing class", () => {
    const code = `from m import Repo, Sub, Other\nclass A(Repo):\n    def m(self):\n        self.run()\n        super().run()\nclass B(Other):\n    def m(self):\n        self.run()\nclass C(Sub):\n    @classmethod\n    def m(cls):\n        cls.run()\nclass D:\n    def m(self):\n        self.run()\n`;
    expect(kept(run, code)).toEqual([4, 5, 12]);
  });
  it("opaque ancestry keeps", () => {
    expect(kept(run, `class A(make_base()):\n    def m(self):\n        self.run()\n`)).toEqual([3]);
  });
  it("mixin siblings of a descendant are related", () => {
    expect(kept(run, `from m import Repo\nclass Mixin:\n    def m(self):\n        self.run()\nclass Both(Mixin, Repo): pass\n`)).toEqual([4]);
  });
  it("constructed, annotated and typed instances use the class", () => {
    const code = [
      `from m import Repo, Other`,
      `Repo().run()`, // 2 keep
      `Other().run()`, // 3 drop
      `def f(a: Repo, b: Other, c: Unknown, d: "Optional[Repo]", e: Other | None, g: Repo | Other):`, // 4
      `    a.run(); b.run(); c.run(); d.run(); e.run(); g.run()`, // 5: a,c,d,g kept; b,e dropped -> single line
      `x = Other()`,
      `x.run()`, // 7 drop
      `y = Repo()`,
      `y.run()`, // 9 keep
    ].join("\n");
    expect(kept(run, code)).toEqual([2, 5, 5, 5, 5, 9]);
  });
  it("subclass instances are related", () => {
    expect(kept(run, `from m import Sub\nSub().run()\n`)).toEqual([2]);
  });
  it("Protocol / ABC / unknown annotated receivers keep", () => {
    const code = `class P(Protocol):\n    def run(self): ...\nclass Q(ABC): pass\ndef f(a: P, b: Q, c: Mystery, d: Any):\n    a.run(); b.run(); c.run(); d.run()\n`;
    expect(kept(run, code)).toEqual([5, 5, 5, 5]);
  });
  it("package-typed receivers drop", () => {
    expect(kept(run, `import subprocess\np = subprocess.Popen()\np.run()\ndef f(a: str):\n    a.run()\n`)).toEqual([]);
  });
  it("module aliases and unresolved receivers keep", () => {
    expect(kept(run, `import m\nm.run()\nunknown.run()\nmake().run()\nself.a.run()\n`)).toEqual([2, 3, 4, 5]);
  });
  it("self.attr typed by the file drops unrelated classes", () => {
    const code = `from m import Other, Repo\nclass K:\n    def __init__(self):\n        self.o = Other()\n        self.r = Repo()\n    def m(self):\n        self.o.run()\n        self.r.run()\n`;
    expect(kept(run, code)).toEqual([8]);
  });
  it("isinstance narrowing keeps", () => {
    expect(kept(run, `from m import Other\ndef f(a: Other):\n    if isinstance(a, M):\n        a.run()\n`)).toEqual([4]);
  });
  it("without a method context everything but package receivers is kept", () => {
    write(b, { "use.py": `from m import Other\nOther().run()\n` });
    const u = findPythonUsagesInFile(join(b, "use.py"), ["run"], b);
    expect(isPythonUsageOfSymbol(u[0], { ...run, filePath: join(a, "m.py") }, a, b)).toBe(true);
  });
  it("usages without style are kept", () => {
    expect(isPythonUsageOfSymbol({ name: "run", filePath: join(b, "x.py"), line: 1 }, { ...run, filePath: join(a, "m.py") }, a, b)).toBe(true);
  });
});
