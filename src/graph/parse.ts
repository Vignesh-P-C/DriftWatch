import Parser from "tree-sitter";

const MIN_BUFFER_BYTES = 1024 * 1024;

/**
 * Parse source text with tree-sitter.
 *
 * tree-sitter's Node binding throws "Invalid argument" for any source larger
 * than its default 32KB buffer, so every parse goes through here with a buffer
 * sized to the input. Real repositories routinely contain such files (large
 * test files, generated code).
 */
export function parseSource(parser: Parser, source: string): Parser.Tree {
  return parser.parse(source, undefined, {
    bufferSize: Math.max(source.length * 2, MIN_BUFFER_BYTES),
  });
}
