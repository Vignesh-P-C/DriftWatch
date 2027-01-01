import { describe, it, expect } from "vitest";
import Parser from "tree-sitter";
import Python from "tree-sitter-python";
import { collectModuleImports } from "./imports.js";

const parser = new Parser();
parser.setLanguage(Python);
function imports(src: string) {
  return collectModuleImports(parser.parse(src, undefined, { bufferSize: Math.max(src.length * 2, 1 << 20) }).rootNode);
}

describe("collectModuleImports", () => {
  it("import a", () => {
    expect(imports("import a\n").get("a")).toEqual({ local: "a", module: "a", level: 0 });
  });
  it("import a.b binds a", () => {
    const t = imports("import a.b.c\n");
    expect([...t.keys()]).toEqual(["a"]);
    expect(t.get("a")).toMatchObject({ module: "a.b.c", level: 0 });
    expect(t.get("a")!.aliased).toBeUndefined();
  });
  it("import a.b as c", () => {
    expect(imports("import a.b as c\n").get("c")).toEqual({ local: "c", module: "a.b", level: 0, aliased: true });
  });
  it("multiple names in one statement", () => {
    const t = imports("import a, b.c as d, e\n");
    expect([...t.keys()].sort()).toEqual(["a", "d", "e"]);
  });
  it("semicolons", () => {
    expect([...imports("import a; import b\n").keys()]).toEqual(["a", "b"]);
  });
  it("from a import b [as c]", () => {
    const t = imports("from a.x import b, c as d\n");
    expect(t.get("b")).toEqual({ local: "b", module: "a.x", level: 0, name: "b" });
    expect(t.get("d")).toEqual({ local: "d", module: "a.x", level: 0, name: "c" });
  });
  it("relative forms", () => {
    const t = imports("from . import x\nfrom .. import y\nfrom .m import z\nfrom ...a.b import w as v\n");
    expect(t.get("x")).toMatchObject({ module: "", level: 1, name: "x" });
    expect(t.get("y")).toMatchObject({ module: "", level: 2, name: "y" });
    expect(t.get("z")).toMatchObject({ module: "m", level: 1, name: "z" });
    expect(t.get("v")).toMatchObject({ module: "a.b", level: 3, name: "w" });
  });
  it("star imports, several share the key and are kept", () => {
    const t = imports("from a import *\nfrom .b import *\n");
    const s = t.get("*")!;
    expect(s).toMatchObject({ star: true, module: "a", level: 0 });
    expect(s.alternates).toHaveLength(1);
    expect(s.alternates![0]).toMatchObject({ star: true, module: "b", level: 1 });
  });
  it("multi-line parenthesised and trailing comma", () => {
    const t = imports("from a import (\n    b,\n    c as d,  # note\n)\n");
    expect([...t.keys()].sort()).toEqual(["b", "d"]);
  });
  it("backslash continuation", () => {
    const t = imports("from a import b, \\\n    c\nimport x.y as \\\n  z\n");
    expect([...t.keys()].sort()).toEqual(["b", "c", "z"]);
  });
  it("__future__", () => {
    expect(imports("from __future__ import annotations\n").get("annotations")).toMatchObject({ module: "__future__", name: "annotations" });
  });
  it("try/except ImportError keeps both candidates", () => {
    const t = imports("try:\n    import ujson as json\nexcept ImportError:\n    import json\n");
    const j = t.get("json")!;
    expect(j.module).toBe("ujson");
    expect(j.alternates!.map((a) => a.module)).toEqual(["json"]);
  });
  it("try/except/else/finally", () => {
    const t = imports("try:\n    from a import f\nexcept ImportError:\n    from b import f\nelse:\n    from c import f\nfinally:\n    import z\n");
    const f = t.get("f")!;
    expect([f.module, ...f.alternates!.map((a) => a.module)]).toEqual(["a", "b", "c"]);
    expect(t.has("z")).toBe(true);
  });
  it("if/elif/else keeps all", () => {
    const t = imports("import sys\nif sys.version_info >= (3, 9):\n    from a import f\nelif x:\n    from b import f\nelse:\n    from c import f\n");
    const f = t.get("f")!;
    expect([f.module, ...f.alternates!.map((a) => a.module)]).toEqual(["a", "b", "c"]);
  });
  it("TYPE_CHECKING marks typeOnly, else branch does not", () => {
    const t = imports("from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from a import A\nelse:\n    from b import B\n");
    expect(t.get("A")!.typeOnly).toBe(true);
    expect(t.get("B")!.typeOnly).toBeUndefined();
    expect(t.get("TYPE_CHECKING")!.typeOnly).toBeUndefined();
  });
  it("typing.TYPE_CHECKING and parenthesised", () => {
    expect(imports("import typing\nif typing.TYPE_CHECKING:\n    import q\n").get("q")!.typeOnly).toBe(true);
    expect(imports("if (TYPE_CHECKING):\n    import q\n").get("q")!.typeOnly).toBe(true);
  });
  it("if not TYPE_CHECKING is runtime", () => {
    expect(imports("if not TYPE_CHECKING:\n    import q\n").get("q")!.typeOnly).toBeUndefined();
  });
  it("nested block under TYPE_CHECKING stays typeOnly", () => {
    expect(imports("if TYPE_CHECKING:\n    try:\n        import q\n    except Exception:\n        pass\n").get("q")!.typeOnly).toBe(true);
  });
  it("unconditional later import wins", () => {
    const t = imports("import a as x\nimport b as x\n");
    expect(t.get("x")).toMatchObject({ module: "b" });
    expect(t.get("x")!.alternates).toBeUndefined();
  });
  it("unconditional later import discards earlier conditional alternates", () => {
    const t = imports("try:\n    import a as x\nexcept ImportError:\n    import b as x\nimport c as x\n");
    expect(t.get("x")).toMatchObject({ module: "c" });
    expect(t.get("x")!.alternates).toBeUndefined();
  });
  it("conditional import after unconditional keeps both", () => {
    const t = imports("import a as x\nif c:\n    import b as x\n");
    expect(t.get("x")).toMatchObject({ module: "a" });
    expect(t.get("x")!.alternates!.map((a) => a.module)).toEqual(["b"]);
  });
  it("import a.b and import a.c both bind a", () => {
    const t = imports("import a.b\nimport a.c\n");
    const a = t.get("a")!;
    expect([a.module, ...a.alternates!.map((x) => x.module)]).toEqual(["a.b", "a.c"]);
  });
  it("duplicate identical imports do not add alternates", () => {
    const t = imports("try:\n    import a\nexcept ImportError:\n    import a\n");
    expect(t.get("a")!.alternates).toBeUndefined();
  });
  it("function and class local imports are excluded", () => {
    const t = imports("def f():\n    import a\nclass C:\n    import b\n@dec\ndef g():\n    import c\nl = lambda: 1\n");
    expect(t.size).toBe(0);
  });
  it("with-block and loop imports are collected", () => {
    const t = imports("with ctx():\n    import a\nfor i in x:\n    import b\nwhile 1:\n    import c\n    break\n");
    expect([...t.keys()].sort()).toEqual(["a", "b", "c"]);
  });
  it("match statement imports", () => {
    const t = imports("match x:\n    case 1:\n        import a\n");
    expect(t.has("a")).toBe(true);
  });
  it("empty and syntax-error files do not throw", () => {
    expect(imports("").size).toBe(0);
    expect(() => imports("import\nfrom import x\nfrom a import (\n")).not.toThrow();
    expect(() => imports("def (:\n  import a\n")).not.toThrow();
  });
  it("unicode identifiers", () => {
    expect(imports("import données as d\nfrom 模块 import 名\n").get("名")).toMatchObject({ module: "模块" });
  });
  it("import with keyword-like module names and dunder", () => {
    expect(imports("import __main__\nfrom __future__ import print_function as pf\n").get("pf")).toMatchObject({ name: "print_function" });
  });
  it("tracks typeOnly on star", () => {
    expect(imports("if TYPE_CHECKING:\n    from a import *\n").get("*")!.typeOnly).toBe(true);
  });
});
