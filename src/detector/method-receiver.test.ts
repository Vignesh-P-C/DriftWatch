import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectConflicts } from "./overlap.js";
import { extractSymbolsFromFile } from "../graph/builder.js";
import { addSymbol, SymbolGraph } from "../graph/types.js";

let a: string;
let b: string;
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "dw-recv-"));
  a = join(root, "a");
  b = join(root, "b");
  mkdirSync(a);
  mkdirSync(b);
});
afterEach(() => rmSync(join(a, ".."), { recursive: true, force: true }));

const CHANGED = `export class Repo { run() {} }\nexport class SubRepo extends Repo {}\nexport class Other { run() {} }\n`;

/** Lines (1-based) of `run` calls kept when Repo.run changed in A and `usage` is the file in B. */
function keptLines(usage: string): number[] {
  writeFileSync(join(a, "repo.ts"), CHANGED);
  writeFileSync(join(b, "repo.ts"), CHANGED);
  writeFileSync(join(b, "use.ts"), usage);
  const graph: SymbolGraph = new Map();
  for (const s of extractSymbolsFromFile(join(a, "repo.ts"))) if (s.name === "run" && s.className === "Repo") addSymbol(graph, s);
  return detectConflicts(graph, new Map(), a, b).filter((c) => c.usageLocation.filePath.endsWith("use.ts")).map((c) => c.usageLocation.line).sort((x, y) => x - y);
}

describe("method receiver evidence", () => {
  it("records the enclosing class on symbols", () => {
    writeFileSync(join(a, "repo.ts"), CHANGED);
    expect(extractSymbolsFromFile(join(a, "repo.ts")).filter((s) => s.name === "run").map((s) => s.className)).toEqual(["Repo", "Other"]);
  });

  it("this.run() is kept only inside the changed class or a relative of it", () => {
    const code = [
      `import { Repo, SubRepo, Other } from "./repo";`,
      `class Sub extends Repo { m() { this.run(); super.run(); } }`, // 2: kept
      `class Unrelated { run() {} m() { this.run(); } }`, // 3: dropped
      `class Base { m() { this.run(); } }`, // 4: dropped (no relation)
      `class Child extends SubRepo { m() { this.run(); } }`, // 5: kept (grandchild)
    ].join("\n");
    expect(keptLines(code)).toEqual([2, 5]);
  });

  it("new Cls() / annotated receivers: kept for related or unknown types, dropped for other known classes", () => {
    const code = [
      `import { Repo, Other } from "./repo";`,
      `declare const q: any;`,
      `new Repo().run();`, // 3 kept
      `new Other().run();`, // 4 dropped
      `function f(a: Repo, b: Other, c: Foo, d: Map<string, string>, e: any) { a.run(); b.run(); c.run(); d.run(); e.run(); }`, // 5 kept (a, c, e)
      `const x = new Other(); x.run();`, // 6 dropped
      `const y: Repo | undefined = q; y!.run();`, // 7 kept
    ].join("\n");
    expect(keptLines(code)).toEqual([3, 5, 7]);
  });

  it("this.prop typed as an unrelated class is dropped; untyped is kept", () => {
    const code = [
      `import { Repo, Other } from "./repo";`,
      `class H { constructor(private o: Other, private r: Repo, private u) {} m() { this.o.run(); this.r.run(); this.u.run(); } }`,
    ].join("\n");
    expect(keptLines(code)).toEqual([2]);
  });

  it("static receivers: Other.run() dropped, Math.run() dropped, unknown identifiers kept", () => {
    const code = [`import { Other } from "./repo";`, `Other.run();`, `Math.run();`, `thing.run();`].join("\n");
    expect(keptLines(code)).toEqual([4]);
  });
});

describe("recall guards found in review", () => {
  const kept = (code: string) => keptLines(code);
  it("an interface-typed receiver is kept (any class may satisfy it structurally)", () => {
    expect(kept([`import { Repo } from "./repo";`, `interface Runner { run(): void }`, `function f(x: Runner) {`, `  x.run();`, `}`].join("\n"))).toEqual([4]);
    expect(kept([`interface Store { run(): void }`, `class H { constructor(private r: Store) {} m() {`, `  this.r.run();`, `} }`].join("\n"))).toEqual([3]);
  });
  it("a class with a computed heritage (mixin) keeps this/new calls", () => {
    const code = [`import { Mix } from "./repo";`, `class Base {}`, `export class Foo extends Mix(Base) { m() {`, `  this.run();`, `} }`, `new Foo().run();`].join("\n");
    expect(kept(code)).toEqual([4, 6]);
  });
  it("a class extending a variable that holds a mixin result keeps this calls", () => {
    const code = [`import { Mix } from "./repo";`, `class Base {}`, `const M = Mix(Base);`, `class Foo extends M { m() {`, `  this.run();`, `} }`].join("\n");
    expect(kept(code)).toEqual([5]);
  });
  it("a receiver typed as the package base class of the changed class is kept", () => {
    writeFileSync(join(a, "pkg.ts"), "");
    writeFileSync(join(a, "repo.ts"), `import { Base } from "some-pkg";\nexport class Repo extends Base { run() {} }\n`);
    writeFileSync(join(b, "repo.ts"), `import { Base } from "some-pkg";\nexport class Repo extends Base { run() {} }\n`);
    writeFileSync(join(b, "use.ts"), `import { Base } from "some-pkg";\nfunction f(x: Base) {\n  x.run();\n}\n`);
    const graph: SymbolGraph = new Map();
    for (const s of extractSymbolsFromFile(join(a, "repo.ts"))) if (s.name === "run") addSymbol(graph, s);
    expect(detectConflicts(graph, new Map(), a, b).filter((c) => c.usageLocation.filePath.endsWith("use.ts"))).toHaveLength(1);
  });
  it("an import aliased to a name no class declares is kept", () => {
    expect(kept([`import { Repo as Svc } from "./repo";`, `function f(x: Svc) {`, `  x.run();`, `}`].join("\n"))).toEqual([3]);
  });
  it("an imported value that happens to be called process is not treated as the global", () => {
    expect(kept([`import { process } from "./repo";`, `process.run();`].join("\n"))).toEqual([2]);
  });
  it("a file with thousands of member calls is analysed in linear time", () => {
    const lines = [`import { Repo } from "./repo";`, `const x = new Repo();`];
    for (let i = 0; i < 4000; i++) lines.push(`x.run();`);
    const t = Date.now();
    expect(kept(lines.join("\n"))).toHaveLength(4000);
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
