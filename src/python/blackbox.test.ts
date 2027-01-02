// Black-box corpus runner. Copy blackbox.cases.ts + blackbox.test.ts into src/python/ (run-blackbox.sh does this).
// Goes only through public entry points: extractPythonSymbols (symbol selection) and detectConflicts (the whole pipeline).
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { extractPythonSymbols } from "./symbols.js";
import { extractSymbolsFromFile } from "../graph/builder.js";
import { detectConflicts } from "../detector/overlap.js";
import { addSymbol } from "../graph/types.js";
import { CASES, Case } from "./blackbox.cases.js";

const MARK = /(#|\/\/)\s*USE\b/;

function materialise(root: string, c: Case) {
  for (const [rel, content] of Object.entries(c.files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    const body = c.crlf && rel.endsWith(".py") ? content.replace(/\r?\n/g, "\r\n") : content;
    writeFileSync(p, body);
  }
}
function markerLines(c: Case): { file: string; line: number }[] {
  const out: { file: string; line: number }[] = [];
  for (const [rel, content] of Object.entries(c.files)) {
    content.split(/\r?\n/).forEach((l, i) => { if (MARK.test(l)) out.push({ file: rel, line: i + 1 }); });
  }
  return out;
}

function runCase(c: Case) {
  const base = mkdtempSync(join(tmpdir(), "dw-bb-"));
  try {
    const A = join(base, "A"), B = join(base, "B");
    materialise(A, c); materialise(B, c);
    const symFile = join(A, c.sym.file);
    const syms: any[] = c.sym.file.endsWith(".py") ? extractPythonSymbols(symFile) : extractSymbolsFromFile(symFile);
    const matches = syms.filter((s) => s.name === c.sym.name && s.kind === c.sym.kind && (c.sym.cls === undefined || s.className === c.sym.cls));
    expect(matches.length, `symbol ${c.sym.kind} ${c.sym.cls ? c.sym.cls + "." : ""}${c.sym.name} not extracted from ${c.sym.file}; got ${JSON.stringify(syms.map((s) => [s.kind, s.className, s.name]))}`).toBeGreaterThan(c.sym.nth ?? 0);
    const sym = matches[c.sym.nth ?? 0];
    const graph = new Map<string, any[]>();
    addSymbol(graph, { name: sym.name, kind: sym.kind, filePath: symFile, startLine: sym.startLine, endLine: sym.endLine, ...(sym.className ? { className: sym.className } : {}) });
    const cands = detectConflicts(graph, new Map(), A, B) as any[];
    const reported = cands.map((x) => ({ file: relative(B, x.usageLocation.filePath).split(sep).join("/"), line: x.usageLocation.line, name: x.usageLocation.name }));
    return { reported, marks: markerLines(c) };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

describe("corpus sanity", () => {
  it("has at least 120 cases with unique ids and a USE marker in every decisive case", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(120);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(c.why.length, c.id).toBeGreaterThan(5);
      expect(markerLines(c).length, `${c.id} needs a USE marker`).toBeGreaterThan(0);
    }
  });
});

const byCat = new Map<string, Case[]>();
for (const c of CASES) { if (!byCat.has(c.cat)) byCat.set(c.cat, []); byCat.get(c.cat)!.push(c); }

for (const [cat, cases] of byCat) {
  describe(`python blackbox: ${cat}`, () => {
    for (const c of cases) {
      it(`${c.id} [${c.expect}] ${c.why}${c.risk ? "  (RISK: " + c.risk + ")" : ""}`, () => {
        const { reported, marks } = runCase(c);
        if (c.expect === "any") return; // reaching here means nothing threw
        for (const m of marks) {
          const hit = reported.filter((r) => r.file === m.file && r.line === m.line);
          if (c.expect === "keep") expect(hit.length, `must KEEP usage at ${m.file}:${m.line}; reported: ${JSON.stringify(reported)}`).toBeGreaterThan(0);
          else expect(hit, `must DROP usage at ${m.file}:${m.line}`).toEqual([]);
        }
      });
    }
  });
}

// ---- symbol extraction contract (ranges/kinds), independent of matching ----
describe("python blackbox: symbols", () => {
  const ex = (src: string, crlf = false) => {
    const d = mkdtempSync(join(tmpdir(), "dw-bbs-"));
    const p = join(d, "m.py");
    writeFileSync(p, crlf ? src.replace(/\n/g, "\r\n") : src);
    try { return extractPythonSymbols(p) as any[]; } finally { rmSync(d, { recursive: true, force: true }); }
  };
  const find = (s: any[], name: string, kind?: string) => s.find((x) => x.name === name && (!kind || x.kind === kind));
  it("function, async function, class, method kinds; className on methods", () => {
    const s = ex("def f():\n    pass\nasync def g():\n    pass\nclass C:\n    def m(self):\n        pass\n    async def am(self):\n        pass\n");
    expect(find(s, "f")!.kind).toBe("function");
    expect(find(s, "g")!.kind).toBe("function");
    expect(find(s, "C")!.kind).toBe("class");
    expect(find(s, "m")).toMatchObject({ kind: "method", className: "C" });
    expect(find(s, "am")).toMatchObject({ kind: "method", className: "C" });
  });
  it("nested function in function is a function; nested class uses its own name", () => {
    const s = ex("def outer():\n    def inner():\n        pass\nclass A:\n    class B:\n        def m(self):\n            pass\n");
    expect(find(s, "inner")!.kind).toBe("function");
    expect(find(s, "m")).toMatchObject({ kind: "method", className: "B" });
    expect(find(s, "B")!.kind).toBe("class");
  });
  it("decorated definitions include decorator lines; lines are 1-based inclusive", () => {
    const s = ex("import x\n\n@deco\n@other(1)\ndef f():\n    pass\n\nclass C:\n    @property\n    def p(self):\n        return 1\n");
    expect(find(s, "f")).toMatchObject({ startLine: 3, endLine: 6 });
    expect(find(s, "p")).toMatchObject({ kind: "method", startLine: 9, endLine: 11 });
  });
  it("lambdas are not symbols; names are bare identifiers", () => {
    const s = ex("cb = lambda x: x\nclass C:\n    def m(self):\n        pass\n");
    expect(s.map((x) => x.name).sort()).toEqual(["C", "m"]);
  });
  it("staticmethod / classmethod / property are methods", () => {
    const s = ex("class C:\n    @staticmethod\n    def a():\n        pass\n    @classmethod\n    def b(cls):\n        pass\n    @property\n    def c(self):\n        pass\n");
    for (const n of ["a", "b", "c"]) expect(find(s, n)).toMatchObject({ kind: "method", className: "C" });
  });
  it("CRLF files give the same line numbers as LF", () => {
    const src = "import x\n\ndef f():\n    pass\n\nclass C:\n    def m(self):\n        pass\n";
    expect(ex(src, true).map((x) => [x.name, x.startLine, x.endLine])).toEqual(ex(src, false).map((x) => [x.name, x.startLine, x.endLine]));
  });
  it("syntax errors do not throw and keep earlier valid symbols", () => {
    const s = ex("def ok():\n    pass\ndef (:\n  !!!\n");
    expect(find(s, "ok")).toBeTruthy();
  });
  it("unicode identifiers and astral characters in strings", () => {
    const s = ex("x = '😀'\ndef größe():\n    pass\n");
    expect(find(s, "größe")).toMatchObject({ startLine: 2, endLine: 3 });
  });
  it("empty file and missing trailing newline", () => {
    expect(ex("")).toEqual([]);
    expect(find(ex("def f(): pass"), "f")).toMatchObject({ startLine: 1, endLine: 1 });
  });
  it("one-line def with multiple statements and a class with docstring only", () => {
    const s = ex('class C:\n    """doc"""\n');
    expect(find(s, "C")).toMatchObject({ kind: "class", startLine: 1, endLine: 2 });
  });
});
