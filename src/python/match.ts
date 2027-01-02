import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { CodeSymbol } from "../graph/types.js";
import type { UsageLocation } from "../graph/usage.js";
import { PyClassIndex, pyHasOpaqueAncestry, pyRelatedClasses } from "./classes.js";

export interface PyMethodContext {
  index: PyClassIndex;
  /** class name -> classes related to it; built lazily */
  related: Map<string, Set<string>>;
}

export function createPyMethodContext(index: PyClassIndex): PyMethodContext {
  return { index, related: new Map() };
}

function toRelativePosix(root: string, filePath: string): string {
  return relative(root, filePath).split(sep).join("/");
}

/** Bases that are never repo classes under an alias: builtins and the common stdlib base types. */
const LIBRARY_BASES = new Set([
  "dict", "list", "set", "frozenset", "tuple", "str", "bytes", "int", "float", "bool", "type", "Enum", "IntEnum", "StrEnum", "Flag",
  "IntFlag", "TypedDict", "NamedTuple", "OrderedDict", "defaultdict", "Counter", "UserDict", "UserList", "Thread", "Mapping", "Sequence",
]);

/**
 * Some ancestor is named but not declared as a class in the worktree (an aliased import of a repo class, a
 * library class): it could still lead to the class we care about, so the receiver cannot be ruled out.
 */
function hasUnknownBase(cls: string, index: PyClassIndex): boolean {
  const seen = new Set<string>();
  const stack = [cls];
  while (stack.length) {
    for (const b of index.supers.get(stack.pop()!) ?? []) {
      if (seen.has(b)) continue;
      seen.add(b);
      if (!index.classes.has(b)) {
        if (LIBRARY_BASES.has(b) || /(Error|Exception|Warning)$/.test(b)) continue;
        return true;
      }
      stack.push(b);
    }
  }
  return false;
}

/** strong: tied to the changed class; weak: no evidence either way (kept); no: ruled out. */
type Verdict = "strong" | "weak" | "no";

function typeVerdict(name: string, related: Set<string>, index: PyClassIndex): Verdict {
  if (related.has(name)) return "strong";
  // structural / virtual subclassing: anything may satisfy these, and computed bases hide ancestors
  if (index.protocols.has(name) || index.abcs.has(name) || pyHasOpaqueAncestry(name, index) || hasUnknownBase(name, index)) return "weak";
  if (index.classes.has(name)) return "no";
  return "weak"; // library class, alias, undeclared name: cannot tell
}

function methodVerdict(usage: UsageLocation, cls: string, ctx: PyMethodContext): Verdict {
  const py = usage.py;
  if (!py) return "weak";
  let related = ctx.related.get(cls);
  if (!related) ctx.related.set(cls, (related = pyRelatedClasses(cls, ctx.index)));
  switch (py.form) {
    case "self": case "cls": case "super": {
      const encl = py.enclosingClass;
      if (!encl) return "weak";
      if (related.has(encl)) return "strong";
      return pyHasOpaqueAncestry(encl, ctx.index) || hasUnknownBase(encl, ctx.index) ? "weak" : "no";
    }
    case "instance": case "annotated": {
      const names = py.typeNames?.length ? py.typeNames : py.className ? [py.className] : [];
      if (names.length === 0) return "weak";
      const vs = names.map((n) => typeVerdict(n, related!, ctx.index));
      if (vs.includes("strong")) return "strong";
      return vs.includes("weak") ? "weak" : "no";
    }
    default:
      return "weak";
  }
}

const REEXPORT = /^\s*(from\s+\S+\s+import\b|import\s+\S|__all__\b)/m;

/** Could package file `rel` (an `__init__.py`) forward names from other modules? Unreadable counts as yes. */
function mayReexport(rel: string, roots: string[], name: string): boolean {
  if (!/(^|\/)__init__\.py$/.test(rel)) return mentionsImportedName(rel, roots, name);
  for (const r of roots) {
    try {
      return REEXPORT.test(readFileSync(join(r, rel), "utf8"));
    } catch {
      // try the next root
    }
  }
  return true;
}

/** A plain module can forward a name too: `from ._internal_utils import to_native_string` in utils.py. */
function mentionsImportedName(rel: string, roots: string[], name: string): boolean {
  const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  for (const r of roots) {
    try {
      const text = readFileSync(join(r, rel), "utf8");
      return word.test(text) && /^\s*from\s+\S+\s+import\b/m.test(text);
    } catch {
      // try the next root
    }
  }
  return false;
}

function moduleHasChanged(files: string[], changedRel: string, roots: string[], name: string): boolean {
  return files.some((f) => f === changedRel || mayReexport(f, roots, name));
}

/**
 * Decides whether a Python call site is plausibly a use of the symbol that changed rather than an unrelated
 * symbol that shares its name. Drops only on positive evidence; anything unresolved is kept.
 */
export function isPythonUsageOfSymbol(
  usage: UsageLocation,
  symbol: CodeSymbol,
  changedRoot: string,
  otherRoot: string,
  ctx?: PyMethodContext
): boolean {
  if (!usage.style) return true;
  const binding = usage.binding ?? { kind: "unknown" as const };
  const usageRel = toRelativePosix(otherRoot, usage.filePath);
  const changedRel = toRelativePosix(changedRoot, symbol.filePath);
  const roots = [otherRoot, changedRoot];

  if (symbol.kind === "method") {
    if (usage.style !== "member" || binding.kind === "package") return false;
    if (!ctx || !symbol.className) return true;
    return methodVerdict(usage, symbol.className, ctx) !== "no";
  }

  if (usage.style === "member") {
    switch (binding.kind) {
      case "module": return moduleHasChanged(binding.files, changedRel, roots, symbol.name);
      case "package": return false;
      case "local": return false; // `self.x.f()`, `param.a.f()`: an attribute of a local value is not a module
      default: {
        // `x.helper()` where x is a parameter, local or module variable that is not a module: not the function.
        // Receivers whose origin is unknowable (dynamic imports, star imports, subscripts) have form "chain".
        const f = usage.py?.form;
        return f === "chain" || f === undefined;
      }
    }
  }

  switch (binding.kind) {
    case "module": return moduleHasChanged(binding.files, changedRel, roots, symbol.name);
    case "package": return false;
    case "local": return usageRel === changedRel;
    default: return true;
  }
}
