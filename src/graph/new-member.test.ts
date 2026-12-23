import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findUsagesInFile } from "./usage.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dw-newmember-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function usagesOf(code: string, names: string[]) {
  const f = join(dir, "a.ts");
  writeFileSync(f, code, "utf8");
  return findUsagesInFile(f, names);
}

describe("new <member_expression>()", () => {
  it("captures new ns.Foo() with style new, receiver and relative binding", () => {
    const u = usagesOf(`import * as ns from "./lib/util";\nnew ns.Foo();\n`, ["Foo"]);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({
      name: "Foo",
      line: 2,
      style: "new",
      receiver: "ns",
      binding: { kind: "relative", spec: "./lib/util" },
    });
  });

  it("captures new a.b.Foo() without a receiver and with unknown binding", () => {
    const u = usagesOf(`declare const a: any;\nnew a.b.Foo();\n`, ["Foo"]);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ style: "new", binding: { kind: "unknown" } });
    expect(u[0].receiver).toBeUndefined();
  });

  it("marks a nested receiver rooted at a package import as package-bound", () => {
    const u = usagesOf(`import * as p from "lib";\nnew p.sub.Foo();\nnew p.Foo();\n`, ["Foo"]);
    expect(u.map((x) => x.binding)).toEqual([{ kind: "package" }, { kind: "package" }]);
  });

  it("does not capture the receiver's own name or a non-matching property", () => {
    expect(usagesOf(`import * as Foo from "./x";\nnew Foo.Bar();\n`, ["Foo"])).toEqual([]);
  });

  it("keeps existing captures: new Foo(), foo.bar() and plain calls", () => {
    const u = usagesOf(`new Foo();\nx.Foo();\nFoo();\n`, ["Foo"]);
    expect(u.map((x) => x.style)).toEqual(["new", "member", "direct"]);
  });
});
