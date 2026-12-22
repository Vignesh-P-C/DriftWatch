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
/** Beyond this, a file is almost certainly generated/minified and parsing it costs minutes and gigabytes. */
export const MAX_SOURCE_CHARS = 5_000_000;

export function parseSource(parser: Parser, source: string): Parser.Tree {
  if (source.length > MAX_SOURCE_CHARS) {
    throw new Error(`file too large to parse (${source.length} chars)`);
  }
  return parser.parse(source, undefined, {
    bufferSize: Math.max(source.length * 2, MIN_BUFFER_BYTES),
  });
}
