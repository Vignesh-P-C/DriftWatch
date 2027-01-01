import Parser from "tree-sitter";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseSource } from "./parse.js";
import { languageFor, parserFor, queryFor } from "./language.js";
import { walkDirectory } from "./walker.js";
import { analyzeReceiver, ClassIndex, indexTree, ReceiverInfo } from "./receiver.js";
import { findPythonUsagesInFile } from "../python/usages.js";
import type { PyClassIndex } from "../python/classes.js";


/**
 * How a name is bound in the file that uses it. Lets the overlap detector tell
 * apart a call to the symbol that changed from a call to an unrelated symbol
 * that merely shares its name.
 *  - relative: imported from a relative path (e.g. "./util.js")
 *  - package:  imported from a bare module specifier (e.g. "chokidar")
 *  - local:    declared at the top level of the same file
 *  - unknown:  could not be resolved (global, nested scope, require(), ...)
 */
export type Binding =
  | { kind: "relative"; spec: string }
  | { kind: "package" }
  | { kind: "local" }
  | { kind: "module"; files: string[] }
  | { kind: "unknown" };

/** What the syntax of a Python member-call receiver says about its class. */
export interface PyReceiverInfo {
  form: "self" | "cls" | "super" | "instance" | "annotated" | "chain" | "other";
  className?: string;
  enclosingClass?: string;
  typeNames?: string[];
}

/** direct: add(); new: new Foo(); member: obj.add() */
export type CallStyle = "direct" | "new" | "member";

export interface UsageLocation {
  name: string;
  filePath: string;
  line: number;
  style?: CallStyle;
  /** For member calls whose object is a plain identifier (ns.add()), that identifier. */
  receiver?: string;
  /** Binding of `name` (direct/new calls) or of `receiver` (member calls). */
  binding?: Binding;
  /** For member calls: what the syntax of the receiver says about its class (this, new Cls(), `: Cls`, ...). */
  recv?: ReceiverInfo;
  /** Python only: receiver evidence for member calls (see docs/python-support.md). */
  py?: PyReceiverInfo;
}

function escapeForRegex(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildUsageQuery(names: string[], language: unknown): Parser.Query {
  const pattern = `^(${names.map(escapeForRegex).join("|")})$`;

  return queryFor(
    language,
    `
    (call_expression
      function: (identifier) @direct.name
      (#match? @direct.name "${pattern}"))

    (new_expression
      constructor: (identifier) @new.name
      (#match? @new.name "${pattern}"))

    (new_expression
      constructor: (member_expression
        property: (property_identifier) @newmember.name)
      (#match? @newmember.name "${pattern}"))

    (call_expression
      function: (member_expression
        property: (property_identifier) @member.name)
      (#match? @member.name "${pattern}"))
    `
  );
}

const packageJsonCache = new Map<string, Set<string> | null>();

/** Dependency names of the nearest ancestor package.json of `dir`, or null if there is none. Cached. */
function nearestDependencies(dir: string): Set<string> | null {
  const visited: string[] = [];
  let current = dir;
  let result: Set<string> | null = null;
  for (;;) {
    const cached = packageJsonCache.get(current);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    visited.push(current);
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      try {
        const json = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
        const deps = new Set<string>();
        for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          const section = json[field];
          if (section && typeof section === "object") for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
            // workspace:/file:/link: dependencies are local source in this repo, not npm packages
            if (typeof v === "string" && /^(workspace|file|link|portal):/.test(v)) continue;
            deps.add(k);
          }
        }
        result = deps;
        break;
      } catch {
        // unreadable or invalid package.json: keep searching upward
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const d of visited) packageJsonCache.set(d, result);
  return result;
}

/** "pkg", "pkg/sub", "@scope/pkg", "@scope/pkg/sub" -> package name; null if not a valid package specifier. */
function packageNameOf(spec: string): string | null {
  const parts = spec.split("/");
  if (spec.startsWith("@")) {
    return parts.length >= 2 && /^@[\w.-]+$/.test(parts[0]) && /^[\w.-]+$/.test(parts[1])
      ? `${parts[0]}/${parts[1]}`
      : null;
  }
  return /^[A-Za-z0-9_][\w.-]*$/.test(parts[0]) ? parts[0] : null;
}

const BUILTINS = new Set(builtinModules);

/**
 * relative for "./x"; package only when the specifier positively names a node
 * builtin or an npm dependency; everything else (path aliases, baseUrl
 * imports, undeclared names) is unknown, so it is kept rather than dropped.
 */
function classifySpecifier(spec: string, filePath: string | undefined): Binding {
  if (spec.startsWith(".")) return { kind: "relative", spec };
  if (spec.startsWith("node:") || BUILTINS.has(spec)) return { kind: "package" };
  const name = packageNameOf(spec);
  if (!name) return { kind: "unknown" };
  const deps = filePath ? nearestDependencies(dirname(resolve(filePath))) : null;
  if (deps) return deps.has(name) ? { kind: "package" } : { kind: "unknown" };
  // No package.json anywhere above the file: all we can go on is the shape of
  // the specifier. "lib/util" is far more likely a baseUrl import than a package subpath.
  return spec.startsWith("@") || !spec.includes("/") ? { kind: "package" } : { kind: "unknown" };
}

function stripQuotes(text: string): string {
  return text.replace(/^['"`]|['"`]$/g, "");
}

const FUNCTION_LIKE = new Set([
  "arrow_function",
  "function_expression",
  "function",
  "generator_function",
  "class",
]);

function unwrap(node: Parser.SyntaxNode | null): Parser.SyntaxNode | null {
  let n = node;
  while (
    n &&
    (n.type === "parenthesized_expression" ||
      n.type === "await_expression" ||
      n.type === "as_expression" ||
      n.type === "satisfies_expression" ||
      n.type === "non_null_expression" ||
      n.type === "type_assertion")
  ) {
    n = n.type === "type_assertion" ? n.namedChildren[n.namedChildren.length - 1] ?? null : n.namedChildren[0] ?? null;
  }
  return n;
}

/** The module specifier of require("x") / import("x"), if `node` is exactly such a call. */
function moduleCallSpec(node: Parser.SyntaxNode | null): string | undefined {
  const n = unwrap(node);
  if (!n || n.type !== "call_expression") return undefined;
  const fn = n.childForFieldName("function");
  if (!fn || !(fn.type === "import" || (fn.type === "identifier" && fn.text === "require"))) return undefined;
  const arg = n.childForFieldName("arguments")?.namedChildren[0];
  if (!arg || (arg.type !== "string" && arg.type !== "template_string")) return undefined;
  if (arg.type === "template_string" && arg.namedChildren.some((c) => c.type === "template_substitution")) return undefined;
  return stripQuotes(arg.text);
}

/** Names bound by a destructuring pattern. */
function patternNames(pattern: Parser.SyntaxNode, out: string[]): void {
  switch (pattern.type) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      out.push(pattern.text);
      break;
    case "pair_pattern": {
      const v = pattern.childForFieldName("value");
      if (v) patternNames(v, out);
      break;
    }
    case "assignment_pattern":
    case "object_assignment_pattern": {
      const l = pattern.childForFieldName("left");
      if (l) patternNames(l, out);
      break;
    }
    default:
      for (const c of pattern.namedChildren) patternNames(c, out);
  }
}

function topLevelDeclarations(root: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  for (const top of root.namedChildren) {
    const node = top.type === "export_statement" ? top.childForFieldName("declaration") : top;
    if (node) out.push(node);
  }
  return out;
}

/**
 * Maps every locally imported name in a file to how its module classifies.
 * Covers import declarations, `import u = require()`, and top-level
 * `const x = require()/import()` (including `.member` access and
 * destructuring) and `const x = ns.y` aliases of an existing import.
 */
function collectImports(root: Parser.SyntaxNode, filePath?: string): Map<string, Binding> {
  const imports = new Map<string, Binding>();

  for (const node of root.namedChildren) {
    if (node.type !== "import_statement") continue;

    const require = node.namedChildren.find((c) => c.type === "import_require_clause");
    if (require) {
      const id = require.namedChildren.find((c) => c.type === "identifier");
      const src = require.childForFieldName("source") ?? require.namedChildren.find((c) => c.type === "string");
      if (id && src) imports.set(id.text, classifySpecifier(stripQuotes(src.text), filePath));
      continue;
    }

    const source = node.childForFieldName("source");
    if (!source) continue;
    const binding = classifySpecifier(stripQuotes(source.text), filePath);

    for (const child of node.namedChildren) {
      if (child.type !== "import_clause") continue;
      for (const part of child.namedChildren) {
        if (part.type === "identifier") {
          imports.set(part.text, binding); // default import
        } else if (part.type === "namespace_import") {
          const id = part.namedChildren.find((c) => c.type === "identifier");
          if (id) imports.set(id.text, binding); // import * as ns
        } else if (part.type === "named_imports") {
          for (const specifier of part.namedChildren) {
            if (specifier.type !== "import_specifier") continue;
            const local = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name");
            if (local) imports.set(local.text, binding);
          }
        }
      }
    }
  }

  for (const node of topLevelDeclarations(root)) {
    if (node.type !== "lexical_declaration" && node.type !== "variable_declaration") continue;
    for (const declarator of node.namedChildren) {
      if (declarator.type !== "variable_declarator") continue;
      const nameNode = declarator.childForFieldName("name");
      const value = unwrap(declarator.childForFieldName("value"));
      if (!nameNode || !value) continue;

      // const x = require("m") / await import("m") / require("m").member
      let spec = moduleCallSpec(value);
      if (spec === undefined && value.type === "member_expression") {
        spec = moduleCallSpec(value.childForFieldName("object"));
      }
      let binding: Binding | undefined = spec !== undefined ? classifySpecifier(spec, filePath) : undefined;

      // const x = ns.y where ns is an import
      if (!binding && value.type === "member_expression") {
        const obj = value.childForFieldName("object");
        if (obj && obj.type === "identifier") binding = imports.get(obj.text);
      }
      if (!binding) continue;

      const names: string[] = [];
      patternNames(nameNode, names);
      for (const n of names) imports.set(n, binding);
    }
  }

  return imports;
}

const DECLARATION_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
]);

/**
 * Names declared at the top level of a file: functions and classes, plus
 * const/let/var only when initialised with a function or class expression.
 * Any other initialiser (call result, alias, require, ...) is ambiguous and is
 * left out so the usage resolves to unknown and is kept.
 */
function collectLocalDeclarations(root: Parser.SyntaxNode): Set<string> {
  const names = new Set<string>();

  for (const node of topLevelDeclarations(root)) {
    if (DECLARATION_TYPES.has(node.type)) {
      const name = node.childForFieldName("name");
      if (name) names.add(name.text);
    } else if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
      for (const declarator of node.namedChildren) {
        if (declarator.type !== "variable_declarator") continue;
        const name = declarator.childForFieldName("name");
        const value = unwrap(declarator.childForFieldName("value"));
        if (name && name.type === "identifier" && value && FUNCTION_LIKE.has(value.type)) names.add(name.text);
      }
    }
  }

  return names;
}

function resolveBinding(
  name: string,
  imports: Map<string, Binding>,
  locals: Set<string>
): Binding {
  const imported = imports.get(name);
  if (imported !== undefined) return imported;
  if (locals.has(name)) return { kind: "local" };
  return { kind: "unknown" };
}

const SCOPE_FUNCTION_TYPES = new Set([
  "arrow_function", "function_expression", "function", "function_declaration",
  "generator_function", "generator_function_declaration", "method_definition",
]);

/** Leftmost identifier of a member chain: `a` for `a.b.c`. */
function rootIdentifier(node: Parser.SyntaxNode | null): string | undefined {
  let cur = node;
  while (cur && cur.type === "member_expression") cur = cur.childForFieldName("object");
  return cur?.type === "identifier" ? cur.text : undefined;
}

/** Names bound directly inside one block: hoisted function/class declarations and let/const/var (incl. destructuring). */
function namesDeclaredInBlock(block: Parser.SyntaxNode, out: Set<string>, imports: Map<string, Binding>): void {
  for (const child of block.namedChildren) {
    const node = child.type === "export_statement" ? child.childForFieldName("declaration") : child;
    if (!node) continue;
    if (DECLARATION_TYPES.has(node.type)) {
      const n = node.childForFieldName("name");
      if (n) out.add(n.text);
    } else if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
      for (const d of node.namedChildren) {
        const target = d.type === "variable_declarator" ? d.childForFieldName("name") : null;
        // `const { foo } = require("./x")` / `await import("./x")` inside a function binds an
        // import, not a shadowing local: leave it unresolved so the usage is kept.
        const init = d.type === "variable_declarator" ? unwrap(d.childForFieldName("value")) : null;
        const isModuleBinding =
          init !== null &&
          (moduleCallSpec(init) !== undefined ||
            (init.type === "identifier" && imports.has(init.text)) ||
            (init.type === "member_expression" &&
              (moduleCallSpec(init.childForFieldName("object")) !== undefined ||
                imports.has(rootIdentifier(init) ?? ""))));
        if (target && !isModuleBinding) {
          const found: string[] = [];
          patternNames(target, found);
          for (const f of found) out.add(f);
        }
      }
    }
  }
}

/**
 * True when `name` is bound by a function or block scope enclosing `node`
 * (parameter, declaration inside a block, destructuring). The file's top level is
 * handled separately by collectLocalDeclarations. A nested binding shadows any import.
 */
function isNestedLocal(node: Parser.SyntaxNode, name: string, imports: Map<string, Binding>): boolean {
  for (let cur = node.parent; cur && cur.type !== "program"; cur = cur.parent) {
    const names = new Set<string>();
    if (cur.type === "statement_block") namesDeclaredInBlock(cur, names, imports);
    if (SCOPE_FUNCTION_TYPES.has(cur.type)) {
      const params = cur.childForFieldName("parameters") ?? cur.childForFieldName("parameter");
      if (params) {
        const found: string[] = [];
        if (params.type === "identifier") found.push(params.text);
        else {
          for (const c of params.namedChildren) {
            // Only the bound pattern counts; a default value like `(a = foo())` must not hide `foo`.
            const target = c.childForFieldName("pattern") ?? (c.type === "assignment_pattern" ? c.childForFieldName("left") : c);
            if (target) patternNames(target, found);
          }
        }
        for (const f of found) names.add(f);
      }
      if (cur.type === "function_expression" || cur.type === "function") {
        const n = cur.childForFieldName("name");
        if (n) names.add(n.text);
      }
    }
    if (names.has(name)) return true;
  }
  return false;
}

/** local name -> imported name for `import { add as plus }`. */
function collectImportAliases(root: Parser.SyntaxNode): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const node of root.namedChildren) {
    if (node.type !== "import_statement") continue;
    for (const clause of node.namedChildren) {
      if (clause.type !== "import_clause") continue;
      for (const part of clause.namedChildren) {
        if (part.type !== "named_imports") continue;
        for (const spec of part.namedChildren) {
          if (spec.type !== "import_specifier") continue;
          const alias = spec.childForFieldName("alias");
          const name = spec.childForFieldName("name");
          if (alias && name && alias.text !== name.text) aliases.set(alias.text, name.text);
        }
      }
    }
  }
  return aliases;
}

export function findUsagesInFile(filePath: string, names: string[], classIndex?: ClassIndex): UsageLocation[] {
  if (names.length === 0) return [];

  const parser = parserFor(filePath);
  const source = readFileSync(filePath, "utf8");
  const tree = parseSource(parser, source);

  const imports = collectImports(tree.rootNode, filePath);
  const locals = collectLocalDeclarations(tree.rootNode);
  if (classIndex) indexTree(tree.rootNode, classIndex, languageFor(filePath));

  // `import { add as plus }`: calls to `plus` are usages of `add`.
  const aliasToImported = new Map<string, string>();
  for (const [local, imported] of collectImportAliases(tree.rootNode)) {
    if (names.includes(imported)) aliasToImported.set(local, imported);
  }
  const query = buildUsageQuery([...names, ...aliasToImported.keys()], languageFor(filePath));
  const usages: UsageLocation[] = [];
  const fileResolver = (n: string) => resolveBinding(n, imports, locals); // one per file so receiver analysis can cache per block

  for (const match of query.matches(tree.rootNode)) {
    for (const capture of match.captures) {
      const line = capture.node.startPosition.row + 1;
      const name = capture.node.text;

      if (capture.name === "direct.name" || capture.name === "new.name") {
        usages.push({
          name: aliasToImported.get(name) ?? name,
          filePath,
          line,
          style: capture.name === "direct.name" ? "direct" : "new",
          binding: isNestedLocal(capture.node, name, imports) ? { kind: "local" } : resolveBinding(name, imports, locals),
        });
      } else if (capture.name === "newmember.name") {
        // new ns.Foo() / new a.b.Foo(): capture.node.parent is the member_expression.
        const object = capture.node.parent?.childForFieldName("object");
        let receiver: string | undefined;
        let binding: Binding = { kind: "unknown" };
        if (object?.type === "identifier") {
          receiver = object.text;
          binding = resolveBinding(receiver, imports, locals);
        } else {
          // Nested (a.b.Foo): no single receiver, but a package-rooted chain is still provably external.
          let root: Parser.SyntaxNode | null = object ?? null;
          while (root && root.type === "member_expression") root = root.childForFieldName("object");
          if (root?.type === "identifier" && resolveBinding(root.text, imports, locals).kind === "package") {
            binding = { kind: "package" };
          }
        }
        usages.push({ name, filePath, line, style: "new", receiver, binding });
      } else if (capture.name === "member.name") {
        // capture.node is the property_identifier; its parent is the member_expression.
        const object = capture.node.parent?.childForFieldName("object");
        const receiver = object && object.type === "identifier" ? object.text : undefined;
        usages.push({
          name,
          filePath,
          line,
          style: "member",
          receiver,
          binding: receiver ? resolveBinding(receiver, imports, locals) : { kind: "unknown" },
          recv: analyzeReceiver(object ?? null, fileResolver),
        });
      }
    }
  }

  return usages;
}

export function findUsagesInWorktree(
  worktreePath: string,
  names: string[],
  classIndex?: ClassIndex,
  pyClassIndex?: PyClassIndex
): UsageLocation[] {
  if (names.length === 0) return [];

  const usages: UsageLocation[] = [];
  walkDirectory(worktreePath, (filePath) => {
    try {
      if (filePath.endsWith(".py")) usages.push(...findPythonUsagesInFile(filePath, names, worktreePath, pyClassIndex));
      else usages.push(...findUsagesInFile(filePath, names, classIndex));
    } catch (err) {
      // One unreadable or unparsable file must not abort the whole check.
      console.warn(`[driftwatch] skipped ${filePath}: ${(err as Error).message}`);
    }
  });
  return usages;
}
