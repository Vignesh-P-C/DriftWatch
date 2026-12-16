import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";
import { readFileSync } from "node:fs";
import { parseSource } from "./parse.js";
import { walkDirectory } from "./walker.js";

const language = TypeScript.typescript;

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
  | { kind: "unknown" };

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
}

function escapeForRegex(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildUsageQuery(names: string[]): Parser.Query {
  const pattern = `^(${names.map(escapeForRegex).join("|")})$`;

  return new Parser.Query(
    language,
    `
    (call_expression
      function: (identifier) @direct.name
      (#match? @direct.name "${pattern}"))

    (new_expression
      constructor: (identifier) @new.name
      (#match? @new.name "${pattern}"))

    (call_expression
      function: (member_expression
        property: (property_identifier) @member.name)
      (#match? @member.name "${pattern}"))
    `
  );
}

function stripQuotes(text: string): string {
  return text.replace(/^['"`]|['"`]$/g, "");
}

/** Maps every locally imported name in a file to the module specifier it came from. */
function collectImports(root: Parser.SyntaxNode): Map<string, string> {
  const imports = new Map<string, string>();

  for (const node of root.namedChildren) {
    if (node.type !== "import_statement") continue;
    const source = node.childForFieldName("source");
    if (!source) continue;
    const spec = stripQuotes(source.text);

    for (const child of node.namedChildren) {
      if (child.type !== "import_clause") continue;
      for (const part of child.namedChildren) {
        if (part.type === "identifier") {
          imports.set(part.text, spec); // default import
        } else if (part.type === "namespace_import") {
          const id = part.namedChildren.find((c) => c.type === "identifier");
          if (id) imports.set(id.text, spec); // import * as ns
        } else if (part.type === "named_imports") {
          for (const specifier of part.namedChildren) {
            if (specifier.type !== "import_specifier") continue;
            const local = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name");
            if (local) imports.set(local.text, spec);
          }
        }
      }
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

/** Names declared at the top level of a file (functions, classes, const/let/var). */
function collectLocalDeclarations(root: Parser.SyntaxNode): Set<string> {
  const names = new Set<string>();

  for (const top of root.namedChildren) {
    const node = top.type === "export_statement" ? top.childForFieldName("declaration") : top;
    if (!node) continue;

    if (DECLARATION_TYPES.has(node.type)) {
      const name = node.childForFieldName("name");
      if (name) names.add(name.text);
    } else if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
      for (const declarator of node.namedChildren) {
        if (declarator.type !== "variable_declarator") continue;
        const name = declarator.childForFieldName("name");
        if (name && name.type === "identifier") names.add(name.text);
      }
    }
  }

  return names;
}

function resolveBinding(
  name: string,
  imports: Map<string, string>,
  locals: Set<string>
): Binding {
  const spec = imports.get(name);
  if (spec !== undefined) {
    return spec.startsWith(".") ? { kind: "relative", spec } : { kind: "package" };
  }
  if (locals.has(name)) return { kind: "local" };
  return { kind: "unknown" };
}

export function findUsagesInFile(filePath: string, names: string[]): UsageLocation[] {
  if (names.length === 0) return [];

  const parser = new Parser();
  parser.setLanguage(language);
  const source = readFileSync(filePath, "utf8");
  const tree = parseSource(parser, source);

  const imports = collectImports(tree.rootNode);
  const locals = collectLocalDeclarations(tree.rootNode);

  const query = buildUsageQuery(names);
  const usages: UsageLocation[] = [];

  for (const match of query.matches(tree.rootNode)) {
    for (const capture of match.captures) {
      const line = capture.node.startPosition.row + 1;
      const name = capture.node.text;

      if (capture.name === "direct.name" || capture.name === "new.name") {
        usages.push({
          name,
          filePath,
          line,
          style: capture.name === "direct.name" ? "direct" : "new",
          binding: resolveBinding(name, imports, locals),
        });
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
        });
      }
    }
  }

  return usages;
}

export function findUsagesInWorktree(worktreePath: string, names: string[]): UsageLocation[] {
  if (names.length === 0) return [];

  const usages: UsageLocation[] = [];
  walkDirectory(worktreePath, (filePath) => {
    try {
      usages.push(...findUsagesInFile(filePath, names));
    } catch (err) {
      // One unreadable or unparsable file must not abort the whole check.
      console.warn(`[driftwatch] skipped ${filePath}: ${(err as Error).message}`);
    }
  });
  return usages;
}
