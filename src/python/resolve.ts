import Parser from "tree-sitter";
import Python from "tree-sitter-python";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { collectModuleImports, type PyImport } from "./imports.js";
import { STDLIB_MODULES } from "./resolve-stdlib.js";
import { clearDepsCache, declaredDependencies, isDeclaredDistribution } from "./resolve-deps.js";

export type { PyImport } from "./imports.js";

export type PyResolved =
  | { kind: "module"; files: string[] } // candidate files INSIDE the worktree, worktree-relative posix paths
  | { kind: "package" } // stdlib or third party: provably not repo code
  | { kind: "unknown" };

const UNKNOWN: PyResolved = { kind: "unknown" };
const MAX_FOLLOW_DEPTH = 4;
const MAX_FILES = 64;
const MAX_INIT_BYTES = 1024 * 1024;
const MAX_CHAIN = 64;
const IDENT = /^[\p{L}_][\p{L}\p{N}_]*$/u;

/** Is `top` (a top-level module name, or the first segment of a dotted one) in the Python 3.8-3.13 stdlib? */
export function isStdlibModule(top: string): boolean {
  if (typeof top !== "string") return false;
  return STDLIB_MODULES.has(top.split(".")[0]);
}

// ---------------------------------------------------------------------------------------------
// cached file-system probes (keyed by absolute path, so temp-dir tests cannot collide)
// ---------------------------------------------------------------------------------------------

type Kind = "file" | "dir" | "none";
const kindCache = new Map<string, Kind>();
interface InitInfo {
  stamp: string;
  imports: PyImport[];
}
const initCache = new Map<string, InitInfo | null>();
let parser: Parser | undefined;

/** Forget every cached file-system fact. Tests that create files after a lookup must call this. */
export function clearPythonResolveCache(): void {
  kindCache.clear();
  initCache.clear();
  clearDepsCache();
}

function kindOf(abs: string): Kind {
  const hit = kindCache.get(abs);
  if (hit) return hit;
  let k: Kind = "none";
  try {
    const st = statSync(abs); // follows symlinks; loops and permission errors throw
    k = st.isDirectory() ? "dir" : st.isFile() ? "file" : "none";
  } catch {
    k = "none";
  }
  if (kindCache.size > 200_000) kindCache.clear();
  kindCache.set(abs, k);
  return k;
}

const isFile = (abs: string) => kindOf(abs) === "file";
const isDir = (abs: string) => kindOf(abs) === "dir";

/** Flattened primary + alternates of the module-level imports of a file, or null if unreadable. */
function importsOf(abs: string): PyImport[] | null {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_INIT_BYTES) return null;
    const stamp = `${st.mtimeMs}:${st.size}`;
    const cached = initCache.get(abs);
    if (cached && cached.stamp === stamp) return cached.imports;
    if (cached === null) return null;
    const source = readFileSync(abs, "utf8");
    if (!parser) {
      parser = new Parser();
      parser.setLanguage(Python);
    }
    const tree = parser.parse(source, undefined, { bufferSize: Math.max(source.length * 2, 1 << 20) });
    const imports: PyImport[] = [];
    for (const imp of collectModuleImports(tree.rootNode).values()) imports.push(imp, ...(imp.alternates ?? []));
    if (initCache.size > 2000) initCache.clear();
    initCache.set(abs, { stamp, imports });
    return imports;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// path helpers (all rel paths are posix, relative to the root; "" is the root itself)
// ---------------------------------------------------------------------------------------------

const posixJoin = (...parts: string[]) => parts.filter((p) => p !== "").join("/");
const posixDirname = (rel: string) => {
  const i = rel.lastIndexOf("/");
  return i === -1 ? "" : rel.slice(0, i);
};

interface Ctx {
  rootAbs: string;
}

const abs = (c: Ctx, rel: string) => join(c.rootAbs, ...rel.split("/").filter(Boolean));

/** Files that ARE module `parts` under `base`: `base/a/b.py` and `base/a/b/__init__.py`. */
function moduleFiles(c: Ctx, base: string, parts: string[]): string[] {
  const dir = posixJoin(base, ...parts.slice(0, -1));
  if (parts.length > 1 && !isDir(abs(c, dir))) return [];
  const last = parts[parts.length - 1];
  const out: string[] = [];
  const py = posixJoin(dir, `${last}.py`);
  if (isFile(abs(c, py))) out.push(py);
  const init = posixJoin(dir, last, "__init__.py");
  if (isFile(abs(c, init))) out.push(init);
  return out;
}

interface Follow {
  depth: number;
  seen: Set<string>;
}

function addAll(into: string[], more: string[]): void {
  for (const f of more) if (!into.includes(f) && into.length < MAX_FILES * 2) into.push(f);
}

/** Files an `__init__.py` re-exports `name` from (all re-exports when `name` is null). */
function reexportFiles(c: Ctx, initRel: string, name: string | null, f: Follow): string[] {
  if (f.depth >= MAX_FOLLOW_DEPTH) return [];
  const key = `${initRel}|${name ?? ""}`;
  if (f.seen.has(key)) return [];
  f.seen.add(key);
  const imports = importsOf(abs(c, initRel));
  if (!imports) return [];
  const out: string[] = [];
  const next: Follow = { depth: f.depth + 1, seen: f.seen };
  for (const imp of imports) {
    if (imp.module === "__future__") continue;
    if (!imp.star && name !== null && imp.local !== name) continue;
    if (imp.level === 0 && STDLIB_MODULES.has(imp.module.split(".")[0])) continue;
    addAll(out, filesForImport(c, imp, initRel, next, imp.star ? name : null));
  }
  return out;
}

function targetsAt(c: Ctx, base: string, parts: string[], name: string | undefined, chain: boolean, f: Follow): string[] {
  const out: string[] = [];
  let pkgDir: string;
  if (parts.length === 0) {
    pkgDir = base;
    const init = posixJoin(base, "__init__.py");
    if (isFile(abs(c, init))) out.push(init);
  } else {
    if (chain) {
      for (let k = 1; k < parts.length; k++) {
        const init = posixJoin(base, ...parts.slice(0, k), "__init__.py");
        if (isFile(abs(c, init))) out.push(init);
      }
    }
    addAll(out, moduleFiles(c, base, parts));
    pkgDir = posixJoin(base, ...parts);
  }
  if (name !== undefined && isDir(abs(c, pkgDir))) addAll(out, moduleFiles(c, pkgDir, [name]));
  // an __init__ may re-export the wanted name (or, for plain module access, anything) from sibling modules
  for (const file of [...out]) {
    if (file.endsWith("__init__.py") && (file === "__init__.py" || file.endsWith("/__init__.py"))) {
      addAll(out, reexportFiles(c, file, name ?? null, f));
    }
  }
  return out;
}

function searchBases(fromRel: string | null): string[] {
  const bases: string[] = [];
  if (fromRel !== null) {
    let d = posixDirname(fromRel);
    for (let i = 0; i < MAX_CHAIN; i++) {
      bases.push(d);
      if (d === "") break;
      d = posixDirname(d);
    }
  }
  for (const b of ["", "src", "lib"]) if (!bases.includes(b)) bases.push(b);
  return bases;
}

/** Candidate in-repo files for one import statement, as seen from `fromRel` (null: outside the root). */
function filesForImport(c: Ctx, imp: PyImport, fromRel: string | null, f: Follow, starName: string | null = null): string[] {
  const parts = imp.module === "" ? [] : imp.module.split(".");
  const name = imp.star ? (starName ?? undefined) : imp.name;
  const firstSegment = parts[0];
  const chain = !imp.aliased && !imp.name && !imp.star && parts.length > 1 && imp.local === firstSegment;
  const out: string[] = [];
  if (imp.level > 0) {
    if (fromRel === null) return [];
    let base = posixDirname(fromRel);
    for (let i = 1; i < imp.level; i++) {
      if (base === "") return []; // climbs above the root
      base = posixDirname(base);
    }
    return targetsAt(c, base, parts, name, false, f);
  }
  if (parts.length === 0) return [];
  for (const base of searchBases(fromRel)) addAll(out, targetsAt(c, base, parts, name, chain, f));
  return out;
}

function validParts(imp: PyImport): boolean {
  if (!imp || typeof imp !== "object") return false;
  if (typeof imp.module !== "string" || !Number.isInteger(imp.level) || imp.level < 0 || imp.level > 255) return false;
  if (imp.name !== undefined && (typeof imp.name !== "string" || !IDENT.test(imp.name))) return false;
  if (imp.module === "") return imp.level > 0;
  return imp.module.split(".").every((p) => IDENT.test(p));
}

function existsInRepo(c: Ctx, top: string, fromRel: string | null, regularOnly: boolean): boolean {
  for (const base of searchBases(fromRel)) {
    if (isFile(abs(c, posixJoin(base, `${top}.py`)))) return true;
    if (isFile(abs(c, posixJoin(base, top, "__init__.py")))) return true;
    if (!regularOnly && isDir(abs(c, posixJoin(base, top)))) return true;
  }
  return false;
}

function resolveSingle(c: Ctx, imp: PyImport, fromRel: string | null, fromDirAbs: string): PyResolved {
  if (!validParts(imp)) return UNKNOWN;
  const files = filesForImport(c, imp, fromRel, { depth: 0, seen: new Set() });
  if (files.length > 0) return { kind: "module", files: files.slice(0, MAX_FILES) };
  if (imp.level > 0) return UNKNOWN;
  const top = imp.module.split(".")[0];
  if (STDLIB_MODULES.has(top)) {
    // a regular repo module shadows the stdlib; a bare directory (namespace package) does not
    return existsInRepo(c, top, fromRel, true) ? UNKNOWN : { kind: "package" };
  }
  if (existsInRepo(c, top, fromRel, false)) return UNKNOWN;
  const deps = declaredDependencies(fromDirAbs, c.rootAbs);
  return deps.found && isDeclaredDistribution(top, deps.names) ? { kind: "package" } : UNKNOWN;
}

/**
 * Resolve an import against the repository at `root`.
 * `fromFile` is the importing file (absolute, or relative to `root`; either separator style).
 * Candidate files are worktree-relative posix paths. `package` only when provably not repo code;
 * anything doubtful is `unknown`. Alternates (try/except fallbacks) are unioned. Never throws.
 */
export function resolveImport(imp: PyImport, fromFile: string, root: string): PyResolved {
  try {
    const rootAbs = resolve(String(root));
    const fromText = String(fromFile).replace(/\\/g, "/");
    const fromAbs = isAbsolute(fromText) ? resolve(fromText) : resolve(rootAbs, fromText);
    let fromRel: string | null = relative(rootAbs, fromAbs).split(sep).join("/");
    if (fromRel === "" || fromRel === ".." || fromRel.startsWith("../") || isAbsolute(fromRel)) fromRel = null;
    const c: Ctx = { rootAbs };
    const fromDirAbs = dirname(fromAbs);
    const all = [imp, ...(Array.isArray(imp?.alternates) ? imp.alternates : [])];
    const results = all.map((i) => resolveSingle(c, i, fromRel, fromDirAbs));
    if (results.some((r) => r.kind === "unknown")) return UNKNOWN;
    const files: string[] = [];
    for (const r of results) if (r.kind === "module") addAll(files, r.files);
    if (files.length > 0) return { kind: "module", files };
    return { kind: "package" };
  } catch {
    return UNKNOWN;
  }
}
