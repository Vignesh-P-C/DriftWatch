import { describe, expect, it } from "vitest";
import { createPyClassIndex, indexPythonTree, pyHasOpaqueAncestry, pyRelatedClasses } from "./classes.js";
import { parsePython } from "./pyparse.js";

function index(...sources: string[]) {
  const idx = createPyClassIndex();
  for (const s of sources) indexPythonTree(parsePython(s).rootNode, idx);
  return idx;
}
const related = (idx: ReturnType<typeof index>, c: string) => [...pyRelatedClasses(c, idx)].sort();

describe("class index", () => {
  it("records classes and base edges by name", () => {
    const idx = index(`class A: pass\nclass B(A): pass\nclass C(B): pass\n`);
    expect([...idx.classes].sort()).toEqual(["A", "B", "C"]);
    expect(related(idx, "B")).toEqual(["A", "B", "C"]);
    expect(related(idx, "A")).toEqual(["A", "B", "C"]);
  });
  it("unrelated classes are not related", () => {
    const idx = index(`class A: pass\nclass B: pass\nclass C(A): pass\n`);
    expect(related(idx, "A")).toEqual(["A", "C"]);
    expect(related(idx, "B")).toEqual(["B"]);
  });
  it("nested classes are indexed under their own name", () => {
    const idx = index(`class Outer:\n    class Inner(Base): pass\n`);
    expect(idx.classes.has("Inner")).toBe(true);
    expect(related(idx, "Inner")).toEqual(["Base", "Inner"]);
  });
  it("dotted bases use the last component and record the root", () => {
    const idx = index(`class A(models.Model): pass\n`);
    expect(related(idx, "A")).toEqual(["A", "Model"]);
    expect([...idx.baseRoots.get("A")!]).toEqual(["models"]);
  });
  it("metaclass keywords and Generic[T] do not disturb ancestry", () => {
    const idx = index(`class A(B, metaclass=M): pass\nclass C(Generic[T], B): pass\nclass D(Base[int]): pass\n`);
    expect(related(idx, "A")).toEqual(["A", "B"]);
    expect(pyHasOpaqueAncestry("A", idx)).toBe(false);
    expect(pyHasOpaqueAncestry("C", idx)).toBe(false);
    expect(related(idx, "D")).toEqual(["Base", "D"]);
  });
  it("computed bases (calls, subscripts of expressions, unpacking, variables) are opaque", () => {
    const idx = index(`class A(make()): pass\nclass B(*bases): pass\nclass C(x[0]()): pass\nMixed = mk()\nclass D(Mixed): pass\nclass E(D): pass\nclass F(A_ok): pass\n`);
    for (const c of ["A", "B", "C", "D"]) expect(pyHasOpaqueAncestry(c, idx), c).toBe(true);
    expect(pyHasOpaqueAncestry("E", idx)).toBe(true); // inherited
    expect(pyHasOpaqueAncestry("F", idx)).toBe(false);
  });
  it("multiple inheritance relates the other bases of a descendant (mixins)", () => {
    const idx = index(`class Repo: pass\nclass Mixin: pass\nclass Both(Mixin, Repo): pass\nclass Alone: pass\n`);
    expect(related(idx, "Repo")).toEqual(["Both", "Mixin", "Repo"]);
    expect(related(idx, "Alone")).toEqual(["Alone"]);
  });
  it("Protocol and ABC classes are flagged", () => {
    const idx = index(`class P(Protocol): pass\nclass Q(typing.Protocol[T]): pass\nclass R(ABC): pass\nclass S(metaclass=ABCMeta): pass\nclass T(abc.ABC): pass\n`);
    expect([...idx.protocols].sort()).toEqual(["P", "Q"]);
    expect([...idx.abcs].sort()).toEqual(["R", "S", "T"]);
  });
  it("merges several files and survives syntax errors", () => {
    const idx = index(`class A: pass\n`, `class B(A): pass\nclass (:\n`, ``);
    expect(related(idx, "A")).toEqual(["A", "B"]);
  });
  it("cyclic inheritance terminates", () => {
    const idx = index(`class A(B): pass\nclass B(A): pass\n`);
    expect(related(idx, "A")).toEqual(["A", "B"]);
  });
});
