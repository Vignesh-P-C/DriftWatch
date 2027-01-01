import type Parser from "tree-sitter";

type Node = Parser.SyntaxNode;

export interface PyImport {
  /** Name bound in the importing file ("*" for star imports). */
  local: string;
  /** Dotted module as written: "pkg.sub" (may be "" for `from . import x`). */
  module: string;
  /** Number of leading dots: 0 absolute, 1 `.`, 2 `..`. */
  level: number;
  /** For `from module import name [as local]`: the imported name; absent for `import module [as local]`. */
  name?: string;
  /** `from module import *` (local is "*"). */
  star?: boolean;
  /** Under `if TYPE_CHECKING:`. */
  typeOnly?: boolean;
  /** `import a.b as c` (true) as opposed to `import a.b` which binds only `a`. */
  aliased?: boolean;
  /**
   * Other bindings of the same local name that may be the live one at runtime
   * (try/except ImportError fallbacks, if/else branches, several `import a.x` / `import a.y`
   * statements that all bind `a`, and every further `from m import *`). Alternates never nest.
   */
  alternates?: PyImport[];
}

/** Statements that start a new scope: imports inside are not module-level bindings. */
const SCOPE_BOUNDARY = new Set(["function_definition", "class_definition", "decorated_definition", "lambda"]);

/** Compound statements whose body may not run (or may be replaced by a sibling branch). */
const CONDITIONAL = new Set([
  "if_statement",
  "else_clause",
  "try_statement",
  "except_clause",
  "except_group_clause",
  "for_statement",
  "while_statement",
  "match_statement",
  "case_clause",
]);

function dottedText(node: Node): string {
  // identifiers joined by dots; ignores line continuations / comments that may sit inside
  return node.namedChildren
    .filter((c) => c.type === "identifier")
    .map((c) => c.text)
    .join(".");
}

function isTypeCheckingCondition(cond: Node | null): boolean {
  if (!cond) return false;
  let n = cond;
  while (n.type === "parenthesized_expression" && n.namedChildren.length === 1) n = n.namedChildren[0];
  if (n.type === "identifier") return n.text === "TYPE_CHECKING";
  if (n.type === "attribute") return n.childForFieldName("attribute")?.text === "TYPE_CHECKING";
  return false;
}

function sameTarget(a: PyImport, b: PyImport): boolean {
  return a.module === b.module && a.level === b.level && a.name === b.name && a.local === b.local && !!a.star === !!b.star;
}

interface Ctx {
  conditional: boolean;
  typeOnly: boolean;
}

function addBinding(table: Map<string, PyImport>, imp: PyImport, ctx: Ctx): void {
  const key = imp.local;
  const existing = table.get(key);
  if (!existing) {
    table.set(key, imp);
    return;
  }
  const bareDotted = !imp.aliased && !imp.name && !imp.star && imp.module.includes(".") && !existing.aliased && !existing.name && !existing.star;
  if (imp.star || ctx.conditional || bareDotted) {
    // may or may not be the live binding (or, for `import a.x` + `import a.y`, both are): keep every candidate
    const all = [existing, ...(existing.alternates ?? [])];
    if (all.some((e) => sameTarget(e, imp))) return;
    existing.alternates = [...(existing.alternates ?? []), imp];
    return;
  }
  // unconditional later binding at module level rebinds the name for certain
  table.set(key, imp);
}

function collectFromImport(node: Node, ctx: Ctx, out: PyImport[]): void {
  const typeOnly = ctx.typeOnly ? { typeOnly: true } : {};
  if (node.type === "import_statement") {
    for (const child of node.childrenForFieldName("name")) {
      if (child.type === "dotted_name") {
        const module = dottedText(child);
        if (!module) continue;
        out.push({ local: module.split(".")[0], module, level: 0, ...typeOnly });
      } else if (child.type === "aliased_import") {
        const nameNode = child.childForFieldName("name");
        const alias = child.childForFieldName("alias");
        if (!nameNode || !alias) continue;
        out.push({ local: alias.text, module: dottedText(nameNode), level: 0, aliased: true, ...typeOnly });
      }
    }
    return;
  }
  if (node.type === "future_import_statement") {
    for (const child of node.childrenForFieldName("name")) {
      const nameNode = child.type === "aliased_import" ? child.childForFieldName("name") : child;
      const alias = child.type === "aliased_import" ? child.childForFieldName("alias") : null;
      if (!nameNode) continue;
      const name = dottedText(nameNode);
      if (name) out.push({ local: alias?.text ?? name, module: "__future__", level: 0, name, ...typeOnly });
    }
    return;
  }
  if (node.type === "import_from_statement") {
    const moduleNode = node.childForFieldName("module_name");
    let module = "";
    let level = 0;
    if (moduleNode?.type === "relative_import") {
      for (const c of moduleNode.namedChildren) {
        if (c.type === "import_prefix") level = c.text.replace(/[^.]/g, "").length;
        else if (c.type === "dotted_name") module = dottedText(c);
      }
    } else if (moduleNode) {
      module = dottedText(moduleNode);
    } else {
      return;
    }
    if (node.namedChildren.some((c) => c.type === "wildcard_import")) {
      out.push({ local: "*", module, level, star: true, ...typeOnly });
      return;
    }
    for (const child of node.childrenForFieldName("name")) {
      if (child.type === "dotted_name") {
        const name = dottedText(child);
        if (name) out.push({ local: name, module, level, name, ...typeOnly });
      } else if (child.type === "aliased_import") {
        const nameNode = child.childForFieldName("name");
        const alias = child.childForFieldName("alias");
        if (!nameNode || !alias) continue;
        out.push({ local: alias.text, module, level, name: dottedText(nameNode), ...typeOnly });
      }
    }
  }
}

function walkIf(node: Node, ctx: Ctx, table: Map<string, PyImport>): void {
  const consequence = node.childForFieldName("consequence");
  const inner: Ctx = {
    conditional: true,
    typeOnly: ctx.typeOnly || isTypeCheckingCondition(node.childForFieldName("condition")),
  };
  if (consequence) walk(consequence, inner, table);
  const outer: Ctx = { conditional: true, typeOnly: ctx.typeOnly };
  for (const alt of node.childrenForFieldName("alternative")) {
    if (alt.type === "elif_clause") walkIf(alt, ctx, table);
    else walk(alt, outer, table);
  }
}

function walk(node: Node, ctx: Ctx, table: Map<string, PyImport>): void {
  for (const child of node.namedChildren) {
    const t = child.type;
    if (SCOPE_BOUNDARY.has(t)) continue;
    if (t === "import_statement" || t === "import_from_statement" || t === "future_import_statement") {
      const found: PyImport[] = [];
      collectFromImport(child, ctx, found);
      for (const imp of found) addBinding(table, imp, ctx);
      continue;
    }
    if (t === "if_statement") {
      walkIf(child, ctx, table);
      continue;
    }
    if (CONDITIONAL.has(t)) {
      walk(child, { conditional: true, typeOnly: ctx.typeOnly }, table);
      continue;
    }
    // block, with_statement, finally_clause, expression statements, ...: transparent
    walk(child, ctx, table);
  }
}

/**
 * Module-level import bindings of a Python file, keyed by the local name they bind.
 *
 * Recall over precision: when several candidate bindings exist for one name (try/except ImportError
 * fallbacks, if/else branches, several `import a.x` / `import a.y`) the first is returned and the rest
 * are in `alternates`. Several `from m import *` share the key "*" the same way. An unconditional
 * later import at module level replaces earlier bindings of that name. Function- and class-local
 * imports are not included.
 */
export function collectModuleImports(root: Node): Map<string, PyImport> {
  const table = new Map<string, PyImport>();
  try {
    walk(root, { conditional: false, typeOnly: false }, table);
  } catch {
    // a malformed tree must never take the caller down; return what we have
  }
  return table;
}
