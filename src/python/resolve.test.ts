import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { PyImport } from "./imports.js";
import { resolveImport, isStdlibModule, clearPythonResolveCache } from "./resolve.js";
import { collectModuleImports } from "./imports.js";
import {
  parseRequirementsTxt,
  parsePyproject,
  parseSetupCfg,
  parseSetupPy,
  parsePipfile,
  normalizeDistName,
  requirementName,
} from "./resolve-deps.js";
import Parser from "tree-sitter";
import Python from "tree-sitter-python";

const roots: string[] = [];
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "dw-py-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
beforeEach(() => clearPythonResolveCache());

const imp = (module: string, extra: Partial<PyImport> = {}): PyImport => ({
  local: extra.name ?? module.split(".")[0],
  module,
  level: 0,
  ...extra,
});
const files = (r: ReturnType<typeof resolveImport>) => (r.kind === "module" ? [...r.files].sort() : r.kind);

describe("isStdlibModule", () => {
  it("knows 3.8-3.13 modules, including removed ones", () => {
    for (const m of ["os", "sys", "json", "asyncio", "tomllib", "zoneinfo", "distutils", "imp", "asyncore", "cgi", "typing", "_thread", "__future__", "dataclasses", "importlib.metadata"]) {
      expect(isStdlibModule(m), m).toBe(true);
    }
  });
  it("rejects third party and junk", () => {
    for (const m of ["requests", "numpy", "", "Os", "os-path", "yaml"]) expect(isStdlibModule(m), m).toBe(false);
    expect(isStdlibModule(undefined as unknown as string)).toBe(false);
  });
});

describe("absolute resolution", () => {
  it("module file and package __init__", () => {
    const root = repo({ "a/__init__.py": "", "a/b.py": "", "c.py": "", "d/__init__.py": "" });
    expect(files(resolveImport(imp("a.b", { aliased: true, local: "x" }), "main.py", root))).toEqual(["a/b.py"]);
    expect(files(resolveImport(imp("a.b"), "main.py", root))).toEqual(["a/__init__.py", "a/b.py"]);
    expect(files(resolveImport(imp("c"), "main.py", root))).toEqual(["c.py"]);
    expect(files(resolveImport(imp("d"), "main.py", root))).toEqual(["d/__init__.py"]);
  });
  it("both a.py and a/__init__.py are returned", () => {
    const root = repo({ "a.py": "", "a/__init__.py": "" });
    expect(files(resolveImport(imp("a"), "m.py", root))).toEqual(["a.py", "a/__init__.py"]);
  });
  it("namespace packages (no __init__)", () => {
    const root = repo({ "ns/sub/mod.py": "" });
    expect(files(resolveImport(imp("ns.sub.mod"), "m.py", root))).toEqual(["ns/sub/mod.py"]);
  });
  it("import a.b.c without alias includes the chain's __init__ files", () => {
    const root = repo({ "a/__init__.py": "", "a/b/__init__.py": "", "a/b/c.py": "" });
    expect(files(resolveImport(imp("a.b.c", { local: "a" }), "m.py", root))).toEqual(["a/__init__.py", "a/b/__init__.py", "a/b/c.py"]);
  });
  it("import a.b.c as x binds the leaf only", () => {
    const root = repo({ "a/__init__.py": "", "a/b/__init__.py": "", "a/b/c.py": "" });
    expect(files(resolveImport(imp("a.b.c", { local: "x", aliased: true }), "m.py", root))).toEqual(["a/b/c.py"]);
  });
  it("searches importing file's directory chain, root, src and lib", () => {
    const root = repo({ "scripts/helper.py": "", "scripts/run.py": "", "src/pkg/__init__.py": "", "lib/vendored.py": "", "x/y/z/w.py": "" });
    expect(files(resolveImport(imp("helper"), "scripts/run.py", root))).toEqual(["scripts/helper.py"]);
    expect(files(resolveImport(imp("pkg"), "scripts/run.py", root))).toEqual(["src/pkg/__init__.py"]);
    expect(files(resolveImport(imp("vendored"), "x/y/z/w.py", root))).toEqual(["lib/vendored.py"]);
  });
  it("returns candidates from several search roots", () => {
    const root = repo({ "util.py": "", "src/util.py": "", "app/util.py": "" });
    expect(files(resolveImport(imp("util"), "app/main.py", root))).toEqual(["app/util.py", "src/util.py", "util.py"]);
  });
  it("from a import b: submodule and the package __init__", () => {
    const root = repo({ "a/__init__.py": "", "a/b.py": "", "a/c/__init__.py": "" });
    expect(files(resolveImport(imp("a", { name: "b", local: "b" }), "m.py", root))).toEqual(["a/__init__.py", "a/b.py"]);
    expect(files(resolveImport(imp("a", { name: "c", local: "c" }), "m.py", root))).toEqual(["a/__init__.py", "a/c/__init__.py"]);
  });
  it("from a import symbol (not a submodule): only __init__", () => {
    const root = repo({ "a/__init__.py": "def f(): ...", "a/other.py": "" });
    expect(files(resolveImport(imp("a", { name: "f", local: "f" }), "m.py", root))).toEqual(["a/__init__.py"]);
  });
  it("from namespace dir import submodule", () => {
    const root = repo({ "ns/b.py": "" });
    expect(files(resolveImport(imp("ns", { name: "b", local: "b" }), "m.py", root))).toEqual(["ns/b.py"]);
  });
  it("missing everything in-repo and undeclared -> unknown", () => {
    const root = repo({ "m.py": "" });
    expect(resolveImport(imp("nothing_here"), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("a.b where a exists but b does not -> unknown", () => {
    const root = repo({ "a/__init__.py": "" });
    expect(resolveImport(imp("a.zzz", { name: "q", local: "q" }), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("accepts absolute fromFile and Windows separators", () => {
    const root = repo({ "scripts/helper.py": "", "scripts/run.py": "" });
    expect(files(resolveImport(imp("helper"), join(root, "scripts", "run.py"), root))).toEqual(["scripts/helper.py"]);
    expect(files(resolveImport(imp("helper"), "scripts\\run.py", root))).toEqual(["scripts/helper.py"]);
  });
  it("file outside root still searches the root", () => {
    const root = repo({ "c.py": "" });
    expect(files(resolveImport(imp("c"), "/elsewhere/x.py", root))).toEqual(["c.py"]);
  });
});

describe("relative resolution", () => {
  const root = () =>
    repo({
      "pkg/__init__.py": "",
      "pkg/a.py": "",
      "pkg/sub/__init__.py": "",
      "pkg/sub/b.py": "",
      "pkg/sib.py": "",
    });
  it("from . import x", () => {
    const r = root();
    expect(files(resolveImport({ local: "a", module: "", level: 1, name: "a" }, "pkg/sib.py", r))).toEqual(["pkg/__init__.py", "pkg/a.py"]);
  });
  it("from .m import z", () => {
    const r = root();
    expect(files(resolveImport({ local: "z", module: "a", level: 1, name: "z" }, "pkg/sib.py", r))).toEqual(["pkg/a.py"]);
  });
  it("from .. import y / from ..a import z", () => {
    const r = root();
    expect(files(resolveImport({ local: "a", module: "", level: 2, name: "a" }, "pkg/sub/b.py", r))).toEqual(["pkg/__init__.py", "pkg/a.py"]);
    expect(files(resolveImport({ local: "z", module: "a", level: 2, name: "z" }, "pkg/sub/b.py", r))).toEqual(["pkg/a.py"]);
  });
  it("level climbing above the root is unknown", () => {
    const r = root();
    expect(resolveImport({ local: "x", module: "a", level: 3, name: "x" }, "pkg/sib.py", r)).toEqual({ kind: "unknown" });
    expect(resolveImport({ local: "x", module: "a", level: 2, name: "x" }, "top.py", r)).toEqual({ kind: "unknown" });
  });
  it("relative import with nothing found is unknown, never package", () => {
    const r = root();
    expect(resolveImport({ local: "q", module: "nope", level: 1, name: "q" }, "pkg/sib.py", r)).toEqual({ kind: "unknown" });
  });
  it("relative from a file outside the root is unknown", () => {
    const r = root();
    expect(resolveImport({ local: "a", module: "a", level: 1 }, "/x/y.py", r)).toEqual({ kind: "unknown" });
  });
  it("from . import x inside __init__.py", () => {
    const r = root();
    expect(files(resolveImport({ local: "a", module: "", level: 1, name: "a" }, "pkg/__init__.py", r))).toEqual(["pkg/__init__.py", "pkg/a.py"]);
  });
});

describe("re-exports", () => {
  it("from .x import y in __init__", () => {
    const root = repo({ "pkg/__init__.py": "from .impl import run\n", "pkg/impl.py": "def run(): ...", "pkg/other.py": "" });
    expect(files(resolveImport(imp("pkg", { name: "run", local: "run" }), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/impl.py"]);
  });
  it("renamed re-export: from .impl import _run as run", () => {
    const root = repo({ "pkg/__init__.py": "from .impl import _run as run\n", "pkg/impl.py": "" });
    expect(files(resolveImport(imp("pkg", { name: "run", local: "run" }), "m.py", root))).toContain("pkg/impl.py");
  });
  it("from .x import * and __all__", () => {
    const root = repo({ "pkg/__init__.py": "from .x import *\n__all__ = ['f']\n", "pkg/x.py": "def f(): ...", "pkg/y.py": "" });
    expect(files(resolveImport(imp("pkg", { name: "f", local: "f" }), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/x.py"]);
  });
  it("only the wanted name is followed", () => {
    const root = repo({ "pkg/__init__.py": "from .a import one\nfrom .b import two\n", "pkg/a.py": "", "pkg/b.py": "" });
    expect(files(resolveImport(imp("pkg", { name: "one", local: "one" }), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/a.py"]);
  });
  it("module access includes every re-exported file", () => {
    const root = repo({ "pkg/__init__.py": "from .a import one\nfrom .b import two\n", "pkg/a.py": "", "pkg/b.py": "" });
    expect(files(resolveImport(imp("pkg"), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/a.py", "pkg/b.py"]);
  });
  it("chained re-exports", () => {
    const root = repo({
      "pkg/__init__.py": "from .core import f\n",
      "pkg/core/__init__.py": "from .deep import f\n",
      "pkg/core/deep.py": "def f(): ...",
    });
    expect(files(resolveImport(imp("pkg", { name: "f", local: "f" }), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/core/__init__.py", "pkg/core/deep.py"]);
  });
  it("absolute re-export inside the package", () => {
    const root = repo({ "pkg/__init__.py": "from pkg.impl import f\n", "pkg/impl.py": "" });
    expect(files(resolveImport(imp("pkg", { name: "f", local: "f" }), "m.py", root))).toEqual(["pkg/__init__.py", "pkg/impl.py"]);
  });
  it("circular re-exports terminate", () => {
    const root = repo({ "a/__init__.py": "from b import *\n", "b/__init__.py": "from a import *\n" });
    const r = resolveImport(imp("a", { name: "f", local: "f" }), "m.py", root);
    expect(r.kind).toBe("module");
  });
  it("syntax-garbage __init__ does not throw", () => {
    const root = repo({ "pkg/__init__.py": "from from from (((\n\x00\x01" });
    expect(files(resolveImport(imp("pkg", { name: "f", local: "f" }), "m.py", root))).toEqual(["pkg/__init__.py"]);
  });
  it("stdlib star re-exports are not followed", () => {
    const root = repo({ "pkg/__init__.py": "from os.path import *\n" });
    expect(files(resolveImport(imp("pkg", { name: "join", local: "join" }), "m.py", root))).toEqual(["pkg/__init__.py"]);
  });
});

describe("stdlib, shadowing and third party", () => {
  it("stdlib -> package", () => {
    const root = repo({ "m.py": "" });
    expect(resolveImport(imp("os"), "m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("os.path"), "m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("collections", { name: "abc", local: "abc" }), "m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport({ local: "annotations", module: "__future__", level: 0, name: "annotations" }, "m.py", root)).toEqual({ kind: "package" });
  });
  it("repo file named like a stdlib module wins", () => {
    const root = repo({ "logging.py": "", "app/x.py": "" });
    expect(files(resolveImport(imp("logging"), "app/x.py", root))).toEqual(["logging.py"]);
  });
  it("repo package named like stdlib wins, with submodule still stdlib-looking", () => {
    const root = repo({ "types/__init__.py": "", "types/a.py": "" });
    expect(files(resolveImport(imp("types"), "m.py", root))).toEqual(["types/__init__.py"]);
    expect(resolveImport(imp("types.missing", { name: "q", local: "q" }), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("bare data directory named like stdlib does not hide stdlib", () => {
    const root = repo({ "queue/data.txt": "x" });
    expect(resolveImport(imp("queue"), "m.py", root)).toEqual({ kind: "package" });
  });
  it("directory named like a third-party package -> unknown, never package", () => {
    const root = repo({ "requirements.txt": "requests\n", "requests/data.json": "{}" });
    expect(resolveImport(imp("requests"), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("in-repo utils wins over a declared third-party utils", () => {
    const root = repo({ "requirements.txt": "utils\n", "utils/__init__.py": "" });
    expect(files(resolveImport(imp("utils"), "m.py", root))).toEqual(["utils/__init__.py"]);
  });
  it("declared third party -> package", () => {
    const root = repo({ "requirements.txt": "Requests>=2\nPyYAML==6\nPillow\n" });
    expect(resolveImport(imp("requests"), "m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("yaml"), "m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("PIL", { name: "Image", local: "Image" }), "m.py", root)).toEqual({ kind: "package" });
  });
  it("undeclared third party -> unknown", () => {
    const root = repo({ "requirements.txt": "requests\n" });
    expect(resolveImport(imp("numpy"), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("no manifest at all -> unknown", () => {
    const root = repo({ "m.py": "" });
    expect(resolveImport(imp("numpy"), "m.py", root)).toEqual({ kind: "unknown" });
  });
  it("import-name differences", () => {
    const root = repo({ "requirements.txt": "opencv-python\nscikit-learn\nbeautifulsoup4\npython-dateutil\npython_dotenv\ngoogle-cloud-storage\n" });
    for (const m of ["cv2", "sklearn", "bs4", "dateutil", "dotenv", "google"]) {
      expect(resolveImport(imp(m + (m === "google" ? ".cloud" : "")), "m.py", root), m).toEqual({ kind: "package" });
    }
  });
  it("manifest nearest to the file and above it is consulted", () => {
    const root = repo({ "requirements.txt": "flask\n", "svc/pyproject.toml": '[project]\ndependencies = ["httpx"]\n', "svc/app/m.py": "" });
    expect(resolveImport(imp("httpx"), "svc/app/m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("flask"), "svc/app/m.py", root)).toEqual({ kind: "package" });
    expect(resolveImport(imp("httpx"), "other/m.py", root)).toEqual({ kind: "unknown" });
  });
  it("local-path dependencies are not third party", () => {
    const root = repo({ "requirements.txt": "-e ./libs/mine\nmine @ file:///abs/mine\n" });
    expect(resolveImport(imp("mine"), "m.py", root)).toEqual({ kind: "unknown" });
  });
});

describe("alternates", () => {
  it("try/except fallbacks are unioned", () => {
    const root = repo({ "a.py": "", "b.py": "" });
    const i: PyImport = { local: "m", module: "a", level: 0, aliased: true, alternates: [{ local: "m", module: "b", level: 0, aliased: true }] };
    expect(files(resolveImport(i, "x.py", root))).toEqual(["a.py", "b.py"]);
  });
  it("package + module -> module files", () => {
    const root = repo({ "mine.py": "" });
    const i: PyImport = { local: "m", module: "json", level: 0, aliased: true, alternates: [{ local: "m", module: "mine", level: 0, aliased: true }] };
    expect(files(resolveImport(i, "x.py", root))).toEqual(["mine.py"]);
  });
  it("any unknown makes it unknown", () => {
    const root = repo({ "mine.py": "" });
    const i: PyImport = { local: "m", module: "mine", level: 0, aliased: true, alternates: [{ local: "m", module: "who_knows", level: 0, aliased: true }] };
    expect(resolveImport(i, "x.py", root)).toEqual({ kind: "unknown" });
  });
  it("all packages -> package", () => {
    const root = repo({ "x.py": "" });
    const i: PyImport = { local: "json", module: "json", level: 0, alternates: [{ local: "json", module: "os", level: 0 }] };
    expect(resolveImport(i, "x.py", root)).toEqual({ kind: "package" });
  });
  it("end to end with collectModuleImports", () => {
    const parser = new Parser();
    parser.setLanguage(Python);
    const src = "try:\n    import fastlib as lib\nexcept ImportError:\n    import slowlib as lib\n";
    const table = collectModuleImports(parser.parse(src).rootNode);
    const root = repo({ "fastlib.py": "", "slowlib/__init__.py": "" });
    expect(files(resolveImport(table.get("lib")!, "m.py", root))).toEqual(["fastlib.py", "slowlib/__init__.py"]);
  });
});

describe("robustness", () => {
  it("never throws on garbage", () => {
    const root = repo({ "a.py": "" });
    const garbage = ["", ".", "..", "a..b", "a.", ".a", "a b", "a/b", "../../etc", "a\u0000b", "é", "1abc", "a-b", "\\\\", "con", "x".repeat(5000), "a.".repeat(500), "😀", " ", "a;b", "__init__", "a.__init__"];
    const levels = [-1, 0, 1, 2, 5, 300, 1.5, NaN, Infinity, undefined as unknown as number, null as unknown as number];
    let seed = 12345;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let i = 0; i < 600; i++) {
      const m = garbage[rnd(garbage.length)] + (rnd(2) ? garbage[rnd(garbage.length)] : "");
      const bad = { local: garbage[rnd(garbage.length)], module: m, level: levels[rnd(levels.length)], name: rnd(2) ? garbage[rnd(garbage.length)] : undefined, star: rnd(3) === 0 } as PyImport;
      const from = garbage[rnd(garbage.length)];
      const r = resolveImport(bad, from, rnd(4) === 0 ? garbage[rnd(garbage.length)] : root);
      expect(["module", "package", "unknown"]).toContain(r.kind);
    }
    expect(resolveImport(null as unknown as PyImport, undefined as unknown as string, undefined as unknown as string).kind).toBe("unknown");
    expect(resolveImport({ module: 5 } as unknown as PyImport, "x", root).kind).toBe("unknown");
  });
  it("nonexistent root does not throw", () => {
    expect(resolveImport(imp("os"), "a.py", "/definitely/not/here").kind).toBe("package");
    expect(resolveImport(imp("zzz"), "a.py", "/definitely/not/here").kind).toBe("unknown");
  });
  it("symlink loops do not hang or throw", () => {
    const root = repo({ "a.py": "" });
    try {
      symlinkSync(join(root, "loop2"), join(root, "loop1"));
      symlinkSync(join(root, "loop1"), join(root, "loop2"));
    } catch {
      return;
    }
    expect(resolveImport(imp("loop1.x"), "m.py", root).kind).toBe("unknown");
  });
  it("symlinked package directories resolve", () => {
    const root = repo({ "real/__init__.py": "", "real/m.py": "" });
    try {
      symlinkSync(join(root, "real"), join(root, "alias"));
    } catch {
      return;
    }
    expect(files(resolveImport(imp("alias.m"), "x.py", root))).toEqual(["alias/__init__.py", "alias/m.py"]);
  });
  it("unreadable directories do not throw", () => {
    const root = repo({ "locked/__init__.py": "", "requirements.txt": "x\n" });
    try {
      chmodSync(join(root, "locked"), 0o000);
    } catch {
      return;
    }
    try {
      expect(() => resolveImport(imp("locked.m"), "x.py", root)).not.toThrow();
    } finally {
      chmodSync(join(root, "locked"), 0o755);
    }
  });
  it("many files in one directory does not matter (point lookups only)", () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) entries[`big/f${i}.py`] = "";
    entries["big/target.py"] = "";
    const root = repo(entries);
    const t0 = Date.now();
    expect(files(resolveImport(imp("big.target"), "m.py", root))).toEqual(["big/target.py"]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it("cache is keyed by path and clearable", () => {
    const root = repo({ "m.py": "" });
    expect(resolveImport(imp("late"), "m.py", root).kind).toBe("unknown");
    writeFileSync(join(root, "late.py"), "");
    clearPythonResolveCache();
    expect(files(resolveImport(imp("late"), "m.py", root))).toEqual(["late.py"]);
    const other = repo({ "late.py": "" });
    expect(files(resolveImport(imp("late"), "m.py", other))).toEqual(["late.py"]);
  });
});

describe("dependency manifests", () => {
  const set = (fn: (o: Set<string>) => void) => {
    const o = new Set<string>();
    fn(o);
    return [...o].sort();
  };
  it("normalizes names", () => {
    expect(normalizeDistName("Foo_Bar.baz")).toBe("foo-bar-baz");
    expect(normalizeDistName("FOO--bar")).toBe("foo-bar");
  });
  it("requirementName handles extras, markers, urls, comments", () => {
    expect(requirementName("requests[security]>=2.0 ; python_version < '3.9'")).toBe("requests");
    expect(requirementName("foo @ https://x/y.whl")).toBe("foo");
    expect(requirementName("foo @ file:///x")).toBeUndefined();
    expect(requirementName("git+https://github.com/a/b.git#egg=thing")).toBe("thing");
    expect(requirementName("./local")).toBeUndefined();
    expect(requirementName("")).toBeUndefined();
  });
  it("requirements.txt: comments, continuation, options, -r includes", () => {
    const root = repo({ "req/base.txt": "django\n", "req/dev.txt": "-r base.txt\npytest # tests\n--index-url https://x\n-e git+https://g/x.git#egg=egg_pkg\nfoo==1 \\\n  --hash=sha256:abc\n# comment\n" });
    const o = new Set<string>();
    parseRequirementsTxt("-r req/dev.txt\nrequests\n", root, root, o);
    expect([...o].sort()).toEqual(["django", "egg-pkg", "foo", "pytest", "requests"]);
  });
  it("-r cannot escape the root and cycles terminate", () => {
    const root = repo({ "a.txt": "-r b.txt\nx\n", "b.txt": "-r a.txt\n-r ../../etc/passwd\ny\n" });
    const o = new Set<string>();
    parseRequirementsTxt("-r a.txt\n", root, root, o);
    expect([...o].sort()).toEqual(["x", "y"]);
  });
  it("pyproject PEP 621, optional, groups, build-system", () => {
    const text = `[build-system]
requires = ["setuptools>=61", "wheel"]
[project]
name = "me"
dependencies = [
  "requests>=2",  # http
  'click',
]
[project.optional-dependencies]
dev = ["pytest", "black"]
docs = [
  "sphinx",
]
[dependency-groups]
test = ["coverage", {include-group = "dev"}]
`;
    expect(set((o) => parsePyproject(text, o))).toEqual(["black", "click", "coverage", "pytest", "requests", "setuptools", "sphinx", "wheel"]);
  });
  it("pyproject poetry sections", () => {
    const text = `[tool.poetry.dependencies]
python = "^3.9"
Django = "^4"
local-lib = { path = "../local" }
celery = { version = "^5", extras = ["redis"] }
[tool.poetry.group.dev.dependencies]
pytest = "*"
[tool.poetry.dev-dependencies]
mypy = "*"
[tool.poetry.dependencies.sub-style]
version = "1"
`;
    expect(set((o) => parsePyproject(text, o))).toEqual(["celery", "django", "mypy", "pytest", "sub-style"]);
  });
  it("pyproject: pdm, uv, hatch env, unrelated arrays ignored", () => {
    const text = `[tool.pdm.dev-dependencies]
lint = ["ruff"]
[tool.uv]
dev-dependencies = ["mypy"]
[tool.hatch.envs.test]
dependencies = ["pytest-cov"]
[tool.hatch.build]
exclude = ["not-a-dep"]
[tool.black]
include = ["also-not"]
`;
    expect(set((o) => parsePyproject(text, o))).toEqual(["mypy", "pytest-cov", "ruff"]);
  });
  it("pyproject garbage does not throw", () => {
    expect(() => parsePyproject("[[[\n= =\n\"\"\"unterminated\n[x", new Set())).not.toThrow();
  });
  it("setup.cfg", () => {
    const text = `[metadata]
name = x
[options]
install_requires =
    requests>=2
    attrs  ; python_version<"3.9"
setup_requires = setuptools_scm
[options.extras_require]
test =
    pytest
dev = black
`;
    expect(set((o) => parseSetupCfg(text, o))).toEqual(["attrs", "black", "pytest", "requests", "setuptools-scm"]);
  });
  it("setup.py", () => {
    const text = `setup(name="x", install_requires=["numpy>=1", 'pandas'], extras_require={"dev": ["pytest"]}, tests_require=["mock"])`;
    expect(set((o) => parseSetupPy(text, o))).toEqual(["mock", "numpy", "pandas", "pytest"]);
  });
  it("Pipfile", () => {
    const text = `[[source]]\nurl = "https://pypi.org/simple"\n[packages]\nrequests = "*"\nmine = {path = "."}\nflask = {version = ">=1"}\n[dev-packages]\npytest = "*"\n`;
    expect(set((o) => parsePipfile(text, o))).toEqual(["flask", "pytest", "requests"]);
  });
  it("end to end: each manifest kind makes an import a package", () => {
    const cases: Record<string, [Record<string, string>, string]> = {
      pyproject: [{ "pyproject.toml": '[project]\ndependencies = ["rich"]\n' }, "rich"],
      poetry: [{ "pyproject.toml": '[tool.poetry.dependencies]\npython="^3.9"\nrich="*"\n' }, "rich"],
      setupcfg: [{ "setup.cfg": "[options]\ninstall_requires =\n    rich\n" }, "rich"],
      pipfile: [{ Pipfile: '[packages]\nrich = "*"\n' }, "rich"],
      reqdir: [{ "requirements/prod.txt": "rich\n" }, "rich"],
      reqdev: [{ "requirements-dev.txt": "rich\n" }, "rich"],
    };
    for (const [name, [fs, mod]] of Object.entries(cases)) {
      const root = repo(fs);
      expect(resolveImport(imp(mod), "m.py", root), name).toEqual({ kind: "package" });
    }
  });
});
