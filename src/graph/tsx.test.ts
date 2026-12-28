import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractSymbolsFromFile } from "./builder.js";
import { findUsagesInFile } from "./usage.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dw-tsx-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const COMPONENT = `import { format } from "./util.js";
export function Label({ value }: { value: Date }) {
  return <span className="x">{format(value)}</span>;
}
export class Panel extends Base<{ n: number }> {
  render() {
    return <div onClick={() => this.open()}>{format(new Date())}</div>;
  }
  open() {}
}
const id = <T,>(x: T) => x;
`;

describe(".tsx files", () => {
  it("extracts symbols from JSX files", () => {
    const f = join(dir, "c.tsx");
    writeFileSync(f, COMPONENT);
    const names = extractSymbolsFromFile(f).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["Label", "render", "open"]));
  });
  it("finds usages inside JSX expressions", () => {
    const f = join(dir, "c.tsx");
    writeFileSync(f, COMPONENT);
    const lines = findUsagesInFile(f, ["format"]).map((u) => u.line).sort();
    expect(lines).toEqual([3, 7]);
  });
  it("still parses plain .ts files with the TypeScript grammar", () => {
    const f = join(dir, "a.ts");
    writeFileSync(f, `const x = <number>y;\nformat(x);\n`);
    expect(findUsagesInFile(f, ["format"]).map((u) => u.line)).toEqual([2]);
  });
});
