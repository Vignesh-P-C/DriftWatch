import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { buildChangedSymbolGraph, buildWorkingTreeChangedSymbolGraph } from "../detector/changed.js";
import { buildGraphForWorktree } from "../graph/walker.js";
import { SymbolGraph } from "../graph/types.js";

const BASE = `import functools

def deco(fn):
    return fn

def untouched():
    return "same"

@deco
def decorated():
    return 1

def plain(x):
    return x + 1

class Service:
    def alpha(self):
        return "a"

    def beta(self):
        total = 0
        for i in range(3):
            total += i
        return total

    @staticmethod
    def stat():
        return 0

class Other:
    def alpha(self):
        return "other"

def tail():
    return "tail"
`;

let repo: string;
let first: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}
function put(rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}
function commit(msg: string): string {
  git("add", "-A");
  git("commit", "-q", "-m", msg);
  return git("rev-parse", "HEAD");
}
/** "name" or "Class.name" for every symbol in the graph, sorted. */
function labels(graph: SymbolGraph): string[] {
  return [...graph.values()]
    .flat()
    .map((s) => (s.className ? `${s.className}.${s.name}` : s.name))
    .sort();
}
function replaceOnce(src: string, from: string, to: string): string {
  expect(src.split(from).length).toBe(2);
  return src.replace(from, to);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "dw-pychanged-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  put("mod.py", BASE);
  first = commit("base");
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

/** Modify mod.py to `next`, then check committed-diff and working-tree-diff agree on `expected`. */
function expectChanged(next: string, expected: string[]): void {
  put("mod.py", next);
  // Working tree (uncommitted) first.
  expect(labels(buildWorkingTreeChangedSymbolGraph(repo, first))).toEqual(expected);
  const second = commit("change");
  expect(labels(buildChangedSymbolGraph(repo, first, second))).toEqual(expected);
  // Working tree against the new HEAD is clean.
  expect(labels(buildWorkingTreeChangedSymbolGraph(repo, second))).toEqual([]);
}

describe("python changed symbols from real git diffs", () => {
  it("baseline: whole-file symbol set sanity", () => {
    expect(labels(buildGraphForWorktree(repo))).toEqual(
      ["Other", "Other.alpha", "Service", "Service.alpha", "Service.beta", "Service.stat", "decorated", "deco", "plain", "tail", "untouched"].sort()
    );
  });

  it("changing a function body touches exactly that function", () => {
    expectChanged(replaceOnce(BASE, "return x + 1", "return x + 2"), ["plain"]);
  });

  it("changing only inside a method body touches the method and its class, not siblings", () => {
    expectChanged(replaceOnce(BASE, "total += i", "total += i * 2"), ["Service", "Service.beta"]);
  });

  it("changing only the decorator line touches the decorated function", () => {
    expectChanged(replaceOnce(BASE, "@deco\ndef decorated", "@functools.wraps\ndef decorated"), ["decorated"]);
  });

  it("changing only a @staticmethod decorator touches that method", () => {
    expectChanged(replaceOnce(BASE, "@staticmethod", "@classmethod"), ["Service", "Service.stat"]);
  });

  it("renaming a function reports the new name", () => {
    const next = replaceOnce(BASE, "def plain(x):", "def renamed(x):");
    put("mod.py", next);
    expect(labels(buildWorkingTreeChangedSymbolGraph(repo, first))).toEqual(["renamed"]);
    const second = commit("rename");
    expect(labels(buildChangedSymbolGraph(repo, first, second))).toEqual(["renamed"]);
  });

  it("renaming a method reports the new name with its class", () => {
    const next = replaceOnce(BASE, "def beta(self):", "def gamma(self):");
    put("mod.py", next);
    const wt = labels(buildWorkingTreeChangedSymbolGraph(repo, first));
    expect(wt).toContain("Service.gamma");
    expect(wt).not.toContain("Service.beta");
    expect(wt).not.toContain("Service.alpha");
    expect(wt).not.toContain("Other.alpha");
  });

  it("same-named method in another class is not reported", () => {
    const next = replaceOnce(BASE, 'return "other"', 'return "OTHER"');
    expectChanged(next, ["Other", "Other.alpha"]);
  });

  it("a change between definitions (top-level statement) touches no symbol", () => {
    const next = replaceOnce(BASE, "import functools\n", "import functools\nimport os\n");
    expectChanged(next, []);
  });

  it("appending a new function at EOF touches only the new function", () => {
    expectChanged(BASE + "\ndef brand_new():\n    return 1\n", ["brand_new"]);
  });

  it("deleting a function touches no surviving symbol except neighbours whose lines changed", () => {
    const next = replaceOnce(BASE, 'def untouched():\n    return "same"\n\n', "");
    expectChanged(next, []);
  });

  it("multiple separate edits touch exactly those symbols", () => {
    let next = replaceOnce(BASE, "return x + 1", "return x + 9");
    next = replaceOnce(next, 'return "tail"', 'return "TAIL"');
    expectChanged(next, ["plain", "tail"]);
  });

  it("a one-line change to a one-line def", () => {
    put("one.py", "def a(): return 1\ndef b(): return 2\ndef c(): return 3\n");
    const base = commit("one");
    put("one.py", "def a(): return 1\ndef b(): return 22\ndef c(): return 3\n");
    expect(labels(buildWorkingTreeChangedSymbolGraph(repo, base))).toEqual(["b"]);
    const next = commit("edit");
    expect(labels(buildChangedSymbolGraph(repo, base, next))).toEqual(["b"]);
  });

  it("CRLF files report the right symbols", () => {
    const crlf = BASE.replace(/\n/g, "\r\n");
    put("win.py", crlf);
    const base = commit("crlf");
    put("win.py", crlf.replace("return x + 1", "return x + 5"));
    expect(labels(buildWorkingTreeChangedSymbolGraph(repo, base))).toEqual(["plain"]);
  });

  it("a new .py file reports all its symbols", () => {
    put("pkg/new.py", "def a(): pass\nclass B:\n    def m(self): pass\n");
    const second = commit("add");
    expect(labels(buildChangedSymbolGraph(repo, first, second))).toEqual(["B", "B.m", "a"]);
  });

  it("non-python, non-ts files are ignored", () => {
    put("notes.txt", "def fake(): pass\n");
    put("script.pyi", "def stub() -> None: ...\n");
    const second = commit("txt");
    expect(labels(buildChangedSymbolGraph(repo, first, second))).toEqual([]);
  });

  it("a file with a syntax error does not abort the run", () => {
    put("bad.py", "def ok():\n    pass\ndef broken(:\n");
    const second = commit("bad");
    expect(() => buildChangedSymbolGraph(repo, first, second)).not.toThrow();
    expect(labels(buildChangedSymbolGraph(repo, first, second))).toContain("ok");
  });

  it("TypeScript and Python changes are reported together", () => {
    put("a.ts", "export function tsFn() { return 1; }\n");
    const base = commit("ts");
    put("a.ts", "export function tsFn() { return 2; }\n");
    put("mod.py", replaceOnce(BASE, "return x + 1", "return x + 2"));
    expect(labels(buildWorkingTreeChangedSymbolGraph(repo, base))).toEqual(["plain", "tsFn"]);
  });
});

describe("walker skips python noise directories", () => {
  it("does not descend into virtualenvs, caches or build output", () => {
    for (const d of ["__pycache__", ".venv", "venv", "env", ".tox", ".mypy_cache", ".pytest_cache", "site-packages", ".eggs", "dist", "build", "node_modules"]) {
      put(`${d}/skipme.py`, "def noise(): pass\n");
    }
    put("src/real.py", "def signal(): pass\n");
    const names = labels(buildGraphForWorktree(repo));
    expect(names).toContain("signal");
    expect(names).not.toContain("noise");
  });
});
