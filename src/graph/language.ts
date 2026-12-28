import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";

/** `.tsx` needs the JSX-aware grammar; the plain one reports parse errors on JSX. */
export function languageFor(filePath: string): unknown {
  return filePath.endsWith(".tsx") ? TypeScript.tsx : TypeScript.typescript;
}

export function parserFor(filePath: string): Parser {
  const parser = new Parser();
  parser.setLanguage(languageFor(filePath));
  return parser;
}

const queryCache = new Map<unknown, Map<string, Parser.Query>>();

/** A compiled query for `language`, cached by its source text (queries are bound to one grammar). */
export function queryFor(language: unknown, source: string): Parser.Query {
  let perLanguage = queryCache.get(language);
  if (!perLanguage) queryCache.set(language, (perLanguage = new Map()));
  let q = perLanguage.get(source);
  if (!q) perLanguage.set(source, (q = new Parser.Query(language, source)));
  return q;
}
