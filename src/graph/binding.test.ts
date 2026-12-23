import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { findUsagesInFile } from "./usage.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dw-bind-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}
const pkg = (deps: Record<string, unknown>) => write("package.json", JSON.stringify(deps));

/** Binding of the first usage of `foo` in `code`. */
function bindingOf(code: string, file = "src/a.ts") {
  const u = findUsagesInFile(write(file, code), ["foo"]);
  expect(u.length).toBeGreaterThan(0);
  return u[0].binding;
}

describe("package vs path alias classification", () => {
  it("path alias @/lib/util is unknown", () => {
    expect(bindingOf(`import { foo } from "@/lib/util";\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("baseUrl import lib/util is unknown", () => {
    expect(bindingOf(`import { foo } from "lib/util";\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("alias stays unknown even when a package.json exists without that dep", () => {
    pkg({ dependencies: { chokidar: "1" } });
    expect(bindingOf(`import { foo } from "lib/util";\nfoo();\n`)).toEqual({ kind: "unknown" });
    expect(bindingOf(`import { foo } from "@/lib/util";\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("declared dependency is package (all four dep fields)", () => {
    pkg({
      dependencies: { a: "1" },
      devDependencies: { b: "1" },
      peerDependencies: { c: "1" },
      optionalDependencies: { d: "1" },
    });
    for (const p of ["a", "b", "c", "d"]) {
      expect(bindingOf(`import { foo } from "${p}";\nfoo();\n`)).toEqual({ kind: "package" });
    }
  });
  it("scoped package and subpath imports", () => {
    pkg({ dependencies: { "@a/b": "1", lodash: "1" } });
    expect(bindingOf(`import { foo } from "@a/b";\nfoo();\n`)).toEqual({ kind: "package" });
    expect(bindingOf(`import { foo } from "@a/b/deep/x";\nfoo();\n`)).toEqual({ kind: "package" });
    expect(bindingOf(`import { foo } from "lodash/fp";\nfoo();\n`)).toEqual({ kind: "package" });
  });
  it("finds the nearest ancestor package.json, searching upward", () => {
    pkg({ dependencies: { outer: "1" } });
    write("packages/x/package.json", JSON.stringify({ dependencies: { inner: "1" } }));
    expect(bindingOf(`import { foo } from "inner";\nfoo();\n`, "packages/x/src/a.ts")).toEqual({ kind: "package" });
    // nearest wins: root's dep is not visible from the nested package
    expect(bindingOf(`import { foo } from "outer";\nfoo();\n`, "packages/x/src/b.ts")).toEqual({ kind: "unknown" });
    expect(bindingOf(`import { foo } from "outer";\nfoo();\n`, "src/c.ts")).toEqual({ kind: "package" });
  });
  it("node builtins are package", () => {
    pkg({});
    expect(bindingOf(`import { foo } from "node:fs";\nfoo();\n`)).toEqual({ kind: "package" });
    expect(bindingOf(`import { foo } from "path";\nfoo();\n`)).toEqual({ kind: "package" });
    expect(bindingOf(`import { foo } from "fs/promises";\nfoo();\n`)).toEqual({ kind: "package" });
  });
  it("undeclared bare package is unknown when a package.json exists", () => {
    pkg({ dependencies: {} });
    expect(bindingOf(`import { foo } from "mystery";\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("relative stays relative", () => {
    expect(bindingOf(`import { foo } from "./x.js";\nfoo();\n`)).toEqual({ kind: "relative", spec: "./x.js" });
  });
});

describe("top-level variables are local only when function-like", () => {
  it("arrow function, function expression, class expression are local", () => {
    expect(bindingOf(`const foo = () => 1;\nfoo();\n`)).toEqual({ kind: "local" });
    expect(bindingOf(`const foo = function () {};\nfoo();\n`)).toEqual({ kind: "local" });
    expect(bindingOf(`export const foo = async () => 1;\nfoo();\n`)).toEqual({ kind: "local" });
    expect(bindingOf(`const foo = class {};\nnew foo();\n`)).toEqual({ kind: "local" });
  });
  it("const foo = require('./x').foo is relative, not local", () => {
    expect(bindingOf(`const foo = require("./x").foo;\nfoo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("const foo = ns.foo follows the namespace import", () => {
    expect(bindingOf(`import * as ns from "./x";\nconst foo = ns.foo;\nfoo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("const foo = <unrelated import>.foo is not local", () => {
    expect(bindingOf(`const foo = something.foo;\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("const { foo } = require('./x') is relative", () => {
    expect(bindingOf(`const { foo } = require("./x");\nfoo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("const u = require('./x'); u.foo() uses the import", () => {
    expect(bindingOf(`const u = require("./x");\nu.foo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("const u = await import('./x'); u.foo()", () => {
    expect(bindingOf(`const u = await import("./x");\nu.foo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("import u = require('./x'); u.foo()", () => {
    expect(bindingOf(`import u = require("./x");\nu.foo();\n`)).toEqual({ kind: "relative", spec: "./x" });
  });
  it("require of a declared package is package; of an alias is unknown", () => {
    pkg({ dependencies: { chokidar: "1" } });
    expect(bindingOf(`const u = require("chokidar");\nu.foo();\n`)).toEqual({ kind: "package" });
    expect(bindingOf(`const u = require("@/lib/x");\nu.foo();\n`)).toEqual({ kind: "unknown" });
  });
  it("ambiguous initializers are unknown, not local", () => {
    expect(bindingOf(`const foo = makeFoo();\nfoo();\n`)).toEqual({ kind: "unknown" });
    expect(bindingOf(`const foo = cond ? a : b;\nfoo();\n`)).toEqual({ kind: "unknown" });
    expect(bindingOf(`let foo;\nfoo();\n`)).toEqual({ kind: "unknown" });
  });
  it("function and class declarations stay local", () => {
    expect(bindingOf(`function foo() {}\nfoo();\n`)).toEqual({ kind: "local" });
  });
});

describe("builtin subpaths and CommonJS barrels", () => {
  it("a bare local-looking subpath that merely starts with a builtin name is not a package", () => {
    const f = join(root, "t.ts");
    writeFileSync(f, `import { foo } from "util/helpers";\nfoo();\n`, "utf8");
    expect(findUsagesInFile(f, ["foo"]).map((u) => u.binding?.kind)).not.toEqual(["package"]);
  });
  it("a real builtin subpath is a package", () => {
    const f = join(root, "t.ts");
    writeFileSync(f, `import { readFile } from "fs/promises";\nreadFile();\n`, "utf8");
    expect(findUsagesInFile(f, ["readFile"]).map((u) => u.binding?.kind)).toEqual(["package"]);
  });
});
