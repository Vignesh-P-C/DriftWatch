import Parser from "tree-sitter";
import Python from "tree-sitter-python";
import { parseSource } from "../graph/parse.js";
import { queryFor } from "../graph/language.js";

/** Shared Python grammar plumbing for the usage finder, the class index and the matcher. */
export const pythonLanguage: unknown = Python;

let sharedParser: Parser | undefined;

export function pythonParser(): Parser {
  if (!sharedParser) {
    sharedParser = new Parser();
    sharedParser.setLanguage(pythonLanguage);
  }
  return sharedParser;
}

export function parsePython(source: string): Parser.Tree {
  return parseSource(pythonParser(), source);
}

export function pyQuery(source: string): Parser.Query {
  return queryFor(pythonLanguage, source);
}

export type PyNode = Parser.SyntaxNode;
