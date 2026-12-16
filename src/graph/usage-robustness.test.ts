import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Make the parser fail for one specific file so we can prove a single bad file
// does not abort the whole scan.
vi.mock("./parse.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./parse.js")>();
  return {
    ...real,
    parseSource: (parser: any, source: string) => {
      if (source.includes("EXPLODE_ON_PARSE")) throw new Error("simulated parser failure");
      return real.parseSource(parser, source);
    },
  };
});

import { findUsagesInWorktree } from "./usage.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dw-robust-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("findUsagesInWorktree", () => {
  it("skips a file that fails to parse, warns, and still returns usages from the other files", () => {
    writeFileSync(join(dir, "good.ts"), "target(1);\n");
    writeFileSync(join(dir, "bad.ts"), "// EXPLODE_ON_PARSE\ntarget(2);\n");

    const usages = findUsagesInWorktree(dir, ["target"]);

    expect(usages).toHaveLength(1);
    expect(usages[0].filePath).toBe(join(dir, "good.ts"));
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(String((console.warn as any).mock.calls[0][0])).toContain("bad.ts");
  });
});
