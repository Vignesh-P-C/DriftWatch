# Python support: design contract

Goal: the same two guarantees as TypeScript. Recall first (a real call of a changed symbol is never dropped),
precision second (drop a candidate only when syntax PROVES it is unrelated). Unresolvable means keep.

Grammar: `tree-sitter-python` 0.21.0 (matches tree-sitter 0.21.x). Extension: `.py` (not `.pyi`, not notebooks).

## Pipeline and file ownership
| Piece | File | Public API |
|---|---|---|
| Symbols | `src/python/symbols.ts` | `extractPythonSymbols(filePath): CodeSymbol[]` |
| Imports | `src/python/imports.ts` | `collectModuleImports(root: Node): Map<string, PyImport>` |
| Resolution | `src/python/resolve.ts` | `resolveImport(imp, fromFile, root): PyResolved`, `isStdlibModule(top)` |
| Usages | `src/python/usages.ts` | `findPythonUsagesInFile(filePath, names, root, index?): UsageLocation[]` |
| Class index | `src/python/classes.ts` | `PyClassIndex`, `createPyClassIndex()`, `indexPythonFile(path, index)`, `pyRelatedClasses(cls, index)` |
| Matching | `src/python/match.ts` | `isPythonUsageOfSymbol(usage, symbol, changedRoot, otherRoot, ctx?)` |
| Dispatch | `builder.ts`, `usage.ts`, `walker.ts`, `changed.ts`, `overlap.ts` | route by extension |

A `.py` usage only ever matches `.py` symbols and vice versa (checked in `overlap.ts`).

## Symbols (`CodeSymbol`)
- `def` / `async def` at module level or nested in a function: `kind: "function"`.
- `def` directly in a class body: `kind: "method"`, `className` = the class name. Nested classes use their own name.
- `class`: `kind: "class"`.
- Decorated definitions: the range INCLUDES decorator lines (a changed decorator changes the symbol).
- Lines are 1-based, inclusive. Lambdas are not symbols. Properties/staticmethods/classmethods are methods.
- Names: the identifier only (no dotted path).

## Imports (`PyImport`)
```ts
export interface PyImport {
  local: string;        // name bound in the importing file
  module: string;       // dotted module as written: "pkg.sub" (may be "" for `from . import x`)
  level: number;        // number of leading dots: 0 absolute, 1 `.`, 2 `..`
  name?: string;        // for `from module import name [as local]`: the imported name; absent for `import module [as local]`
  star?: boolean;       // `from module import *` (local is "*")
  typeOnly?: boolean;   // under `if TYPE_CHECKING:`
}
```
Covers: `import a`, `import a.b` (binds `a`), `import a.b as c`, `from a import b as c`, relative forms, star imports,
imports inside module-level `try/except`, `if/else`. Function-local imports are NOT in the module table (handled as scope-local by usages).

## Resolution (`PyResolved`)
```ts
export type PyResolved =
  | { kind: "module"; files: string[] }   // candidate files INSIDE the worktree, worktree-relative posix paths
  | { kind: "package" }                   // stdlib or third party: provably not repo code
  | { kind: "unknown" };
```
- Candidate files for module `a.b`: `a/b.py`, `a/b/__init__.py`, searched from the worktree root, the importing file's
  directory chain up to the root (src layout, scripts dirs), and `src/` and `lib/` under the root. Several candidates may match; return all.
- `from a import b`: `a/__init__.py` AND `a/b.py` / `a/b/__init__.py` (b may be a submodule). Return all that exist.
- Relative imports resolve against the importing file's package directory, `level` dots up.
- `kind: "package"` only when the top-level module is a stdlib module (`isStdlibModule`) or no file or directory with that
  name exists anywhere the search looks AND the name is declared in the nearest requirements/pyproject/setup dependencies or is
  a known stdlib module. If neither, return `unknown` (keep). Never throw on bad input.
- If `a/__init__.py` re-exports (`from .x import y`, `__all__`, star imports), the candidate list includes the re-exported files too.

## Usages (`UsageLocation`, existing type, extended)
- `Binding` gains `{ kind: "module"; files: string[] }` (resolved to in-repo files).
- `style`: `direct` for `foo()` and class construction `Foo()` (Python cannot tell them apart syntactically); `member` for `obj.foo()`;
  `super().foo()` is `member` with receiver info.
- Direct call binding: shadowing by params/assignments/for/with/except/comprehension targets/global/nonlocal/nested defs/lambda params/walrus
  in the enclosing scopes means `local` (decided like TS: nested local shadows an import); top-level `def`/`class`/assignment of a callable
  in the same file means `local`; imported means the resolved import; a builtin name (`open`, `len`, ...) with no binding and no `from x import *` in the file is `package` (provably not repo code); everything else undefined means `unknown`.
- Member call: `receiver` is the leftmost identifier; its binding is computed the same way. Receiver form goes in `UsageLocation.py`:
  `{ form: "self" | "cls" | "super" | "instance" | "annotated" | "chain" | "other"; className?: string; enclosingClass?: string; typeNames?: string[] }`.
- Call sites only (calls, decorators `@foo` / `@foo(...)`, and `foo` passed as an argument are NOT call sites except decorators).

## Matching rules (`isPythonUsageOfSymbol`)
Functions and classes (direct): `module` binding keeps iff the changed file is in `files` (or a candidate is a re-exporting `__init__.py`);
`package` drops; `local` keeps iff the usage file is the changed file; `unknown` keeps.
Functions and classes (member `m.foo()`): keep iff receiver binding is `module` containing the changed file; `unknown`
receiver keeps ONLY when the receiver could be a module alias (unresolved import); drop for package/local-instance.
Methods: member call only; `self.m()`/`cls.m()`/`super().m()` require the enclosing class to be related (same class, base or subclass, via
name-based class index, unknown bases keep); `Cls(...).m()`, annotated receivers, and typed instances use the class; everything unresolved keeps.
Dropped only on positive evidence.

## Quality bar
Every module has black-box unit tests; the corpus under `src/python/__fixtures__/` holds real-world style Python; an independent oracle
(jedi) measures precision and recall on real repositories exactly as `exp3.ts` does for TypeScript.
