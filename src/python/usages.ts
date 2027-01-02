import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Binding, PyReceiverInfo, UsageLocation } from "../graph/usage.js";
import { indexPythonTree, PyClassIndex } from "./classes.js";
import type { PyImport } from "./imports.js";
import { parsePython, pyQuery, PyNode } from "./pyparse.js";
import { PyResolved, resolveImport } from "./resolve.js";

// ------------------------------------------------------------------ scope model

/** One binding of a name in one scope. Python scoping is flow-insensitive: all entries of a name coexist. */
interface Entry {
  kind: "import" | "def" | "class" | "lambda" | "var" | "param" | "opaque";
  imp?: PyImport;
  /** class name for `class` entries */
  name?: string;
  /** type annotation node (`x: T`, `def f(x: T)`) */
  ann?: PyNode;
  /** assigned expression, used to infer `x = Cls()` */
  rhs?: PyNode;
}

type ScopeKind = "module" | "function" | "class" | "lambda" | "comp";

interface ScopeInfo {
  node: PyNode;
  kind: ScopeKind;
  entries: Map<string, Entry[]>;
  globals: Set<string>;
  nonlocals: Set<string>;
  /** first positional parameter (function scopes) */
  firstParam?: string;
}

const COMPREHENSIONS = new Set(["list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"]);

function scopeKindOf(node: PyNode): ScopeKind {
  switch (node.type) {
    case "function_definition": return "function";
    case "class_definition": return "class";
    case "lambda": return "lambda";
    case "module": return "module";
    default: return "comp";
  }
}

/**
 * The scope whose namespace `node` is evaluated in. Decorators, defaults, annotations, base classes and the
 * first iterable of a comprehension belong to the ENCLOSING scope, not to the scope they are written on.
 */
type Up = (n: PyNode) => PyNode | null;

function enclosingScope(node: PyNode, up: Up): PyNode {
  let via: PyNode | null = null;
  let prev: PyNode = node;
  let cur: PyNode | null = up(node);
  let last: PyNode = node;
  while (cur) {
    last = cur;
    if (cur.type === "module") return cur;
    if (cur.type === "function_definition" || cur.type === "class_definition" || cur.type === "lambda") {
      const body = cur.childForFieldName("body");
      if (body && body.id === prev.id) return cur;
    } else if (COMPREHENSIONS.has(cur.type)) {
      let outside = false;
      if (prev.type === "for_in_clause" && via) {
        const first = cur.namedChildren.find((c) => c.type === "for_in_clause");
        outside = first?.id === prev.id && prev.childForFieldName("right")?.id === via.id;
      }
      if (!outside) return cur;
    }
    via = prev;
    prev = cur;
    cur = up(cur);
  }
  return last;
}

function unwrapParens(n: PyNode): PyNode {
  let cur = n;
  while (cur.type === "parenthesized_expression" && cur.namedChildren.length === 1) cur = cur.namedChildren[0];
  return cur;
}

/** Leftmost identifier of an attribute / call / subscript chain. */
function leftmostIdentifier(n: PyNode | null): string | undefined {
  let cur = n;
  for (let i = 0; cur && i < 10000; i++) {
    cur = unwrapParens(cur);
    if (cur.type === "identifier") return cur.text;
    if (cur.type === "attribute") cur = cur.childForFieldName("object");
    else if (cur.type === "call") cur = cur.childForFieldName("function");
    else if (cur.type === "subscript") cur = cur.childForFieldName("value");
    else return undefined;
  }
  return undefined;
}

function dottedParts(n: PyNode): string[] {
  return n.namedChildren.filter((c) => c.type === "identifier").map((c) => c.text);
}

/** Every PyImport bound by one import statement. */
function importsOfStatement(node: PyNode, up: Up): PyImport[] {
  const out: PyImport[] = [];
  let typeOnly = false;
  for (let p = up(node); p; p = up(p)) {
    if (p.type === "if_statement" && /^(typing\.)?TYPE_CHECKING$/.test(p.childForFieldName("condition")?.text ?? "")) typeOnly = true;
  }
  const mark = (i: PyImport): PyImport => (typeOnly ? { ...i, typeOnly: true } : i);
  if (node.type === "import_statement") {
    for (const c of node.childrenForFieldName("name")) {
      if (c.type === "aliased_import") {
        const alias = c.childForFieldName("alias")?.text;
        const mod = c.childForFieldName("name")?.text;
        if (alias && mod) out.push(mark({ local: alias, module: mod, level: 0 }));
      } else if (c.type === "dotted_name") {
        const parts = dottedParts(c);
        if (parts.length) out.push(mark({ local: parts[0], module: c.text, level: 0 }));
      }
    }
  } else if (node.type === "import_from_statement") {
    const mn = node.childForFieldName("module_name");
    if (!mn) return out;
    let level = 0;
    let module = mn.text;
    if (mn.type === "relative_import") {
      level = (mn.namedChildren.find((c) => c.type === "import_prefix")?.text ?? "").length;
      module = mn.namedChildren.find((c) => c.type === "dotted_name")?.text ?? "";
    }
    for (const c of node.namedChildren) {
      if (c.id === mn.id) continue;
      if (c.type === "wildcard_import") out.push(mark({ local: "*", module, level, star: true }));
      else if (c.type === "aliased_import") {
        const alias = c.childForFieldName("alias")?.text;
        const nm = c.childForFieldName("name")?.text;
        if (alias && nm) out.push(mark({ local: alias, module, level, name: nm }));
      } else if (c.type === "dotted_name") out.push(mark({ local: c.text, module, level, name: c.text }));
    }
  }
  return out;
}

/** `importlib.import_module(...)` / `__import__(...)`: yields a module chosen at run time, so anything may follow. */
function isDynamicImport(n: PyNode | null): boolean {
  if (n?.type !== "call") return false;
  const f = n.childForFieldName("function");
  return !!f && /^(importlib\.)?(import_module|__import__)$/.test(f.text);
}

/** Names every module sees without importing them (`dir(builtins)` of CPython 3.13), minus dunder values. */
const PY_BUILTINS = new Set((
  "abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright credits " +
  "delattr dict dir divmod enumerate eval exec exit filter float format frozenset getattr globals hasattr hash help hex id input int " +
  "isinstance issubclass iter len license list locals map max memoryview min next object oct open ord pow print property quit range " +
  "repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip __import__ __build_class__"
).split(" "));

const STACK_STOP = new Set(["function_definition", "class_definition", "lambda"]);

// ------------------------------------------------------------------ type evidence

/** Names of types a value is known to have. `unknown` poisons the whole evidence (keep). */
interface TypeRes {
  names: Set<string>;
  /** a type that provably is not a repo class (library / builtin) took part */
  external: boolean;
  unknown: boolean;
  /** evidence came only from construction or class references, not annotations */
  ctorOnly: boolean;
}

function emptyTypes(): TypeRes {
  return { names: new Set(), external: false, unknown: false, ctorOnly: true };
}

function mergeTypes(into: TypeRes, from: TypeRes): void {
  for (const n of from.names) into.names.add(n);
  into.external ||= from.external;
  into.unknown ||= from.unknown;
  into.ctorOnly &&= from.ctorOnly;
}

const UNKNOWN_TYPES = (): TypeRes => ({ names: new Set(), external: false, unknown: true, ctorOnly: false });

/** Concrete builtin/library types: a value annotated or constructed as one of these is never a repo class instance. */
const LIB_TYPES = new Set([
  "str", "int", "float", "bool", "bytes", "bytearray", "complex", "list", "dict", "set", "frozenset", "tuple",
  "List", "Dict", "Set", "FrozenSet", "Tuple", "Deque", "DefaultDict", "range", "type",
]);
/** Builtin functions whose result is never a repo class instance. */
const LIB_CALLS = new Set(["open", "enumerate", "zip", "map", "filter", "sorted", "reversed", "len", "repr", "sum", "min", "max", "abs", "round", "iter", "id", "hash", "input", "print", "format", "chr", "ord", "any", "all"]);
const TYPING_MODULES = new Set(["typing", "typing_extensions", "collections.abc", "abc", "types", "builtins"]);
const WRAPPER_FIRST = new Set(["Annotated", "Final", "ClassVar", "Type", "type", "Required", "NotRequired", "ReadOnly", "InitVar"]);

// ------------------------------------------------------------------ analyzer

interface DirectResolution {
  reported: string;
  binding: Binding;
}

class Analyzer {
  private scopes = new Map<number, ScopeInfo>();
  private lookups = new Map<number, Map<string, { info: ScopeInfo; entries: Entry[] } | null>>();
  private bindingCache = new Map<string, Binding>();
  private classAttrCache = new Map<number, Map<string, Entry[]>>();
  private globalNames?: Set<string>;
  private narrowed?: Set<string>;
  private fileClasses?: Map<string, PyNode[]>;
  private parents?: Map<number, PyNode>;
  /** local import name -> wanted symbol it renames in the module it is imported from */
  reexported = new Map<string, string>();

  /**
   * Parent of a node. tree-sitter's own `.parent` walks down from the root through every sibling, which is
   * quadratic on a function with thousands of statements, so parents are recorded in one pass instead.
   */
  up = (n: PyNode): PyNode | null => {
    if (!this.parents) {
      const parents = new Map<number, PyNode>();
      const stack: PyNode[] = [this.rootNode];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const c of cur.namedChildren) { parents.set(c.id, cur); stack.push(c); }
      }
      this.parents = parents;
    }
    return this.parents.get(n.id) ?? null;
  };

  constructor(
    readonly filePath: string,
    readonly rootNode: PyNode,
    readonly worktreeRoot: string
  ) {}

  // ---- file-level facts

  private globalSet(): Set<string> {
    if (!this.globalNames) {
      this.globalNames = new Set();
      for (const m of pyQuery(`(global_statement (identifier) @n)`).matches(this.rootNode)) this.globalNames.add(m.captures[0].node.text);
    }
    return this.globalNames;
  }

  /** Names passed to isinstance()/issubclass()/match: their type is narrowed in ways we do not follow. */
  private isNarrowed(name: string): boolean {
    if (!this.narrowed) {
      this.narrowed = new Set();
      const q = pyQuery(`
        (call function: (identifier) @f arguments: (argument_list . (identifier) @a) (#match? @f "^(isinstance|issubclass)$"))
        (match_statement subject: (identifier) @s)`);
      for (const m of q.matches(this.rootNode)) for (const c of m.captures) if (c.name === "a" || c.name === "s") this.narrowed.add(c.node.text);
    }
    return this.narrowed.has(name);
  }

  private classesNamed(name: string): PyNode[] {
    if (!this.fileClasses) {
      this.fileClasses = new Map();
      for (const m of pyQuery(`(class_definition name: (identifier) @n) @c`).matches(this.rootNode)) {
        const n = m.captures.find((c) => c.name === "n")!.node.text;
        const c = m.captures.find((c) => c.name === "c")!.node;
        const list = this.fileClasses.get(n);
        if (list) list.push(c);
        else this.fileClasses.set(n, [c]);
      }
    }
    return this.fileClasses.get(name) ?? [];
  }

  // ---- scope tables (built once per scope node)

  scopeInfo(node: PyNode): ScopeInfo {
    let info = this.scopes.get(node.id);
    if (!info) this.scopes.set(node.id, (info = this.scanScope(node)));
    return info;
  }

  private scanScope(scope: PyNode): ScopeInfo {
    const kind = scopeKindOf(scope);
    const info: ScopeInfo = { node: scope, kind, entries: new Map(), globals: new Set(), nonlocals: new Set() };
    const pending: [string, Entry][] = [];
    const add = (name: string, entry: Entry): void => void pending.push([name, entry]);

    const bindTarget = (t: PyNode | null, entry: Entry): void => {
      if (!t) return;
      switch (t.type) {
        case "identifier": add(t.text, entry); break;
        case "pattern_list": case "tuple_pattern": case "list_pattern": case "tuple": case "list": case "parenthesized_expression":
        case "as_pattern_target": case "parenthesized_pattern":
          for (const c of t.namedChildren) bindTarget(c, { kind: entry.kind === "def" ? "var" : "var" });
          break;
        case "list_splat_pattern": case "list_splat": case "dictionary_splat_pattern":
          for (const c of t.namedChildren) bindTarget(c, { kind: "var" });
          break;
        default: break; // attribute / subscript targets bind nothing
      }
    };

    const addParams = (params: PyNode | null): void => {
      if (!params) return;
      let first = true;
      for (const p of params.namedChildren) {
        let nameNode: PyNode | null = null;
        let ann: PyNode | undefined;
        let splat = false;
        switch (p.type) {
          case "identifier": nameNode = p; break;
          case "typed_parameter": {
            const inner = p.namedChildren[0];
            if (inner?.type === "identifier") nameNode = inner;
            else if (inner) { splat = true; nameNode = inner.namedChildren[0] ?? null; }
            ann = p.childForFieldName("type") ?? undefined;
            break;
          }
          case "default_parameter": nameNode = p.childForFieldName("name"); break;
          case "typed_default_parameter": nameNode = p.childForFieldName("name"); ann = p.childForFieldName("type") ?? undefined; break;
          case "list_splat_pattern": case "dictionary_splat_pattern": splat = true; nameNode = p.namedChildren[0] ?? null; break;
          case "tuple_pattern": bindTarget(p, { kind: "param" }); first = false; continue;
          default: continue; // separators, comments
        }
        if (nameNode?.type === "identifier") {
          add(nameNode.text, { kind: "param", ann });
          if (first && !splat) info.firstParam = nameNode.text;
        }
        first = false;
      }
    };

    const stack: [PyNode, boolean][] = [];
    const pushChildren = (n: PyNode, comp: boolean): void => {
      const kids = n.namedChildren; // fetched once: each access builds the whole array
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], comp]);
    };

    if (kind === "module") pushChildren(scope, false);
    else if (kind === "function") { addParams(scope.childForFieldName("parameters")); const b = scope.childForFieldName("body"); if (b) pushChildren(b, false); }
    else if (kind === "lambda") { addParams(scope.childForFieldName("parameters")); const b = scope.childForFieldName("body"); if (b) stack.push([b, false]); }
    else if (kind === "class") { const b = scope.childForFieldName("body"); if (b) pushChildren(b, false); }
    else {
      for (const c of scope.namedChildren) if (c.type === "for_in_clause") bindTarget(c.childForFieldName("left"), { kind: "var" });
    }

    const rhsEntry = (rhs: PyNode | null, ann?: PyNode): Entry =>
      isDynamicImport(rhs) ? { kind: "opaque" } : rhs?.type === "lambda" && !ann ? { kind: "lambda" } : { kind: "var", ann, rhs: rhs ?? undefined };

    while (kind !== "comp" && stack.length) {
      const [n, comp] = stack.pop()!;
      switch (n.type) {
        case "function_definition": {
          const nm = n.childForFieldName("name");
          if (nm && !comp) add(nm.text, { kind: "def" });
          continue;
        }
        case "class_definition": {
          const nm = n.childForFieldName("name");
          if (nm && !comp) add(nm.text, { kind: "class", name: nm.text });
          continue;
        }
        case "lambda": continue;
        case "list_comprehension": case "set_comprehension": case "dictionary_comprehension": case "generator_expression":
          pushChildren(n, true);
          continue;
        case "named_expression": {
          const nm = n.childForFieldName("name");
          const val = n.childForFieldName("value");
          if (nm) add(nm.text, rhsEntry(val));
          if (val) stack.push([val, comp]);
          continue;
        }
        default: break;
      }
      if (comp) { pushChildren(n, true); continue; }
      switch (n.type) {
        case "global_statement": for (const c of n.namedChildren) info.globals.add(c.text); continue;
        case "nonlocal_statement": for (const c of n.namedChildren) info.nonlocals.add(c.text); continue;
        case "import_statement": case "import_from_statement":
          for (const imp of importsOfStatement(n, this.up)) add(imp.local, { kind: "import", imp });
          continue;
        case "assignment": {
          const left = n.childForFieldName("left");
          const right = n.childForFieldName("right");
          const ann = n.childForFieldName("type") ?? undefined;
          if (left?.type === "identifier") add(left.text, rhsEntry(right, ann));
          else bindTarget(left, { kind: "var" });
          if (right) stack.push([right, false]);
          continue;
        }
        case "augmented_assignment": {
          const left = n.childForFieldName("left");
          if (left?.type === "identifier") add(left.text, { kind: "var" });
          const right = n.childForFieldName("right");
          if (right) stack.push([right, false]);
          continue;
        }
        case "for_statement": bindTarget(n.childForFieldName("left"), { kind: "var" }); break;
        case "as_pattern": {
          const alias = n.childForFieldName("alias");
          if (alias) bindTarget(alias, { kind: "var" });
          break;
        }
        case "delete_statement":
          for (const c of n.namedChildren) bindTarget(c.type === "expression_list" ? null : c, { kind: "var" });
          break;
        case "case_pattern": {
          // pattern captures bind names; we cannot tell captures from class references, so be conservative
          const idents: PyNode[] = [];
          const walk = [n];
          while (walk.length) { const x = walk.pop()!; if (x.type === "identifier") idents.push(x); for (const c of x.namedChildren) walk.push(c); }
          for (const i of idents) add(i.text, { kind: "opaque" });
          continue;
        }
        default: break;
      }
      pushChildren(n, false);
    }

    const moduleGlobals = kind === "module" ? this.globalSet() : null;
    for (const [name, entry] of pending) {
      if (info.globals.has(name) || info.nonlocals.has(name)) continue;
      let list = info.entries.get(name);
      if (!list) info.entries.set(name, (list = []));
      list.push(entry);
    }
    if (moduleGlobals) for (const g of moduleGlobals) {
      let list = info.entries.get(g);
      if (!list) info.entries.set(g, (list = []));
      list.push({ kind: "opaque" });
    }
    return info;
  }

  /** The scope that binds `name` as seen from `node`, or null (builtin, star import, undefined). */
  lookup(node: PyNode, name: string): { info: ScopeInfo; entries: Entry[] } | null {
    const start = enclosingScope(node, this.up);
    let perScope = this.lookups.get(start.id);
    if (!perScope) this.lookups.set(start.id, (perScope = new Map()));
    const cached = perScope.get(name);
    if (cached !== undefined) return cached;
    const result = this.lookupFrom(start, name);
    perScope.set(name, result);
    return result;
  }

  private lookupFrom(start: PyNode, name: string): { info: ScopeInfo; entries: Entry[] } | null {
    let scope: PyNode | null = start;
    let isStart = true;
    while (scope) {
      const info = this.scopeInfo(scope);
      if (info.kind === "class" && !isStart) {
        // class bodies are invisible to nested functions
      } else if (info.globals.has(name)) {
        const mod = this.rootNode;
        const mi = this.scopeInfo(mod);
        const e = mi.entries.get(name);
        return e ? { info: mi, entries: e } : null;
      } else if (info.nonlocals.has(name)) {
        // resolved by an enclosing function scope
      } else {
        const e = info.entries.get(name);
        if (e) return { info, entries: e };
      }
      if (scope.type === "module") return null;
      scope = enclosingScope(scope, this.up);
      isStart = false;
      if (scope.id === this.rootNode.id && info.kind === "module") return null;
    }
    return null;
  }

  // ---- bindings

  private resolved(r: PyResolved): Binding {
    if (r.kind === "module") return r.files.length ? { kind: "module", files: r.files } : { kind: "unknown" };
    return r.kind === "package" ? { kind: "package" } : { kind: "unknown" };
  }

  /** Binding of an import, optionally followed by an attribute chain (`a.b.c` for `import a`). */
  importBinding(imp: PyImport, chain: string[] = []): Binding {
    if (imp.star) return { kind: "unknown" };
    const key = `${imp.level}|${imp.module}|${imp.name ?? ""}|${imp.local}|${chain.join(".")}`;
    const hit = this.bindingCache.get(key);
    if (hit) return hit;
    let out: Binding;
    try {
      if (imp.name === undefined) {
        // `import a.b` binds only `a`; `import a.b as c` binds a.b
        const modParts = imp.module.split(".");
        const base = modParts.length > 1 && modParts[0] === imp.local ? [imp.local] : modParts;
        out = { kind: "unknown" };
        for (let k = chain.length; k >= 0; k--) {
          const r = this.resolved(resolveImport({ ...imp, module: [...base, ...chain.slice(0, k)].join("."), name: undefined }, this.filePath, this.worktreeRoot));
          if (r.kind === "module" || r.kind === "package") { out = r; break; }
        }
      } else if (chain.length === 0) {
        out = this.resolved(resolveImport(imp, this.filePath, this.worktreeRoot));
      } else {
        const base = [...(imp.module ? imp.module.split(".") : []), imp.name];
        out = { kind: "unknown" };
        for (let k = chain.length; k >= 0; k--) {
          const sub = [...base, ...chain.slice(0, k)];
          const r = this.resolved(resolveImport({ local: imp.local, module: sub.join("."), level: imp.level }, this.filePath, this.worktreeRoot));
          if (r.kind === "module" || r.kind === "package") { out = r; break; }
        }
        if (out.kind === "unknown") {
          // fall back on the plain import: a package root stays a package whatever the attributes
          const root = this.resolved(resolveImport(imp, this.filePath, this.worktreeRoot));
          if (root.kind === "package") out = root;
        }
      }
    } catch {
      out = { kind: "unknown" };
    }
    this.bindingCache.set(key, out);
    return out;
  }

  private combine(bs: Binding[]): Binding {
    if (bs.length === 0) return { kind: "unknown" };
    if (bs.length === 1) return bs[0];
    if (bs.some((b) => b.kind !== "module" && b.kind !== "package")) return { kind: "unknown" };
    const mods = bs.filter((b): b is Extract<Binding, { kind: "module" }> => b.kind === "module");
    if (mods.length) return { kind: "module", files: [...new Set(mods.flatMap((m) => m.files))] };
    return { kind: "package" };
  }

  private isImportOnly(entries: Entry[]): boolean {
    return entries.every((e) => e.kind === "import");
  }

  /** Every (reported name, binding) a call to identifier `name` at `node` may be. */
  private directCache = new Map<number, Map<string, DirectResolution[]>>();

  resolveDirect(node: PyNode, name: string): DirectResolution[] {
    const start = enclosingScope(node, this.up);
    let per = this.directCache.get(start.id);
    if (!per) this.directCache.set(start.id, (per = new Map()));
    const hit = per.get(name);
    if (hit) return hit;
    const out = this.resolveDirectUncached(node, name);
    per.set(name, out);
    return out;
  }

  private resolveDirectUncached(node: PyNode, name: string): DirectResolution[] {
    const res = this.lookup(node, name);
    if (!res) return [{ reported: name, binding: PY_BUILTINS.has(name) && !this.hasStarImport() ? { kind: "package" } : { kind: "unknown" } }];
    const { info, entries } = res;
    const imports = entries.filter((e) => e.kind === "import" && e.imp && !e.imp.star);
    if (imports.length === entries.length) {
      const groups = new Map<string, Binding[]>();
      for (const e of imports) {
        const imp = e.imp!;
        const reported = (imp.name !== undefined ? this.reexported.get(imp.name) : undefined) ?? imp.name ?? name;
        const b: Binding = imp.name === undefined ? { kind: "unknown" } : this.importBinding(imp);
        const g = groups.get(reported);
        if (g) g.push(b);
        else groups.set(reported, [b]);
      }
      return [...groups].map(([reported, bs]) => ({ reported, binding: this.combine(bs) }));
    }
    const out: DirectResolution[] = [];
    if (imports.length) for (const r of new Set(imports.map((e) => e.imp!.name ?? name))) if (r !== name) out.push({ reported: r, binding: { kind: "unknown" } });
    const others = entries.filter((e) => e.kind !== "import");
    let binding: Binding;
    if (imports.length) binding = { kind: "unknown" };
    else if (info.kind === "module") binding = others.every((e) => e.kind === "def" || e.kind === "class" || e.kind === "lambda") ? { kind: "local" } : { kind: "unknown" };
    else binding = others.some((e) => e.kind === "opaque") ? { kind: "unknown" } : { kind: "local" };
    out.push({ reported: name, binding });
    return out;
  }

  // ---- types

  private typeOfName(name: string, ctx: PyNode): TypeRes {
    const res = this.lookup(ctx, name);
    const t = emptyTypes();
    if (!res) {
      if (LIB_TYPES.has(name)) t.external = true;
      else if (name === "Any" || name === "object" || name === "Self" || name === "Callable") return UNKNOWN_TYPES();
      else t.names.add(name);
      return t;
    }
    const { entries } = res;
    for (const e of entries) {
      if (e.kind === "class") t.names.add(e.name ?? name);
      else if (e.kind === "import" && e.imp && !e.imp.star) {
        const imp = e.imp;
        if (TYPING_MODULES.has(imp.module) && imp.level === 0) return UNKNOWN_TYPES();
        if (imp.name === undefined) return UNKNOWN_TYPES(); // a module used as a type
        const b = this.importBinding(imp);
        if (b.kind === "package") t.external = true;
        else t.names.add(imp.name);
      } else return UNKNOWN_TYPES();
    }
    return t;
  }

  /** Types named by an annotation expression. */
  annotationTypes(node: PyNode, ctx: PyNode = node, depth = 0): TypeRes {
    if (depth > 8) return UNKNOWN_TYPES();
    const n = unwrapParens(node);
    switch (n.type) {
      case "type": return n.namedChildren[0] ? this.annotationTypes(n.namedChildren[0], ctx, depth + 1) : UNKNOWN_TYPES();
      case "identifier": { const t = this.typeOfName(n.text, ctx); t.ctorOnly = false; return t; }
      case "none": return emptyTypes();
      case "attribute": {
        const root = leftmostIdentifier(n);
        const last = n.childForFieldName("attribute")?.text;
        if (!root || !last) return UNKNOWN_TYPES();
        const res = this.lookup(ctx, root);
        const t = emptyTypes();
        t.ctorOnly = false;
        if (res && res.entries.every((e) => e.kind === "import") && res.entries[0].imp) {
          const imp = res.entries[0].imp;
          if (TYPING_MODULES.has(imp.module) && imp.level === 0) return UNKNOWN_TYPES();
          const chain: string[] = [];
          let c: PyNode | null = n.childForFieldName("object");
          while (c && c.type === "attribute") { chain.unshift(c.childForFieldName("attribute")!.text); c = c.childForFieldName("object"); }
          if (this.importBinding(imp, chain).kind === "package") { t.external = true; return t; }
        }
        t.names.add(last);
        return t;
      }
      case "binary_operator": {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        if (!l || !r) return UNKNOWN_TYPES();
        const t = this.annotationTypes(l, ctx, depth + 1);
        mergeTypes(t, this.annotationTypes(r, ctx, depth + 1));
        t.ctorOnly = false;
        return t;
      }
      case "generic_type": case "subscript": {
        const head = n.type === "generic_type" ? n.namedChildren[0] : n.childForFieldName("value");
        let args: PyNode[];
        if (n.type === "generic_type") args = (n.namedChildren.find((c) => c.type === "type_parameter")?.namedChildren ?? []);
        else args = n.childrenForFieldName("subscript");
        if (!head) return UNKNOWN_TYPES();
        const headName = head.type === "identifier" ? head.text : head.type === "attribute" ? head.childForFieldName("attribute")?.text : undefined;
        if (headName === "Optional" || headName === "Union") {
          const t = emptyTypes();
          t.ctorOnly = false;
          for (const a of args) mergeTypes(t, this.annotationTypes(a, ctx, depth + 1));
          return t;
        }
        if (headName && WRAPPER_FIRST.has(headName)) return args[0] ? this.annotationTypes(args[0], ctx, depth + 1) : UNKNOWN_TYPES();
        if (headName === "Literal") { const t = emptyTypes(); t.external = true; t.ctorOnly = false; return t; }
        return this.annotationTypes(head, ctx, depth + 1);
      }
      case "string": {
        const text = n.namedChildren.filter((c) => c.type === "string_content").map((c) => c.text).join("");
        if (!text.trim() || n.namedChildren.some((c) => c.type === "interpolation")) return UNKNOWN_TYPES();
        try {
          const tree = parsePython(text.trim());
          const stmt = tree.rootNode.namedChildren[0];
          const expr = stmt?.type === "expression_statement" ? stmt.namedChildren[0] : null;
          if (!expr || tree.rootNode.hasError || tree.rootNode.namedChildCount !== 1) return UNKNOWN_TYPES();
          return this.annotationTypes(expr, ctx, depth + 1);
        } catch {
          return UNKNOWN_TYPES();
        }
      }
      default: return UNKNOWN_TYPES();
    }
  }

  /** Types of the value a call `callee(...)` constructs; unknown when the callee is a plain function. */
  private ctorTypes(callee: PyNode, depth: number): TypeRes {
    const c = unwrapParens(callee);
    if (c.type === "identifier") {
      const res = this.lookup(c, c.text);
      const t = emptyTypes();
      if (!res) {
        if (LIB_TYPES.has(c.text) || LIB_CALLS.has(c.text)) t.external = true;
        else if (/^[a-z_]/.test(c.text)) return UNKNOWN_TYPES(); // an unresolved function call, not a construction
        else t.names.add(c.text);
        return t;
      }
      for (const e of res.entries) {
        if (e.kind === "class") t.names.add(e.name ?? c.text);
        else if (e.kind === "import" && e.imp && !e.imp.star && e.imp.name !== undefined) {
          if (this.importBinding(e.imp).kind === "package") t.external = true;
          else t.names.add(e.imp.name);
        } else return UNKNOWN_TYPES();
      }
      return t;
    }
    if (c.type === "attribute") {
      const root = leftmostIdentifier(c);
      const last = c.childForFieldName("attribute")?.text;
      if (last === "import_module") return UNKNOWN_TYPES();
      if (!root || !last || depth > 8) return UNKNOWN_TYPES();
      const res = this.lookup(c, root);
      if (!res || !res.entries.every((e) => e.kind === "import" && e.imp)) return UNKNOWN_TYPES();
      const chain: string[] = [];
      let o: PyNode | null = c.childForFieldName("object");
      while (o && o.type === "attribute") { chain.unshift(o.childForFieldName("attribute")!.text); o = o.childForFieldName("object"); }
      if (!o || o.type !== "identifier") return UNKNOWN_TYPES();
      const t = emptyTypes();
      const bs = res.entries.map((e) => this.importBinding(e.imp!, chain));
      if (bs.every((b) => b.kind === "package")) t.external = true;
      else t.names.add(last);
      return t;
    }
    return UNKNOWN_TYPES();
  }

  private exprTypes(rhs: PyNode, depth: number): TypeRes {
    if (depth > 4) return UNKNOWN_TYPES();
    const n = unwrapParens(rhs);
    switch (n.type) {
      case "none": return emptyTypes();
      case "call": { const f = n.childForFieldName("function"); return f ? this.ctorTypes(f, depth) : UNKNOWN_TYPES(); }
      case "identifier": {
        const res = this.lookup(n, n.text);
        return res ? this.typesOfEntries(res.entries, depth + 1) : UNKNOWN_TYPES();
      }
      case "boolean_operator": case "conditional_expression": {
        const t = emptyTypes();
        for (const c of n.namedChildren) {
          if (n.type === "conditional_expression" && c.id === n.namedChildren[1]?.id) continue; // the condition
          mergeTypes(t, this.exprTypes(c, depth + 1));
        }
        return t;
      }
      default: return UNKNOWN_TYPES();
    }
  }

  typesOfEntries(entries: Entry[], depth = 0): TypeRes {
    const t = emptyTypes();
    for (const e of entries) {
      if (e.kind === "class") t.names.add(e.name!);
      else if ((e.kind === "var" || e.kind === "param") && e.ann) { const a = this.annotationTypes(e.ann); a.ctorOnly = false; mergeTypes(t, a); }
      else if (e.kind === "var" && e.rhs) mergeTypes(t, this.exprTypes(e.rhs, depth));
      else return UNKNOWN_TYPES();
      if (t.unknown) return t;
    }
    return t;
  }

  // ---- classes

  /** Class node and kind of method `fn`, when `fn` is defined directly in a class body. */
  private methodOf(fn: PyNode): { cls: PyNode; kind: "self" | "cls" | "static" } | null {
    let p: PyNode | null = this.up(fn);
    const decorators: string[] = [];
    if (p?.type === "decorated_definition") {
      for (const d of p.namedChildren) if (d.type === "decorator") decorators.push(d.text.replace(/^@\s*/, "").replace(/\(.*$/s, ""));
      p = p ? this.up(p) : null;
    }
    const pp = p ? this.up(p) : null;
    if (p?.type !== "block" || pp?.type !== "class_definition") return null;
    const name = fn.childForFieldName("name")?.text ?? "";
    let kind: "self" | "cls" | "static" = "self";
    if (decorators.some((d) => /(^|\.)staticmethod$/.test(d))) kind = "static";
    else if (decorators.some((d) => /(^|\.)classmethod$/.test(d)) || name === "__new__" || name === "__init_subclass__" || name === "__class_getitem__") kind = "cls";
    return { cls: pp, kind };
  }

  /** Attributes assigned on `self` / the class body of one class: attr -> evidence entries. */
  private classAttrs(cls: PyNode): Map<string, Entry[]> {
    let m = this.classAttrCache.get(cls.id);
    if (m) return m;
    m = new Map();
    this.classAttrCache.set(cls.id, m);
    const add = (attr: string, e: Entry): void => {
      const l = m!.get(attr);
      if (l) l.push(e);
      else m!.set(attr, [e]);
    };
    const record = (attr: string, left: PyNode, assignment: PyNode): void => {
      const ann = assignment.childForFieldName("type") ?? undefined;
      const rhs = assignment.childForFieldName("right") ?? undefined;
      if (assignment.type !== "assignment") add(attr, { kind: "opaque" });
      else if (!ann && !rhs) add(attr, { kind: "opaque" });
      else add(attr, { kind: "var", ann, rhs });
      void left;
    };
    const body = cls.childForFieldName("body");
    for (const st of body?.namedChildren ?? []) {
      if (st.type === "expression_statement") {
        const a = st.namedChildren[0];
        if (a?.type === "assignment" || a?.type === "augmented_assignment") {
          const left = a.childForFieldName("left");
          if (left?.type === "identifier") record(left.text, left, a);
        }
      }
      const fn = st.type === "decorated_definition" ? st.childForFieldName("definition") : st;
      if (fn?.type !== "function_definition") continue;
      const info = this.scopeInfo(fn);
      const self = info.firstParam;
      if (!self || this.methodOf(fn)?.kind === "static") continue;
      const fbody = fn.childForFieldName("body");
      if (!fbody) continue;
      const stack: PyNode[] = [fbody];
      while (stack.length) {
        const n = stack.pop()!;
        if (n.type === "class_definition") continue;
        if (n.type === "assignment" || n.type === "augmented_assignment") {
          const left = n.childForFieldName("left");
          if (left?.type === "attribute" && left.childForFieldName("object")?.text === self) record(left.childForFieldName("attribute")!.text, left, n);
          else if (left && (left.type === "pattern_list" || left.type === "tuple_pattern" || left.type === "list_pattern")) {
            for (const c of left.namedChildren) if (c.type === "attribute" && c.childForFieldName("object")?.text === self) add(c.childForFieldName("attribute")!.text, { kind: "opaque" });
          }
        } else if (n.type === "for_statement" || n.type === "as_pattern") {
          const t = n.type === "for_statement" ? n.childForFieldName("left") : n.childForFieldName("alias");
          const stackT: PyNode[] = t ? [t] : [];
          while (stackT.length) {
            const x = stackT.pop()!;
            if (x.type === "attribute" && x.childForFieldName("object")?.text === self) add(x.childForFieldName("attribute")!.text, { kind: "opaque" });
            for (const c of x.namedChildren) stackT.push(c);
          }
        }
        for (const c of n.namedChildren) stack.push(c);
      }
    }
    return m;
  }

  /** Types of `self.attr` inside class `cls`; null when the file gives no evidence. */
  attrTypes(cls: PyNode, attr: string, depth = 0): TypeRes | null {
    const entries = this.classAttrs(cls).get(attr);
    if (entries) {
      const t = this.typesOfEntries(entries);
      return t.unknown || (t.names.size === 0 && !t.external) ? null : t;
    }
    if (depth > 4) return null;
    // inherited from a base defined in this file
    const bases = cls.childForFieldName("superclasses")?.namedChildren.filter((c) => c.type !== "keyword_argument" && c.type !== "comment") ?? [];
    if (bases.length === 0) return null;
    let found: TypeRes | null = null;
    for (const b of bases) {
      if (b.type !== "identifier") return null;
      const nodes = this.classesNamed(b.text);
      if (nodes.length === 0) return null;
      for (const nd of nodes) {
        if (nd.id === cls.id) return null;
        const t = this.attrTypes(nd, attr, depth + 1);
        if (t) { if (found) mergeTypes(found, t); else found = t; }
      }
    }
    return found;
  }

  // ---- usages

  private info(form: PyReceiverInfo["form"], extra: Partial<PyReceiverInfo> = {}): PyReceiverInfo {
    return { form, ...extra };
  }

  private typedInfo(t: TypeRes, extra: Partial<PyReceiverInfo> = {}): { binding: Binding; py: PyReceiverInfo } | null {
    if (t.unknown) return null;
    const names = [...t.names];
    if (names.length === 0) return t.external ? { binding: { kind: "package" }, py: this.info("other", extra) } : null;
    return { binding: { kind: "local" }, py: this.info(t.ctorOnly ? "instance" : "annotated", { ...extra, className: names[0], typeNames: names }) };
  }

  private nearestClassName(node: PyNode): string | undefined {
    for (let p = this.up(node); p; p = this.up(p)) if (p.type === "class_definition") return p.childForFieldName("name")?.text;
    return undefined;
  }

  /** Receiver evidence for the object of a member call. */
  analyzeReceiver(objectNode: PyNode): { receiver?: string; binding: Binding; py: PyReceiverInfo } {
    const obj = unwrapParens(objectNode);
    const receiver = leftmostIdentifier(obj);
    const unknown: Binding = { kind: "unknown" };

    if (obj.type === "identifier") return { receiver, ...this.identReceiver(obj) };

    if (obj.type === "attribute") {
      const chain: string[] = [];
      let o: PyNode | null = obj;
      while (o && o.type === "attribute") { chain.unshift(o.childForFieldName("attribute")!.text); o = o.childForFieldName("object"); }
      o = o ? unwrapParens(o) : o;
      if (o?.type === "identifier") {
        const res = this.lookup(o, o.text);
        if (res && res.entries.every((e) => e.kind === "import") && res.entries.every((e) => e.imp && !e.imp.star)) {
          const binding = this.combine(res.entries.map((e) => this.importBinding(e.imp!, chain)));
          return { receiver, binding, py: this.info("chain") };
        }
        if (chain.length === 1) {
          const self = this.selfLike(o);
          if (self && !this.isNarrowed(chain[0])) {
            const t = this.attrTypes(self.cls, chain[0]);
            const encl = self.cls.childForFieldName("name")?.text;
            const typed = t ? this.typedInfo(t, { enclosingClass: encl }) : null;
            if (typed) return { receiver, ...typed };
            return { receiver, binding: { kind: "local" }, py: this.info("chain", { enclosingClass: encl }) };
          }
        }
        const b: Binding = res && res.info.kind !== "module" ? { kind: "local" } : unknown;
        return { receiver, binding: res ? b : unknown, py: this.info("chain") };
      }
      return { receiver, binding: unknown, py: this.info("chain") };
    }

    if (obj.type === "call") {
      const fn = obj.childForFieldName("function");
      if (fn?.type === "identifier" && fn.text === "super" && !this.lookup(fn, "super")) {
        const arg = obj.childForFieldName("arguments")?.namedChildren[0];
        const encl = arg ? (arg.type === "identifier" ? arg.text : arg.type === "attribute" ? arg.childForFieldName("attribute")?.text : undefined) : this.nearestClassName(obj);
        return { receiver: "super", binding: unknown, py: this.info("super", encl ? { enclosingClass: encl } : {}) };
      }
      if (fn) {
        const t = this.ctorTypes(fn, 0);
        const typed = this.typedInfo(t);
        if (typed) return { receiver, binding: typed.binding.kind === "package" ? typed.binding : unknown, py: typed.py };
      }
      return { receiver, binding: unknown, py: this.info("chain") };
    }
    if (obj.type === "subscript") return { receiver, binding: unknown, py: this.info("chain") };
    return { receiver, binding: unknown, py: this.info("other") };
  }

  private starImport?: boolean;
  private hasStarImport(): boolean {
    return (this.starImport ??= pyQuery(`(wildcard_import) @w`).matches(this.rootNode).length > 0);
  }

  /** The `x` of `name = x.name` when every binding of `name` visible from `node` is such an assignment. */
  boundMethodReceiver(node: PyNode, name: string): PyNode | null {
    const res = this.lookup(node, name);
    if (!res || res.entries.length === 0) return null;
    let obj: PyNode | null = null;
    for (const e of res.entries) {
      const r = e.kind === "var" ? e.rhs : undefined;
      const rhs = r ? unwrapParens(r) : null;
      if (!rhs || rhs.type !== "attribute" || rhs.childForFieldName("attribute")?.text !== name) return null;
      obj = rhs.childForFieldName("object");
    }
    return obj;
  }

  /** `self`/`cls` parameter of a method (or closure over one): the class it stands for. */
  private selfLike(id: PyNode): { cls: PyNode; form: "self" | "cls" } | null {
    const res = this.lookup(id, id.text);
    if (!res || res.info.kind !== "function") return null;
    if (res.entries.length !== 1 || res.entries[0].kind !== "param") return null;
    if (res.info.firstParam !== id.text) return null;
    const m = this.methodOf(res.info.node);
    if (!m || m.kind === "static") return null;
    return { cls: m.cls, form: m.kind };
  }

  private identReceiver(id: PyNode): { binding: Binding; py: PyReceiverInfo } {
    const name = id.text;
    const res = this.lookup(id, name);
    const unknown: Binding = { kind: "unknown" };
    if (!res) return { binding: unknown, py: this.info("chain") }; // undefined here: star import or builtin, cannot tell
    const { info, entries } = res;

    if (entries.every((e) => e.kind === "import" && e.imp && !e.imp.star)) {
      const imps = entries.map((e) => e.imp!);
      const binding = this.combine(imps.map((i) => this.importBinding(i)));
      const named = imps.filter((i) => i.name !== undefined);
      return { binding, py: named.length === imps.length ? this.info("instance", { className: named[0].name }) : this.info("chain") };
    }
    if (entries.some((e) => e.kind === "import")) return { binding: unknown, py: this.info("chain") };

    const self = this.selfLike(id);
    if (self) {
      const encl = self.cls.childForFieldName("name")?.text;
      return { binding: { kind: "local" }, py: this.info(self.form, encl ? { enclosingClass: encl } : {}) };
    }

    if (entries.some((e) => e.kind === "opaque")) return { binding: unknown, py: this.info("chain") };

    const localBinding: Binding = info.kind === "module" && entries.some((e) => e.kind === "var" || e.kind === "opaque") && !entries.every((e) => e.kind === "class") ? unknown : { kind: "local" };
    if (!this.isNarrowed(name)) {
      const typed = this.typedInfo(this.typesOfEntries(entries));
      if (typed) return typed.binding.kind === "package" ? typed : { binding: { kind: "local" }, py: typed.py };
    }
    return { binding: localBinding, py: this.info("other") };
  }
}

// ------------------------------------------------------------------ public API

function escapeForRegex(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Plain `from m import Y` imports whose target module renames a wanted symbol to Y (`X as Y`).
 * One level only; the scan reads each candidate file at most once per call and skips large ones.
 */
function reexportAliases(rootNode: PyNode, wanted: Set<string>, filePath: string, root: string): Map<string, string> {
  const out = new Map<string, string>();
  const wantedAlt = [...wanted].map(escapeForRegex).join("|");
  const fromImports = pyQuery(`(import_from_statement) @s`).matches(rootNode).flatMap((m) => importsOfStatement(m.captures[0].node, (n) => n.parent));
  for (const imp of fromImports) {
    if (!imp.name || wanted.has(imp.name) || out.has(imp.name)) continue;
    let files: string[] = [];
    try {
      const r = resolveImport({ local: imp.local, module: imp.module, level: imp.level }, filePath, root);
      if (r.kind === "module") files = r.files.slice(0, 8);
    } catch {
      continue;
    }
    const re = new RegExp(`\\b(${wantedAlt})\\s+as\\s+${escapeForRegex(imp.name)}\\b`);
    for (const f of files) {
      try {
        const abs = join(root, f);
        if (statSync(abs).size > 1024 * 1024) continue;
        const m = re.exec(readFileSync(abs, "utf8"));
        if (m) { out.set(imp.name, m[1]); break; }
      } catch {
        // unreadable: no alias evidence
      }
    }
  }
  return out;
}

export function findPythonUsagesInFile(filePath: string, names: string[], root: string, index?: PyClassIndex): UsageLocation[] {
  if (names.length === 0) return [];
  const tree = parsePython(readFileSync(filePath, "utf8"));
  const rootNode = tree.rootNode;
  if (index) indexPythonTree(rootNode, index);

  const wanted = new Set(names);
  // `from m import foo as f`: calls to f are usages of foo
  const aliases = new Set<string>();
  for (const m of pyQuery(`(import_from_statement name: (aliased_import name: (dotted_name) @n alias: (identifier) @a))`).matches(rootNode)) {
    const n = m.captures.find((c) => c.name === "n")!.node.text;
    const a = m.captures.find((c) => c.name === "a")!.node.text;
    if (wanted.has(n)) aliases.add(a);
  }
  // `from pkg import Motor` where pkg/__init__.py says `from .core import Engine as Motor`
  const reexported = reexportAliases(rootNode, wanted, filePath, root);
  for (const a of reexported.keys()) aliases.add(a);
  const pattern = `^(${[...wanted, ...aliases].map(escapeForRegex).join("|")})$`;
  const query = pyQuery(`
    (call function: (identifier) @direct (#match? @direct "${pattern}"))
    (call function: (attribute attribute: (identifier) @member (#match? @member "${pattern}")))
    (decorator (identifier) @direct (#match? @direct "${pattern}"))
    (decorator (attribute attribute: (identifier) @member (#match? @member "${pattern}")))
  `);

  const analyzer = new Analyzer(filePath, rootNode, root);
  analyzer.reexported = reexported;
  const usages: UsageLocation[] = [];
  const seen = new Set<number>();
  for (const match of query.matches(rootNode)) {
    for (const capture of match.captures) {
      const node = capture.node;
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      const line = node.startPosition.row + 1;
      const text = node.text;
      if (capture.name === "direct") {
        // `add_row = table.add_row; add_row(...)`: a call through a bound-method alias is a member call
        const bound = wanted.has(text) ? analyzer.boundMethodReceiver(node, text) : null;
        if (bound) {
          const a = analyzer.analyzeReceiver(bound);
          usages.push({ name: text, filePath, line, style: "member", receiver: a.receiver, binding: a.binding, py: a.py });
          continue;
        }
        for (const r of analyzer.resolveDirect(node, text)) {
          if (!wanted.has(r.reported)) continue;
          usages.push({ name: r.reported, filePath, line, style: "direct", binding: r.binding });
        }
      } else if (wanted.has(text)) {
        const attr = analyzer.up(node);
        const object = attr?.childForFieldName("object");
        if (!object) continue;
        const a = analyzer.analyzeReceiver(object);
        usages.push({ name: text, filePath, line, style: "member", receiver: a.receiver, binding: a.binding, py: a.py });
      }
    }
  }
  usages.sort((x, y) => x.line - y.line);
  return usages;
}
