import Parser from "tree-sitter";
import Python from "tree-sitter-python";

export const PYTHON_EXTENSIONS: ReadonlySet<string> = new Set([".py"]);

export function isPythonFile(filePath: string): boolean {
  const idx = filePath.lastIndexOf(".");
  return idx !== -1 && PYTHON_EXTENSIONS.has(filePath.slice(idx));
}

export function pythonLanguage(): unknown {
  return Python;
}

export function pythonParser(): Parser {
  const parser = new Parser();
  parser.setLanguage(Python);
  return parser;
}
