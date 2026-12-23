import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findUsagesInFile } from "./usage.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dw-ns-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function bindingOf(code: string, name = "fakeNow") {
  const f = join(dir, "t.ts");
  writeFileSync(f, code, "utf8");
  return findUsagesInFile(f, [name]).map((u) => u.binding?.kind);
}

describe("nested scope shadowing", () => {
  it("destructured const inside a callback is local", () => {
    expect(bindingOf(`import {x} from "./y";\ndescribe("a", () => {\n const { fakeNow } = x();\n it("b", () => { fakeNow(); });\n});\n`)).toEqual(["local"]);
  });
  it("function parameter shadows", () => {
    expect(bindingOf(`function f(fakeNow: () => void) { fakeNow(); }\n`)).toEqual(["local"]);
  });
  it("destructured parameter shadows", () => {
    expect(bindingOf(`const f = ({ fakeNow }: any) => fakeNow();\n`)).toEqual(["local"]);
  });
  it("nested local shadows an import", () => {
    expect(bindingOf(`import { fakeNow } from "./helpers";\nfunction f() { const fakeNow = () => 1; fakeNow(); }\n`)).toEqual(["local"]);
  });
  it("top-level destructuring is not lost: unrelated import still resolves", () => {
    expect(bindingOf(`import { fakeNow } from "./helpers";\nfakeNow();\n`)).toEqual(["relative"].map(() => "relative"));
  });
  it("a default value does not count as a binding", () => {
    expect(bindingOf(`import { fakeNow } from "./helpers";\nfunction f(a = fakeNow()) { return a; }\n`)).toEqual(["relative"]);
  });
  it("a sibling function's local does not leak", () => {
    expect(bindingOf(`import { fakeNow } from "./helpers";\nfunction g() { const fakeNow = 1; return fakeNow; }\nfunction f() { fakeNow(); }\n`)).toEqual(["relative"]);
  });
  it("a property read of a non-import object inside a function is local", () => {
    expect(bindingOf(`function g(cfg: any) { const fakeNow = cfg.fakeNow; fakeNow(); }\n`)).toEqual(["local"]);
  });
  it("a property read of an imported namespace inside a function is not a shadowing local", () => {
    expect(bindingOf(`import * as h from "./helpers";\nfunction g() { const fakeNow = h.fakeNow; fakeNow(); }\n`)).not.toEqual(["local"]);
  });
  it("a deeper member chain on an imported namespace is not a shadowing local", () => {
    expect(bindingOf(`import * as h from "./helpers";\nfunction g() { const fakeNow = h.api.fakeNow; fakeNow(); }\n`)).not.toEqual(["local"]);
  });
  it("destructuring an imported namespace directly is not a shadowing local", () => {
    expect(bindingOf(`import * as h from "./helpers";\nfunction g() { const { fakeNow } = h; fakeNow(); }\n`)).not.toEqual(["local"]);
  });
  it("destructuring an ordinary object is still local", () => {
    expect(bindingOf(`function g(o: any) { const { fakeNow } = o; fakeNow(); }\n`)).toEqual(["local"]);
  });
});
