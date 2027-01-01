import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractPythonSymbols } from "./symbols.js";
import { extractSymbolsFromFile } from "../graph/builder.js";

let dir: string;
let n = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "dw-pysym-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(src: string): string {
  const f = join(dir, `f${n++}.py`);
  writeFileSync(f, src);
  return f;
}
function sym(src: string) {
  return extractPythonSymbols(write(src)).map(({ filePath: _f, ...rest }) => rest);
}
const byName = (src: string, name: string) => sym(src).filter((s) => s.name === name);

describe("functions", () => {
  it("plain def", () => {
    expect(sym("def foo():\n    return 1\n")).toEqual([{ name: "foo", kind: "function", startLine: 1, endLine: 2 }]);
  });
  it("async def", () => {
    expect(sym("async def foo():\n    await x()\n")).toEqual([{ name: "foo", kind: "function", startLine: 1, endLine: 2 }]);
  });
  it("def nested in a function is a function, not a method", () => {
    const s = sym("def outer():\n    def inner():\n        pass\n    return inner\n");
    expect(s).toEqual([
      { name: "outer", kind: "function", startLine: 1, endLine: 4 },
      { name: "inner", kind: "function", startLine: 2, endLine: 3 },
    ]);
  });
  it("def nested in a method is a function", () => {
    const s = sym("class A:\n    def m(self):\n        def helper():\n            pass\n");
    expect(s.find((x) => x.name === "helper")).toMatchObject({ kind: "function" });
    expect(s.find((x) => x.name === "helper")).not.toHaveProperty("className");
  });
  it("lambdas are not symbols", () => {
    expect(sym("f = lambda x: x + 1\ng = [lambda: 1]\n")).toEqual([]);
  });
  it("signature features: hints, defaults, star args, keyword-only, positional-only", () => {
    const src = "def f(a: int, /, b: str = 'x', *args: int, c: float = 1.0, **kw: dict) -> list[int]:\n    return []\n";
    expect(sym(src)).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 2 }]);
  });
  it("multi-line signature spans all lines", () => {
    const src = "def f(\n    a,\n    b,\n) -> None:\n    pass\n";
    expect(sym(src)).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 5 }]);
  });
  it("unicode identifiers", () => {
    const s = sym("def données(x):\n    pass\n\nclass Ünïcode:\n    def 方法(self):\n        pass\n");
    expect(s.map((x) => [x.name, x.kind])).toEqual([
      ["données", "function"],
      ["Ünïcode", "class"],
      ["方法", "method"],
    ]);
  });
});

describe("classes and methods", () => {
  it("class with methods records className", () => {
    const s = sym("class A:\n    def m(self):\n        pass\n    async def n(self):\n        pass\n");
    expect(s).toEqual([
      { name: "A", kind: "class", startLine: 1, endLine: 5 },
      { name: "m", kind: "method", className: "A", startLine: 2, endLine: 3 },
      { name: "n", kind: "method", className: "A", startLine: 4, endLine: 5 },
    ]);
  });
  it("@staticmethod, @classmethod, @property (and setter) are methods with decorator lines in range", () => {
    const src = [
      "class A:",
      "    @staticmethod",
      "    def s(): pass",
      "    @classmethod",
      "    def c(cls): pass",
      "    @property",
      "    def p(self): return 1",
      "    @p.setter",
      "    def p(self, v): pass",
      "",
    ].join("\n");
    const s = sym(src).filter((x) => x.kind === "method");
    expect(s).toEqual([
      { name: "s", kind: "method", className: "A", startLine: 2, endLine: 3 },
      { name: "c", kind: "method", className: "A", startLine: 4, endLine: 5 },
      { name: "p", kind: "method", className: "A", startLine: 6, endLine: 7 },
      { name: "p", kind: "method", className: "A", startLine: 8, endLine: 9 },
    ]);
  });
  it("nested classes use their own name; methods get the innermost class", () => {
    const src = "class Outer:\n    class Inner:\n        def m(self):\n            pass\n    def o(self):\n        pass\n";
    const s = sym(src);
    expect(s).toContainEqual({ name: "Outer", kind: "class", startLine: 1, endLine: 6 });
    expect(s).toContainEqual({ name: "Inner", kind: "class", startLine: 2, endLine: 4 });
    expect(s).toContainEqual({ name: "m", kind: "method", className: "Inner", startLine: 3, endLine: 4 });
    expect(s).toContainEqual({ name: "o", kind: "method", className: "Outer", startLine: 5, endLine: 6 });
  });
  it("class defined inside a function, with methods", () => {
    const src = "def make():\n    class Local:\n        def m(self):\n            pass\n    return Local\n";
    const s = sym(src);
    expect(s.find((x) => x.name === "Local")).toMatchObject({ kind: "class", startLine: 2, endLine: 4 });
    expect(s.find((x) => x.name === "m")).toMatchObject({ kind: "method", className: "Local" });
    expect(s.find((x) => x.name === "make")).toMatchObject({ kind: "function", endLine: 5 });
  });
  it("same-named methods in two classes keep their own class and range", () => {
    const src = "class A:\n    def run(self):\n        pass\n\nclass B:\n    def run(self):\n        pass\n";
    expect(byName(src, "run")).toEqual([
      { name: "run", kind: "method", className: "A", startLine: 2, endLine: 3 },
      { name: "run", kind: "method", className: "B", startLine: 6, endLine: 7 },
    ]);
  });
  it("class with bases and keyword args", () => {
    expect(sym("class A(B, metaclass=M):\n    pass\n")).toEqual([{ name: "A", kind: "class", startLine: 1, endLine: 2 }]);
  });
  it("method after a class-body statement and after a nested function", () => {
    const src = "class A:\n    x = 1\n    def a(self):\n        def h(): pass\n    def b(self): pass\n";
    expect(sym(src).filter((s) => s.kind === "method").map((s) => [s.name, s.className])).toEqual([
      ["a", "A"],
      ["b", "A"],
    ]);
  });
});

describe("decorators", () => {
  it("decorator lines are part of the range", () => {
    expect(sym("@deco\ndef f():\n    pass\n")).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 3 }]);
  });
  it("multi-line and stacked decorators", () => {
    const src = ["x = 1", "@a", "@b(", "    1,", "    2,", ")", "@c.d", "def f():", "    pass", "y = 2", ""].join("\n");
    expect(sym(src)).toEqual([{ name: "f", kind: "function", startLine: 2, endLine: 9 }]);
  });
  it("decorated class", () => {
    expect(sym("@dataclass\nclass A:\n    x: int = 1\n")).toEqual([{ name: "A", kind: "class", startLine: 1, endLine: 3 }]);
  });
  it("decorated async def", () => {
    expect(sym("@app.get('/')\nasync def h():\n    pass\n")).toEqual([{ name: "h", kind: "function", startLine: 1, endLine: 3 }]);
  });
  it("decorated method inside decorated class", () => {
    const src = "@dc\nclass A:\n    @property\n    def p(self):\n        return 1\n";
    expect(sym(src)).toEqual([
      { name: "A", kind: "class", startLine: 1, endLine: 5 },
      { name: "p", kind: "method", className: "A", startLine: 3, endLine: 5 },
    ]);
  });
  it("a blank line / comment between decorator and def is still inside the range", () => {
    const src = "@deco\n# why\ndef f():\n    pass\n";
    expect(sym(src)).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 4 }]);
  });
});

describe("overloads and conditional definitions", () => {
  it("typing.overload stack yields every signature plus the implementation", () => {
    const src = [
      "from typing import overload",
      "@overload",
      "def f(x: int) -> int: ...",
      "@overload",
      "def f(x: str) -> str: ...",
      "def f(x):",
      "    return x",
      "",
    ].join("\n");
    expect(byName(src, "f")).toEqual([
      { name: "f", kind: "function", startLine: 2, endLine: 3 },
      { name: "f", kind: "function", startLine: 4, endLine: 5 },
      { name: "f", kind: "function", startLine: 6, endLine: 7 },
    ]);
  });
  it("overloaded methods keep className", () => {
    const src = "class A:\n    @overload\n    def m(self, x: int) -> int: ...\n    def m(self, x): return x\n";
    expect(byName(src, "m").map((s) => s.className)).toEqual(["A", "A"]);
  });
  it("if/else definitions: both branches are symbols", () => {
    const src = "if X:\n    def f():\n        return 1\nelse:\n    def f():\n        return 2\n";
    expect(byName(src, "f")).toEqual([
      { name: "f", kind: "function", startLine: 2, endLine: 3 },
      { name: "f", kind: "function", startLine: 5, endLine: 6 },
    ]);
  });
  it("try/except definitions", () => {
    const src = "try:\n    from fast import f\nexcept ImportError:\n    def f():\n        pass\nfinally:\n    def g(): pass\n";
    expect(sym(src).map((s) => [s.name, s.kind])).toEqual([["f", "function"], ["g", "function"]]);
  });
  it("def under if/try/with/for/while inside a class body is still a method of that class", () => {
    const src = [
      "class A:",
      "    if X:",
      "        def a(self): pass",
      "    else:",
      "        def b(self): pass",
      "    try:",
      "        def c(self): pass",
      "    except E:",
      "        pass",
      "    with ctx:",
      "        def d(self): pass",
      "",
    ].join("\n");
    expect(sym(src).filter((s) => s.kind === "method").map((s) => [s.name, s.className])).toEqual([
      ["a", "A"], ["b", "A"], ["c", "A"], ["d", "A"],
    ]);
  });
  it("def under if inside a function is a function", () => {
    const src = "def outer():\n    if X:\n        def inner(): pass\n";
    expect(byName(src, "inner")[0]).toMatchObject({ kind: "function" });
  });
});

describe("text formats and ranges", () => {
  it("CRLF line endings give the same lines as LF", () => {
    const lf = "class A:\n    def m(self):\n        return 1\n\ndef f():\n    pass\n";
    expect(sym(lf.replace(/\n/g, "\r\n"))).toEqual(sym(lf));
  });
  it("tab indentation", () => {
    const src = "class A:\n\tdef m(self):\n\t\tif x:\n\t\t\treturn 1\n\t\treturn 2\n\ndef g():\n\tpass\n";
    expect(sym(src)).toEqual([
      { name: "A", kind: "class", startLine: 1, endLine: 5 },
      { name: "m", kind: "method", className: "A", startLine: 2, endLine: 5 },
      { name: "g", kind: "function", startLine: 7, endLine: 8 },
    ]);
  });
  it("one-line def and one-line class", () => {
    const src = "def f(): return 1\nclass A: pass\nclass B:\n    def m(self): return 2\n";
    expect(sym(src)).toEqual([
      { name: "f", kind: "function", startLine: 1, endLine: 1 },
      { name: "A", kind: "class", startLine: 2, endLine: 2 },
      { name: "B", kind: "class", startLine: 3, endLine: 4 },
      { name: "m", kind: "method", className: "B", startLine: 4, endLine: 4 },
    ]);
  });
  it("def ending at EOF without a trailing newline", () => {
    expect(sym("x = 1\ndef f():\n    return 1")).toEqual([{ name: "f", kind: "function", startLine: 2, endLine: 3 }]);
    expect(sym("def f(): pass")).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 1 }]);
  });
  it("def ending at EOF with a trailing newline does not claim the empty last line", () => {
    expect(sym("def f():\n    return 1\n")[0].endLine).toBe(2);
    expect(sym("def f():\n    return 1\n\n\n")[0].endLine).toBe(2);
  });
  it("trailing comment lines after a def are not part of it", () => {
    expect(sym("def f():\n    pass\n# trailing\n")[0].endLine).toBe(2);
  });
  it("a def with a docstring and a multi-line string body", () => {
    const src = 'def f():\n    """doc\n    more\n    """\n    return \'\'\'a\nb\'\'\'\n\nx = 1\n';
    expect(sym(src)).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 6 }]);
  });
  it("UTF-8 BOM does not break extraction or shift lines", () => {
    expect(sym("\uFEFFdef f():\n    pass\n")).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 2 }]);
  });
  it("lines after a def whose body has unicode text are still correct", () => {
    const src = "def f():\n    s = 'héllo wörld 日本語 😀'\n    return s\n\ndef g():\n    pass\n";
    expect(byName(src, "g")).toEqual([{ name: "g", kind: "function", startLine: 5, endLine: 6 }]);
  });
});

describe("robustness", () => {
  it("empty file", () => {
    expect(sym("")).toEqual([]);
  });
  it("whitespace-only file", () => {
    expect(sym("\n\n   \n")).toEqual([]);
  });
  it("only comments", () => {
    expect(sym("# def fake():\n#     pass\n# class Nope: pass\n")).toEqual([]);
  });
  it("def-looking text inside strings is not a symbol", () => {
    expect(sym('s = """\ndef fake():\n    pass\n"""\n')).toEqual([]);
  });
  it("file larger than 40KB (tree-sitter default buffer is 32KB)", () => {
    const filler = "x_value = 1  # padding so the file is well over 32KB\n".repeat(1000);
    expect(filler.length).toBeGreaterThan(40_000);
    const s = sym(`${filler}\ndef big_decl(a):\n    return a\n`);
    expect(s).toEqual([{ name: "big_decl", kind: "function", startLine: 1002, endLine: 1003 }]);
  });
  it("large file made of many symbols", () => {
    const src = Array.from({ length: 2000 }, (_, i) => `def fn_${i}(a, b):\n    return a + b + ${i}\n`).join("\n");
    expect(src.length).toBeGreaterThan(40_000);
    const s = sym(src);
    expect(s).toHaveLength(2000);
    expect(s[1999]).toMatchObject({ name: "fn_1999", startLine: 5998 });
  });
  it("syntax error does not crash and keeps unrelated symbols", () => {
    const src = "def good_before():\n    pass\n\ndef broken(:\n    pass\n\ndef good_after():\n    return 1\n";
    const names = sym(src).map((s) => s.name);
    expect(names).toContain("good_before");
    expect(names).toContain("good_after");
  });
  it("unterminated constructs do not throw", () => {
    expect(() => sym("def f(\n")).not.toThrow();
    expect(() => sym("class\n")).not.toThrow();
    expect(() => sym("def :\n  pass\n")).not.toThrow();
    expect(() => sym("x = (1,\ndef f(): pass\n")).not.toThrow();
    expect(() => sym('s = """never closed\ndef f(): pass\n')).not.toThrow();
  });
  it("garbage binary-ish content does not throw", () => {
    expect(() => sym("\u0000\u0001\u0002 def\n\t\t))) :::\n")).not.toThrow();
  });
  it("syntax error inside a class keeps the class and its other methods", () => {
    const src = "class A:\n    def ok(self):\n        pass\n    def bad(self):\n        x = = 1\n    def ok2(self):\n        pass\n";
    const s = sym(src);
    expect(s.find((x) => x.name === "A")).toBeDefined();
    expect(s.find((x) => x.name === "ok")).toMatchObject({ kind: "method", className: "A" });
    expect(s.find((x) => x.name === "ok2")).toBeDefined();
  });
  it("Python 2 print statement file does not crash", () => {
    expect(() => sym("print 'hi'\ndef f():\n    print 'x'\n")).not.toThrow();
  });
  it("very deep nesting of functions", () => {
    const depth = 60;
    const lines: string[] = [];
    for (let i = 0; i < depth; i++) lines.push(`${" ".repeat(i)}def f${i}():`);
    lines.push(`${" ".repeat(depth)}return 1`);
    const s = sym(lines.join("\n") + "\n");
    expect(s).toHaveLength(depth);
    expect(s[0]).toMatchObject({ name: "f0", startLine: 1, endLine: depth + 1 });
    expect(s[depth - 1]).toMatchObject({ name: `f${depth - 1}`, startLine: depth, endLine: depth + 1 });
  });
  it("very deep nested expression does not overflow the stack", () => {
    const expr = "(".repeat(300) + "1" + ")".repeat(300);
    expect(() => sym(`x = ${expr}\ndef f(): pass\n`)).not.toThrow();
  });
  it("deeply nested classes", () => {
    const depth = 40;
    const lines: string[] = [];
    for (let i = 0; i < depth; i++) lines.push(`${" ".repeat(i)}class C${i}:`);
    lines.push(`${" ".repeat(depth)}def m(self): pass`);
    const s = sym(lines.join("\n") + "\n");
    expect(s.filter((x) => x.kind === "class")).toHaveLength(depth);
    expect(s.find((x) => x.name === "m")).toMatchObject({ kind: "method", className: `C${depth - 1}` });
  });
  it("symbols carry the file path", () => {
    const f = write("def f(): pass\n");
    expect(extractPythonSymbols(f)[0].filePath).toBe(f);
  });
});

describe("dispatch", () => {
  it("extractSymbolsFromFile routes .py to the Python extractor", () => {
    const f = write("class A:\n    def m(self): pass\n");
    expect(extractSymbolsFromFile(f).map((s) => [s.name, s.kind])).toEqual([["A", "class"], ["m", "method"]]);
  });
});
