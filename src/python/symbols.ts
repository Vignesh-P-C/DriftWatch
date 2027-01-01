import Parser from "tree-sitter";
import { readFileSync } from "node:fs";
import { CodeSymbol } from "../graph/types.js";
import { parseSource } from "../graph/parse.js";
import { pythonParser } from "./language.js";

interface Frame {
  node: Parser.SyntaxNode;
  /** Name of the class whose body this node sits directly in (through if/try/with/for/while only). */
  cls: string | undefined;
  /** The decorated_definition wrapping this node's definition, if any. */
  decorated: Parser.SyntaxNode | null;
}

/**
 * Extract function/method/class symbols from a Python file.
 *
 * Iterative (no recursion) so pathologically deep nesting cannot overflow the stack, and it descends
 * into ERROR nodes so a syntax error never loses unrelated symbols.
 */
export function extractPythonSymbols(filePath: string): CodeSymbol[] {
  let source = readFileSync(filePath, "utf8");
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const tree = parseSource(pythonParser(), source);
  const symbols: CodeSymbol[] = [];

  const stack: Frame[] = [{ node: tree.rootNode, cls: undefined, decorated: null }];
  while (stack.length > 0) {
    const { node, cls, decorated } = stack.pop()!;
    let childCls = cls;
    let childDecorated: Parser.SyntaxNode | null = null;

    if (node.type === "decorated_definition") {
      childDecorated = node;
    } else if (node.type === "function_definition" || node.type === "class_definition") {
      const nameNode = node.childForFieldName("name");
      const isClass = node.type === "class_definition";
      if (nameNode && !nameNode.isMissing && nameNode.text.length > 0) {
        const outer = decorated ?? node;
        let endRow = outer.endPosition.row;
        // A node that ends at column 0 of a later row ended with the previous line's newline.
        if (outer.endPosition.column === 0 && endRow > outer.startPosition.row) endRow -= 1;
        symbols.push({
          name: nameNode.text,
          kind: isClass ? "class" : cls !== undefined ? "method" : "function",
          filePath,
          startLine: outer.startPosition.row + 1,
          endLine: endRow + 1,
          ...(!isClass && cls !== undefined ? { className: cls } : {}),
        });
      }
      // Bodies reset the class context: a def in a method is a function, a def in a class is a method.
      childCls = isClass ? (nameNode?.text || undefined) : undefined;
    }

    // Push in reverse so symbols come out in source order.
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (!child) continue;
      if (child.type === "lambda") continue;
      stack.push({ node: child, cls: childCls, decorated: childDecorated });
    }
  }

  return symbols;
}
