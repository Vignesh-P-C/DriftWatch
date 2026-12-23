import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractSymbolsFromFile } from "./builder.js";
import { findUsagesInFile } from "./usage.js";

// tree-sitter's Node binding throws "Invalid argument" for sources over ~32KB
// unless a larger bufferSize is passed. Real repos have such files (often tests).
const FILLER = "const filler = 1; // padding so the file is well over 32KB\n".repeat(1000);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dw-large-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("files larger than tree-sitter's default 32KB buffer", () => {
  it("fixture really is larger than 32KB", () => {
    expect(FILLER.length).toBeGreaterThan(40_000);
  });

  it("extractSymbolsFromFile finds declarations in a large file", () => {
    const file = join(dir, "big.ts");
    writeFileSync(file, `${FILLER}\nexport function bigDecl(a: number) { return a; }\n`);
    const names = extractSymbolsFromFile(file).map((s) => s.name);
    expect(names).toContain("bigDecl");
  });

  it("findUsagesInFile finds a call in a large file", () => {
    const file = join(dir, "big-use.ts");
    writeFileSync(file, `${FILLER}\nbigDecl(1);\n`);
    const usages = findUsagesInFile(file, ["bigDecl"]);
    expect(usages).toHaveLength(1);
    expect(usages[0].name).toBe("bigDecl");
  });
});

import { parseSource, MAX_SOURCE_CHARS } from "./parse.js";
import ParserCtor from "tree-sitter";
describe("parseSource size guard", () => {
  it("refuses absurdly large sources instead of hanging", () => {
    expect(() => parseSource(new ParserCtor(), "x".repeat(MAX_SOURCE_CHARS + 1))).toThrow(/too large/);
  });
});
