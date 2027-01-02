import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { findPythonUsagesInFile } from "./usages.js";
import { createPyClassIndex } from "./classes.js";
import type { UsageLocation } from "../graph/usage.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dw-py-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function run(files: Record<string, string>, names: string[] = ["foo"], entry = "main.py"): UsageLocation[] {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c, "utf8");
  }
  return findPythonUsagesInFile(join(dir, entry), names, dir, createPyClassIndex());
}
const find = (code: string, names?: string[]) => run({ "main.py": code }, names);
const kinds = (code: string, names?: string[]) => find(code, names).map((u) => `${u.line}:${u.binding?.kind}`);
const lines = (code: string, names?: string[]) => find(code, names).map((u) => u.line);

describe("call sites", () => {
  it("finds direct, member, constructor and decorator call sites", () => {
    const u = find(`foo()\nobj.foo()\n@foo\ndef a(): pass\n@foo(1)\ndef b(): pass\n@m.foo\ndef c(): pass\n`);
    expect(u.map((x) => [x.line, x.style])).toEqual([[1, "direct"], [2, "member"], [3, "direct"], [5, "direct"], [7, "member"]]);
  });
  it("a class construction is a direct call", () => {
    expect(find(`Foo()\n`, ["Foo"])[0].style).toBe("direct");
  });
  it("references that are not calls are not call sites", () => {
    expect(lines(`import functools\nfunctools.partial(foo)\n__all__ = ["foo"]\ngetattr(m, "foo")\nx = [foo]\nbar(foo)\ny = foo\n`)).toEqual([]);
  });
  it("a call nested inside an argument list is found once", () => {
    expect(lines(`bar(foo(foo(1)))\n`)).toEqual([1, 1]);
  });
  it("empty name list yields nothing", () => {
    expect(find(`foo()\n`, [])).toEqual([]);
  });
});

describe("direct binding", () => {
  it("unbound name is unknown", () => expect(kinds(`foo()\n`)).toEqual(["1:unknown"]));
  it("top-level def/class/lambda is local", () => {
    expect(kinds(`def foo(): pass\nfoo()\n`)).toEqual(["2:local"]);
    expect(kinds(`class foo: pass\nfoo()\n`)).toEqual(["2:local"]);
    expect(kinds(`foo = lambda: 1\nfoo()\n`)).toEqual(["2:local"]);
  });
  it("top-level assignment of a non-callable is ambiguous: unknown (keep)", () => {
    expect(kinds(`foo = make()\nfoo()\n`)).toEqual(["2:unknown"]);
  });
  it("params shadow", () => expect(kinds(`def f(foo): foo()\n`)).toEqual(["1:local"]));
  it("defaults, typed params, *args and **kw shadow", () => {
    expect(kinds(`def f(a, foo=1): foo()\n`)).toEqual(["1:local"]);
    expect(kinds(`def f(foo: int): foo()\n`)).toEqual(["1:local"]);
    expect(kinds(`def f(*foo): foo()\n`)).toEqual(["1:local"]);
    expect(kinds(`def f(**foo): foo()\n`)).toEqual(["1:local"]);
  });
  it("a default value does not hide the called name", () => {
    expect(kinds(`def f(a=foo()): pass\n`)).toEqual(["1:unknown"]);
  });
  it("local assignment, augmented assignment, for, with, except, walrus, del shadow", () => {
    for (const body of ["foo = 1", "foo += 1", "for foo in z: pass", "with a as foo: pass", "try:\n        pass\n    except E as foo:\n        pass", "(foo := g())", "del foo", "for a, (b, foo) in z: pass", "with a as (b, foo): pass"]) {
      expect(kinds(`def f():\n    ${body}\n    foo()\n`.replace(/\n    foo\(\)\n$/, "\n    foo()\n")), body).toEqual([`${body.split("\n").length + 2}:local`]);
    }
  });
  it("comprehension targets shadow only inside the comprehension", () => {
    expect(kinds(`def f():\n    return [foo() for foo in z]\n`)).toEqual(["2:local"]);
    expect(kinds(`def f():\n    [x for foo in z]\n    foo()\n`)).toEqual(["3:unknown"]);
  });
  it("the first iterable of a comprehension is evaluated outside it", () => {
    expect(kinds(`[x for foo in foo()]\n`)).toEqual(["1:unknown"]);
  });
  it("walrus inside a comprehension binds in the enclosing function", () => {
    expect(kinds(`def f():\n    [(foo := g()) for _ in z]\n    foo()\n`)).toEqual(["3:local"]);
  });
  it("lambda params shadow only inside the lambda", () => {
    expect(kinds(`g = lambda foo: foo()\nfoo()\n`)).toEqual(["1:local", "2:unknown"]);
  });
  it("nested def params and nested defs shadow", () => {
    expect(kinds(`def f():\n    def g(foo):\n        foo()\n    foo()\n`)).toEqual(["3:local", "4:unknown"]);
    expect(kinds(`def f():\n    def foo(): pass\n    foo()\n`)).toEqual(["3:local"]);
  });
  it("closures see enclosing function locals", () => {
    expect(kinds(`def f(foo):\n    def g():\n        foo()\n`)).toEqual(["3:local"]);
  });
  it("a name only assigned in a sibling function does not leak", () => {
    expect(kinds(`def f():\n    foo = 1\ndef g():\n    foo()\n`)).toEqual(["4:unknown"]);
  });
  it("global makes assignments refer to the module", () => {
    expect(kinds(`def f():\n    global foo\n    foo = 1\n    foo()\n`)).toEqual(["4:unknown"]);
  });
  it("global declared elsewhere makes a module-level def ambiguous", () => {
    expect(kinds(`def foo(): pass\ndef g():\n    global foo\n    foo = other\nfoo()\n`)).toEqual(["5:unknown"]);
  });
  it("nonlocal skips the declaring scope", () => {
    expect(kinds(`def f():\n    foo = 1\n    def g():\n        nonlocal foo\n        foo = 2\n        foo()\n`)).toEqual(["6:local"]);
  });
  it("class-body names are NOT visible inside methods", () => {
    expect(kinds(`class A:\n    def foo(self): pass\n    def bar(self):\n        foo()\n`)).toEqual(["4:unknown"]);
  });
  it("class-body names ARE visible in the class body itself", () => {
    expect(kinds(`class A:\n    def foo(self): pass\n    x = foo(1)\n`)).toEqual(["3:local"]);
  });
  it("a class-level def does not hide a module import used in a method", () => {
    const u = run({ "main.py": `from m import foo\nclass A:\n    def foo(self): pass\n    def bar(self):\n        foo()\n`, "m.py": "def foo(): pass\n" });
    expect(u.map((x) => x.binding?.kind)).toEqual(["module"]);
  });
  it("decorators of a method are evaluated in the class body", () => {
    expect(kinds(`class A:\n    def foo(f): return f\n    @foo\n    def bar(self): pass\n`)).toEqual(["3:local"]);
  });
  it("match-statement captures are ambiguous, not shadowing", () => {
    expect(kinds(`def f(v):\n    match v:\n        case [foo]:\n            foo()\n`)).toEqual(["4:unknown"]);
  });
});

describe("imports", () => {
  const M = { "m.py": "def foo(): pass\n", "pkg/__init__.py": "", "pkg/sub.py": "def foo(): pass\n" };
  it("from m import foo resolves to the module files", () => {
    const u = run({ ...M, "main.py": `from m import foo\nfoo()\n` });
    expect(u[0].binding).toEqual({ kind: "module", files: ["m.py"] });
  });
  it("stdlib import is a package", () => {
    expect(run({ "main.py": `from os import foo\nfoo()\n` })[0].binding).toEqual({ kind: "package" });
  });
  it("unresolvable import stays unknown", () => {
    expect(run({ "main.py": `from nowhere import foo\nfoo()\n` })[0].binding?.kind).toBe("unknown");
  });
  it("aliased import reports the imported name", () => {
    const u = run({ ...M, "main.py": `from m import foo as f\nf()\n` });
    expect(u.map((x) => [x.name, x.binding?.kind, x.line])).toEqual([["foo", "module", 2]]);
  });
  it("an alias of another name is not a usage of foo", () => {
    expect(run({ ...M, "main.py": `from m import bar as foo\nfoo()\n` })).toEqual([]);
  });
  it("aliased name locally shadowed is not a usage", () => {
    expect(run({ ...M, "main.py": `from m import foo as f\ndef g(f):\n    f()\n` })).toEqual([]);
  });
  it("import m as x; x.foo() is a member usage on a module binding", () => {
    const u = run({ ...M, "main.py": `import m as x\nx.foo()\n` });
    expect(u[0]).toMatchObject({ name: "foo", style: "member", receiver: "x", binding: { kind: "module", files: ["m.py"] } });
  });
  it("import a.b.c attribute chain resolves through the import", () => {
    const u = run({ "a/__init__.py": "", "a/b/__init__.py": "", "a/b/c.py": "def foo(): pass\n", "main.py": `import a.b.c\na.b.c.foo()\n` });
    expect(u[0].binding?.kind).toBe("module");
    expect((u[0].binding as { files: string[] }).files).toContain("a/b/c.py");
    expect(u[0].py?.form).toBe("chain");
  });
  it("package chains stay packages", () => {
    expect(run({ "main.py": `import os\nos.path.foo()\n` })[0].binding).toEqual({ kind: "package" });
  });
  it("function-local imports bind in that scope", () => {
    const u = run({ ...M, "main.py": `def f():\n    from m import foo\n    foo()\ndef g():\n    foo()\n` });
    expect(u.map((x) => `${x.line}:${x.binding?.kind}`)).toEqual(["3:module", "5:unknown"]);
  });
  it("a function-local import shadows a module-level one", () => {
    const u = run({ ...M, "main.py": `from os import foo\ndef f():\n    from m import foo\n    foo()\n` });
    expect(u[0].binding?.kind).toBe("module");
  });
  it("a local variable shadows an import (like TS)", () => {
    expect(run({ ...M, "main.py": `from m import foo\ndef f():\n    foo = 1\n    foo()\n` })[0].binding?.kind).toBe("local");
  });
  it("try/except ImportError alternates are ambiguous: unknown (keep)", () => {
    const u = run({ ...M, "main.py": `try:\n    from m import foo\nexcept ImportError:\n    def foo(): pass\nfoo()\n` });
    expect(u[0].binding?.kind).toBe("unknown");
  });
  it("try/except with two imports keeps the module alternative", () => {
    const u = run({ ...M, "main.py": `try:\n    from m import foo\nexcept ImportError:\n    from pkg.sub import foo\nfoo()\n` });
    expect(u[0].binding).toEqual({ kind: "module", files: ["m.py", "pkg/sub.py"] });
  });
  it("conditional import with a package alternative keeps the module alternative", () => {
    const u = run({ ...M, "main.py": `if X:\n    from os import foo\nelse:\n    from m import foo\nfoo()\n` });
    expect(u[0].binding?.kind).toBe("module");
  });
  it("star import leaves the name unknown (keep)", () => {
    expect(run({ ...M, "main.py": `from m import *\nfoo()\n` })[0].binding?.kind).toBe("unknown");
  });
  it("relative imports resolve", () => {
    const u = run({ "pkg/__init__.py": "", "pkg/m.py": "def foo(): pass\n", "pkg/main.py": `from .m import foo\nfoo()\n` }, ["foo"], "pkg/main.py");
    expect(u[0].binding).toEqual({ kind: "module", files: ["pkg/m.py"] });
  });
  it("from pkg import module; module.foo()", () => {
    const u = run({ ...M, "main.py": `from pkg import sub\nsub.foo()\n` });
    expect(u[0].binding?.kind).toBe("module");
  });
});

describe("member receivers", () => {
  it("self / cls inside methods", () => {
    const u = find(`class A:\n    def m(self):\n        self.foo()\n    @classmethod\n    def c(cls):\n        cls.foo()\n    @staticmethod\n    def s(self):\n        self.foo()\n`);
    expect(u.map((x) => [x.line, x.py?.form, x.py?.enclosingClass])).toEqual([[3, "self", "A"], [6, "cls", "A"], [9, "other", undefined]]);
  });
  it("self in a closure refers to the method's class; a nested own self does not", () => {
    const u = find(`class A:\n    def m(self):\n        def inner():\n            self.foo()\n        def own(self):\n            self.foo()\n`);
    expect(u.map((x) => [x.line, x.py?.form, x.py?.enclosingClass])).toEqual([[4, "self", "A"], [6, "other", undefined]]);
  });
  it("nested classes use their own name", () => {
    const u = find(`class A:\n    class B:\n        def m(self):\n            self.foo()\n`);
    expect(u[0].py).toMatchObject({ form: "self", enclosingClass: "B" });
  });
  it("a reassigned self is not trusted", () => {
    expect(find(`class A:\n    def m(self):\n        self = other\n        self.foo()\n`)[0].py?.form).toBe("other");
  });
  it("super() and super(A, self)", () => {
    const u = find(`class A(B):\n    def m(self):\n        super().foo()\n        super(A, self).foo()\n`);
    expect(u.map((x) => [x.py?.form, x.py?.enclosingClass, x.style])).toEqual([["super", "A", "member"], ["super", "A", "member"]]);
  });
  it("x = Cls() then x.foo()", () => {
    const u = find(`def f():\n    x = Cls()\n    x.foo()\n`);
    expect(u[0].py).toMatchObject({ form: "instance", className: "Cls" });
    expect(u[0].binding?.kind).toBe("local");
  });
  it("Cls().foo() and mod.Cls().foo()", () => {
    const u = find(`Cls().foo()\nimport m\nm.Cls().foo()\n`);
    expect(u.map((x) => x.py?.className)).toEqual(["Cls", "Cls"]);
  });
  it("Cls.foo() static/class method call", () => {
    expect(find(`class Cls:\n    pass\nCls.foo()\n`)[0].py).toMatchObject({ form: "instance", className: "Cls" });
  });
  it("annotations: plain, Optional, union, string, dotted", () => {
    const code = `def f(a: Cls, b: Optional[Cls], c: Cls | None, d: "Cls", e: Union[A, B], g: m.Cls, h: "Optional[Cls]"):\n    a.foo(); b.foo(); c.foo(); d.foo(); e.foo(); g.foo(); h.foo()\n`;
    const u = find(code);
    expect(u.map((x) => x.py?.typeNames)).toEqual([["Cls"], ["Cls"], ["Cls"], ["Cls"], ["A", "B"], ["Cls"], ["Cls"]]);
    expect(u.every((x) => x.py?.form === "annotated")).toBe(true);
  });
  it("local variable annotation", () => {
    expect(find(`def f():\n    x: Cls = make()\n    x.foo()\n`)[0].py?.typeNames).toEqual(["Cls"]);
  });
  it("library and builtin types are external: binding package", () => {
    const u = run({ "main.py": `from os import PathLike\ndef f(a: str, b: PathLike, c: List[int]):\n    a.foo(); b.foo(); c.foo()\n` });
    expect(u.map((x) => x.binding?.kind)).toEqual(["package", "package", "package"]);
  });
  it("typing.Any gives no evidence", () => {
    const u = run({ "main.py": `from typing import Any\ndef f(a: Any):\n    a.foo()\n` });
    expect(u[0].py?.form).toBe("other");
  });
  it("conflicting evidence unions, an unknown assignment removes the evidence", () => {
    expect(find(`def f(a: A):\n    a = B()\n    a.foo()\n`)[0].py?.typeNames).toEqual(["A", "B"]);
    expect(find(`def f(a: A):\n    a = get()\n    a.foo()\n`)[0].py?.form).toBe("other");
  });
  it("isinstance narrowing disables inference", () => {
    expect(find(`def f(a: A):\n    if isinstance(a, M):\n        a.foo()\n`)[0].py?.form).toBe("other");
  });
  it("self.attr typed by assignment in a method, DI param annotation, class-level annotation", () => {
    const code = `class A:\n    r: Cls\n    def __init__(self, dep: Dep):\n        self.a = Cls()\n        self.d = dep\n    def m(self):\n        self.a.foo()\n        self.d.foo()\n        self.r.foo()\n`;
    const u = find(code);
    expect(u.map((x) => x.py?.typeNames)).toEqual([["Cls"], ["Dep"], ["Cls"]]);
    expect(u[0].py?.enclosingClass).toBe("A");
  });
  it("self.attr with an unknown assignment or no evidence is not typed", () => {
    const u = find(`class A:\n    def __init__(self):\n        self.a = Cls()\n    def m(self):\n        self.a = make()\n        self.a.foo()\n        self.zzz.foo()\n`);
    expect(u.map((x) => x.py?.form)).toEqual(["chain", "chain"]);
  });
  it("self.attr inherited from a base in the same file", () => {
    const u = find(`class B:\n    def __init__(self):\n        self.a = Cls()\nclass A(B):\n    def m(self):\n        self.a.foo()\n`);
    expect(u[0].py?.typeNames).toEqual(["Cls"]);
  });
  it("call results, subscripts and unknown receivers are chain (origin unknowable)", () => {
    const u = find(`make().foo()\nx[0].foo()\nunknown.foo()\n`);
    expect(u.map((x) => x.py?.form)).toEqual(["chain", "chain", "chain"]);
  });
  it("receiver is the leftmost identifier", () => {
    expect(find(`a.b.c.foo()\n`)[0].receiver).toBe("a");
  });
  it("receiver whose class comes from a package is a package binding", () => {
    const u = run({ "main.py": `import subprocess\ns = subprocess.Popen()\ns.foo()\nsubprocess.Popen().foo()\n` });
    expect(u.map((x) => x.binding?.kind)).toEqual(["package", "package"]);
  });
});

describe("robustness", () => {
  it("syntax errors do not throw and still find calls", () => {
    expect(lines(`foo()\ndef f(:\n    pass\nx = (\nfoo()\n`).length).toBeGreaterThanOrEqual(1);
  });
  it("CRLF files", () => {
    expect(lines(`def f(foo):\r\n    foo()\r\n\r\nfoo()\r\n`)).toEqual([2, 4]);
    expect(kinds(`def f(foo):\r\n    foo()\r\n\r\nfoo()\r\n`)).toEqual(["2:local", "4:unknown"]);
  });
  it("files larger than 40KB", () => {
    const pad = Array.from({ length: 4000 }, (_, i) => `x${i} = ${i}`).join("\n");
    expect(pad.length).toBeGreaterThan(40_000);
    expect(lines(`${pad}\nfoo()\n`)).toEqual([4001]);
  });
  it("unicode identifiers and strings", () => {
    expect(lines(`s = "héllo ✓"\nfoo()\n`)).toEqual([2]);
  });
  it("indexes the file's classes when an index is given", () => {
    const f = join(dir, "main.py");
    writeFileSync(f, `class A(B): pass\n`);
    const idx = createPyClassIndex();
    findPythonUsagesInFile(f, ["foo"], dir, idx);
    expect(idx.classes.has("A")).toBe(true);
  });
  it("a 4000-call file is analysed in under 3s", () => {
    const body = Array.from({ length: 4000 }, (_, i) => `    foo(${i})\n    obj.foo(${i})`).join("\n");
    const code = `from m import foo\nclass C:\n    def m(self, obj):\n${body}\n` + Array.from({ length: 2000 }, () => `foo()`).join("\n");
    const t = Date.now();
    const u = run({ "m.py": "def foo(): pass\n", "main.py": code });
    expect(u.length).toBe(10000);
    expect(Date.now() - t).toBeLessThan(3000);
  });
});
