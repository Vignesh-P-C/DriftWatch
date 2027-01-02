// Black-box corpus for DriftWatch Python support. Derived ONLY from docs/python-support.md and Python language semantics,
// never from an implementation. Each case = two tiny worktrees A/B holding the same `files`, one changed symbol (taken from
// sym.file via extractPythonSymbols), and the expected decision for the single call site on the line(s) tagged `# USE`.
//
//  expect "keep": the usage is (or may be) a real call of the changed symbol -> detectConflicts MUST report it (recall).
//  expect "drop": positive syntactic evidence it is unrelated, per the contract -> detectConflicts must NOT report it.
//  expect "any" : robustness only (must not throw); no decision asserted.
//  risk: the case encodes Python semantics that the contract's literal wording would get wrong (see report questions).

export type Kind = "function" | "class" | "method";
export interface Sym { name: string; kind: Kind; file: string; cls?: string; nth?: number }
export interface Case {
  id: string; cat: string; why: string; expect: "keep" | "drop" | "any";
  sym: Sym; files: Record<string, string>; crlf?: boolean; risk?: string;
}

/** dedent + trim leading newline */
export function t(s: string): string {
  const lines = s.replace(/^\n/, "").replace(/\s+$/, "").split("\n");
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join("\n") + "\n";
}
const fn = (name: string, file: string): Sym => ({ name, kind: "function", file });
const cl = (name: string, file: string): Sym => ({ name, kind: "class", file });
const me = (name: string, cls: string, file: string): Sym => ({ name, kind: "method", file, cls });
const E = ""; // empty file

export const CASES: Case[] = [];
function add(cat: string, id: string, expect: Case["expect"], sym: Sym, files: Record<string, string>, why: string, extra: Partial<Case> = {}) {
  CASES.push({ id: `${cat}.${id}`, cat, why, expect, sym, files, ...extra });
}

const UTIL = t(`
  def helper(x=1):
      return x
`);
const PKG = { "pkg/__init__.py": E, "pkg/util.py": UTIL };

// ================= from-import =================
add("from-import", "basic", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "`from pkg.util import helper` binds the changed function; the call executes it.");
add("from-import", "other-module-same-name", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        return 2
  `),
  "app.py": t(`
    from other import helper
    helper()  # USE
  `) }, "the imported `helper` is other.py's own function; pkg/util.py's helper is never bound here.");
add("from-import", "class", "keep", cl("User", "models.py"), {
  "models.py": t(`
    class User:
        pass
  `),
  "app.py": t(`
    from models import User
    u = User()  # USE
  `) }, "constructing an imported class is a call of the class (direct style).");
add("from-import", "deep-dotted", "keep", fn("f", "a/b/c.py"), {
  "a/__init__.py": E, "a/b/__init__.py": E, "a/b/c.py": t(`
    def f():
        pass
  `),
  "app.py": t(`
    from a.b.c import f
    f()  # USE
  `) }, "dotted absolute module path resolves to a/b/c.py.");
add("from-import", "multi-name", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def helper():
        pass
    def other():
        pass
  `),
  "app.py": t(`
    from pkg.util import other, helper
    other()
    helper()  # USE
  `) }, "second name of a multi-name from-import.");
add("from-import", "parenthesised-multiline", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import (
        helper,
    )
    helper()  # USE
  `) }, "parenthesised import list.");
add("from-import", "import-only-different-name", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    def helper2():
        pass
    def run():
        helper2()  # USE
  `) }, "a call of a different, locally defined function is not a use of `helper` (also exercises name filtering).");

// ================= aliased =================
add("aliased", "from-as", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper as h
    h()  # USE
  `) }, "alias binds the same function object; call name differs from the symbol name.");
add("aliased", "alias-shadowed-by-param", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper as h
    def run(h):
        h()  # USE
  `) }, "parameter `h` shadows the import inside run.");
add("aliased", "alias-of-other-module", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from other import helper as h
    h()  # USE
  `) }, "alias resolves to other.py, not the changed file.");
add("aliased", "class-alias", "keep", cl("User", "models.py"), { "models.py": t(`
    class User:
        pass
  `),
  "app.py": t(`
    from models import User as U
    U()  # USE
  `) }, "aliased class construction.");
add("aliased", "alias-collides-with-changed-name", "drop", fn("process", "other.py"), {
  "other.py": t(`
    def process():
        pass
  `),
  "pkg/__init__.py": E, "pkg/util.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from pkg.util import helper as process
    process()  # USE
  `) }, "the local name `process` is an alias of pkg.util.helper, not of other.process.");
add("aliased", "alias-name-differs", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper as process
    process()  # USE
  `) }, "alias that happens to look like some other function name still is helper.");

// ================= module attribute =================
add("module-attr", "import-dotted", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import pkg.util
    pkg.util.helper()  # USE
  `) }, "`import pkg.util` binds `pkg`; the attribute chain reaches pkg/util.py (receiver is leftmost identifier `pkg`).");
add("module-attr", "import-as", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import pkg.util as u
    u.helper()  # USE
  `) }, "module alias attribute call.");
add("module-attr", "other-module-alias", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    import other as u
    u.helper()  # USE
  `) }, "`u` is the module other, whose helper is a different function.");
add("module-attr", "from-pkg-import-module", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg import util
    util.helper()  # USE
  `) }, "`from pkg import util` may import the submodule pkg/util.py (contract: b may be a submodule).");
add("module-attr", "stdlib-module", "drop", fn("dumps", "utils.py"), {
  "utils.py": t(`
    def dumps(x):
        return str(x)
  `),
  "app.py": t(`
    import json
    json.dumps({})  # USE
  `) }, "`json` is stdlib (package kind) and the repo has no json module: provably not repo code.");
add("module-attr", "unresolved-alias-keeps", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import mystery_unknown_lib as m
    m.helper()  # USE
  `) }, "unresolved, undeclared module alias could be anything (even a vendored copy): unknown -> keep.");
add("module-attr", "local-instance-receiver", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    class Thing:
        pass
    def run():
        obj = Thing()
        obj.helper()  # USE
  `) }, "contract: a module-level function is not reachable through a local instance receiver (drop for local-instance).");
add("module-attr", "partial-dotted-other-submodule", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "pkg/other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    import pkg.other
    pkg.other.helper()  # USE
  `) }, "module `pkg.other` resolves to pkg/other.py, which does not contain the changed file.");

// ================= relative =================
add("relative", "sibling-from", "keep", fn("f", "pkg/b.py"), { "pkg/__init__.py": E, "pkg/b.py": t(`
    def f():
        pass
  `),
  "pkg/a.py": t(`
    from .b import f
    f()  # USE
  `) }, "`.b` is a sibling module of the importing file.");
add("relative", "dot-import-module", "keep", fn("f", "pkg/b.py"), { "pkg/__init__.py": E, "pkg/b.py": t(`
    def f():
        pass
  `),
  "pkg/a.py": t(`
    from . import b
    b.f()  # USE
  `) }, "`from . import b` binds the submodule.");
add("relative", "two-dots", "keep", fn("f", "pkg/core.py"), { "pkg/__init__.py": E, "pkg/sub/__init__.py": E, "pkg/core.py": t(`
    def f():
        pass
  `),
  "pkg/sub/x.py": t(`
    from ..core import f
    f()  # USE
  `) }, "level=2 resolves against the parent of the importing package directory.");
add("relative", "two-dots-module", "keep", fn("f", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/sub/__init__.py": E, "pkg/util.py": t(`
    def f():
        pass
  `),
  "pkg/sub/x.py": t(`
    from .. import util
    util.f()  # USE
  `) }, "`from .. import util` binds pkg.util.");
add("relative", "different-package-same-basename", "drop", fn("f", "other/b.py"), {
  "other/__init__.py": E, "other/b.py": t(`
    def f():
        pass
  `),
  "pkg/__init__.py": E, "pkg/b.py": t(`
    def f():
        pass
  `),
  "pkg/a.py": t(`
    from .b import f
    f()  # USE
  `) }, "`.b` is pkg/b.py; other/b.py is a different module.");
add("relative", "top-level-vs-package-relative", "drop", fn("f", "b.py"), {
  "b.py": t(`
    def f():
        pass
  `),
  "pkg/__init__.py": E, "pkg/b.py": t(`
    def f():
        pass
  `),
  "pkg/a.py": t(`
    from .b import f
    f()  # USE
  `) }, "relative import is anchored at pkg/, never at the root b.py.");
add("relative", "init-defines", "keep", fn("f", "pkg/__init__.py"), { "pkg/__init__.py": t(`
    def f():
        pass
  `),
  "pkg/a.py": t(`
    from . import f
    f()  # USE
  `) }, "`from . import f` takes f from pkg/__init__.py itself.");
add("relative", "inside-init", "keep", fn("f", "pkg/b.py"), { "pkg/b.py": t(`
    def f():
        pass
  `),
  "pkg/__init__.py": t(`
    from .b import f
    f()  # USE
  `) }, "an __init__.py importing a sibling relatively: package directory is pkg/.");

// ================= package __init__ re-export =================
add("reexport", "from-import-name", "keep", cl("Engine", "pkg/core.py"), {
  "pkg/__init__.py": t(`
    from .core import Engine
  `),
  "pkg/core.py": t(`
    class Engine:
        pass
  `),
  "app.py": t(`
    from pkg import Engine
    Engine()  # USE
  `) }, "contract: a re-exporting __init__.py makes the re-exported file a candidate.");
add("reexport", "star-and-all", "keep", fn("run", "pkg/impl.py"), {
  "pkg/__init__.py": t(`
    from .impl import *
    __all__ = ["run"]
  `),
  "pkg/impl.py": t(`
    def run():
        pass
  `),
  "app.py": t(`
    from pkg import run
    run()  # USE
  `) }, "star re-export through __init__.");
add("reexport", "re-export-alias", "keep", cl("Engine", "pkg/core.py"), {
  "pkg/__init__.py": t(`
    from .core import Engine as Motor
  `),
  "pkg/core.py": t(`
    class Engine:
        pass
  `),
  "app.py": t(`
    from pkg import Motor
    Motor()  # USE
  `) }, "the re-export renames; the object is still core.Engine.");
add("reexport", "init-without-reexport", "drop", fn("run", "pkg/core.py"), {
  "pkg/__init__.py": t(`
    def run():
        pass
  `),
  "pkg/core.py": t(`
    def run():
        pass
  `),
  "app.py": t(`
    from pkg import run
    run()  # USE
  `) }, "pkg/__init__.py defines its own run and does not import core: core.run is never bound.");
add("reexport", "two-level-chain", "keep", fn("thing", "pkg/sub/impl.py"), {
  "pkg/__init__.py": t(`
    from .sub import *
  `),
  "pkg/sub/__init__.py": t(`
    from .impl import thing
  `),
  "pkg/sub/impl.py": t(`
    def thing():
        pass
  `),
  "app.py": t(`
    from pkg import thing
    thing()  # USE
  `) }, "re-export chain of two __init__ files; recall requires following (or conservatively keeping) it.");
add("reexport", "package-attribute", "keep", cl("Engine", "pkg/core.py"), {
  "pkg/__init__.py": t(`
    from .core import Engine
  `),
  "pkg/core.py": t(`
    class Engine:
        pass
  `),
  "app.py": t(`
    import pkg
    pkg.Engine()  # USE
  `) }, "attribute access on the package object reaches the re-exported class.");
add("reexport", "submodule-via-from", "keep", cl("Engine", "pkg/core.py"), {
  "pkg/__init__.py": E,
  "pkg/core.py": t(`
    class Engine:
        pass
  `),
  "app.py": t(`
    from pkg import core
    core.Engine()  # USE
  `) }, "package with empty __init__; `from pkg import core` imports the submodule.");

// ================= star import =================
add("star", "from-module", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import *
    helper()  # USE
  `) }, "star import brings helper into scope: the call may be the changed function.");
add("star", "stdlib-star-unknown", "keep", fn("join", "helpers.py"), {
  "helpers.py": t(`
    def join(a, b):
        return a + b
  `),
  "app.py": t(`
    from os.path import *
    join("a", "b")  # USE
  `) }, "name comes from a star import: not a named import, the contract only classifies it as unknown -> keep.");
add("star", "relative-star", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "pkg/a.py": t(`
    from .util import *
    helper()  # USE
  `) }, "relative star import.");
add("star", "local-def-after-star", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import *
    def helper():
        return 0
    def run():
        helper()  # USE
  `) }, "a later top-level def rebinds `helper` before any call executes: local binding wins.");

// ================= try/except ImportError =================
add("try-import", "both-branches-candidates", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "fast.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    try:
        from fast import helper
    except ImportError:
        from pkg.util import helper
    helper()  # USE
  `) }, "either import may bind; the fallback is the changed module.");
add("try-import", "fallback-is-package-declared", "drop", fn("loads", "utils.py"), {
  "utils.py": t(`
    def loads(x):
        return x
  `),
  "requirements.txt": "ujson==5.0\n",
  "app.py": t(`
    try:
        import ujson as json
    except ImportError:
        import json
    json.loads("1")  # USE
  `) }, "both branches are third-party/stdlib (ujson is declared): neither is repo code.");
add("try-import", "undeclared-primary-keeps", "keep", fn("loads", "utils.py"), {
  "utils.py": t(`
    def loads(x):
        return x
  `),
  "app.py": t(`
    try:
        import ujson as json
    except ImportError:
        import json
    json.loads("1")  # USE
  `) }, "ujson is neither stdlib nor declared nor in the repo: unresolvable -> keep (could be vendored).");
add("try-import", "fallback-none", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    try:
        from pkg.util import helper
    except ImportError:
        helper = None
    helper()  # USE
  `) }, "import in try body; the except-branch assignment does not remove the import binding.");
add("try-import", "relative-fast-slow", "keep", fn("helper", "pkg/slow.py"), {
  "pkg/__init__.py": E, "pkg/fast.py": t(`
    def helper():
        pass
  `), "pkg/slow.py": t(`
    def helper():
        pass
  `),
  "pkg/app.py": t(`
    try:
        from .fast import helper
    except ImportError:
        from .slow import helper
    helper()  # USE
  `) }, "accelerator-or-fallback pattern: both modules are candidates.");
add("try-import", "neither-branch-is-changed", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "a.py": t(`
    def helper():
        pass
  `), "b.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    try:
        from a import helper
    except ImportError:
        from b import helper
    helper()  # USE
  `) }, "both candidate bindings are other repo modules.");

// ================= TYPE_CHECKING =================
add("type-checking", "annotated-receiver-typeonly", "keep", me("save", "User", "pkg/models.py"), {
  "pkg/__init__.py": E, "pkg/models.py": t(`
    class User:
        def save(self):
            pass
  `),
  "app.py": t(`
    from typing import TYPE_CHECKING
    if TYPE_CHECKING:
        from pkg.models import User
    def run(u: "User"):
        u.save()  # USE
  `) }, "annotation names the class through a type-only import; the receiver is a User.");
add("type-checking", "annotated-other-class", "drop", me("save", "User", "pkg/models.py"), {
  "pkg/__init__.py": E, "pkg/models.py": t(`
    class User:
        def save(self):
            pass
  `),
  "other/__init__.py": E, "other/models.py": t(`
    class Account:
        def save(self):
            pass
  `),
  "app.py": t(`
    from typing import TYPE_CHECKING
    if TYPE_CHECKING:
        from other.models import Account
    def run(a: "Account"):
        a.save()  # USE
  `) }, "receiver annotated as unrelated class Account (no inheritance link to User) -> positive evidence to drop.");
add("type-checking", "typing-dot-attr-form", "keep", me("save", "User", "pkg/models.py"), {
  "pkg/__init__.py": E, "pkg/models.py": t(`
    class User:
        def save(self):
            pass
  `),
  "app.py": t(`
    import typing
    if typing.TYPE_CHECKING:
        from pkg.models import User
    def run(u: User):
        u.save()  # USE
  `) }, "`typing.TYPE_CHECKING` guard variant.");

// ================= function-local import =================
add("local-import", "basic", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    def run():
        from pkg.util import helper
        helper()  # USE
  `) }, "function-local import binds helper in run's scope.");
add("local-import", "other-module", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    def run():
        from other import helper
        helper()  # USE
  `) }, "local import of other.helper.");
add("local-import", "shadows-toplevel", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from pkg.util import helper
    def run():
        from other import helper
        helper()  # USE
  `) }, "nested local import shadows the top-level import (decided like TS).");
add("local-import", "does-not-leak", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "other.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from pkg.util import helper
    def a():
        from other import helper
        helper()
    def b():
        helper()  # USE
  `) }, "a function-local import in `a` is invisible in `b`.");
add("local-import", "module-alias-in-method", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    class C:
        def m(self):
            import pkg.util as u
            u.helper()  # USE
  `) }, "local module alias inside a method.");

// ================= shadowing =================
const IMP = (body: string) => t(`
  from pkg.util import helper
` ) + t(body);
const shadow = (id: string, expect: "keep" | "drop", body: string, why: string, extra: Partial<Case> = {}) =>
  add("shadowing", id, expect, fn("helper", "pkg/util.py"), { ...PKG, "other.py": t(`
    def helper():
        pass
  `), "app.py": IMP(body) }, why, extra);
shadow("param", "drop", `
  def run(helper):
      helper()  # USE
`, "parameter shadows the import.");
shadow("loop-var", "drop", `
  def run(handlers):
      for helper in handlers:
          helper()  # USE
`, "for-target binds a local `helper`.");
shadow("with-as", "drop", `
  def run(cm):
      with cm() as helper:
          helper()  # USE
`, "with-as target binds locally.");
shadow("except-as", "drop", `
  def run():
      try:
          pass
      except Exception as helper:
          helper()  # USE
`, "except-as target binds locally.");
shadow("comprehension-var", "drop", `
  def run(fns):
      return [helper() for helper in fns]  # USE
`, "the comprehension variable shadows inside the comprehension.");
shadow("comprehension-unshadowed", "keep", `
  def run(xs):
      return [helper() for x in xs]  # USE
`, "comprehension over other variable does not shadow helper.");
shadow("comprehension-var-does-not-leak", "keep", `
  def run(fns):
      names = [helper for helper in fns]
      helper()  # USE
`, "Python 3: comprehension variables do not leak; the later call is the imported helper.");
shadow("global-decl", "keep", `
  def run(other_fn):
      global helper
      helper = other_fn
      helper()  # USE
`, "`global` + assignment rebinds the module name at run time; the name is treated as opaque and kept (recall first).");
shadow("nested-def", "drop", `
  def run():
      def helper():
          pass
      helper()  # USE
`, "nested def shadows.");
shadow("nonlocal", "drop", `
  def outer(make):
      helper = make()
      def inner():
          nonlocal helper
          helper()  # USE
      return inner
`, "enclosing-function variable (via nonlocal) shadows the import.");
shadow("lambda-param", "drop", `
  cb = lambda helper: helper()  # USE
`, "lambda parameter shadows.");
shadow("lambda-body-unshadowed", "keep", `
  cb = lambda: helper()  # USE
`, "a lambda body referencing the global import is a real call.");
shadow("walrus", "drop", `
  def run(make):
      if (helper := make()):
          helper()  # USE
`, "walrus binds `helper` in the function scope.");
shadow("walrus-rhs-call", "keep", `
  def run():
      if (n := helper()):  # USE
          return n
`, "walrus whose RHS calls the import; n is the new name.");
shadow("local-assign", "drop", `
  def run(other_fn):
      helper = other_fn
      helper()  # USE
`, "plain local assignment shadows.");
shadow("module-assign-wrapper", "keep", `
  helper = (lambda f: f)(helper)
  helper()  # USE
`, "module-level rebinding that wraps the import still executes the changed function; unresolvable -> keep.", { risk: "contract says top-level assignment of a callable => local; this wrapper still calls the changed code" });
shadow("class-body-not-visible-in-method", "keep", `
  class C:
      helper = staticmethod(lambda: 0)
      def m(self):
          helper()  # USE
`, "Python scoping: class-body names are NOT visible inside method bodies; `helper` resolves to the global import.");
shadow("class-body-direct", "drop", `
  class C:
      helper = staticmethod(lambda: 0)
      x = helper()  # USE
`, "directly in the class body the class-scope name wins.");
shadow("sibling-function-unaffected", "keep", `
  def a(helper):
      helper()
  def b():
      helper()  # USE
`, "shadowing in `a` does not affect `b`.");
shadow("star-param", "drop", `
  def run(*helper):
      helper()  # USE
`, "*args named helper is a parameter.");
shadow("tuple-loop-target", "drop", `
  def run(pairs):
      for i, helper in pairs:
          helper()  # USE
`, "tuple unpacking in for-target.");
shadow("alias-receiver-param", "drop", `
  import pkg.util as util
  def run(util):
      util.helper()  # USE
`, "parameter `util` shadows the module alias; receiver is a local.");
shadow("kwonly-param", "drop", `
  def run(a, *, helper=None):
      helper()  # USE
`, "keyword-only parameter.");
shadow("default-arg-expression-not-shadowed", "keep", `
  def run(x=helper()):  # USE
      return x
`, "default values are evaluated in the enclosing scope; the param named x does not shadow.");

// ================= decorators =================
add("decorators", "plain", "keep", fn("deco", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def deco(f):
        return f
  `),
  "app.py": t(`
    from pkg.util import deco
    @deco  # USE
    def run():
        pass
  `) }, "decorators are call sites: @deco calls deco(run).");
add("decorators", "with-args", "keep", fn("deco", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def deco(*a):
        return lambda f: f
  `),
  "app.py": t(`
    from pkg.util import deco
    @deco(1, 2)  # USE
    def run():
        pass
  `) }, "decorator factory call.");
add("decorators", "attribute-form", "keep", fn("deco", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def deco(f):
        return f
  `),
  "app.py": t(`
    import pkg.util
    @pkg.util.deco  # USE
    def run():
        pass
  `) }, "`@module.deco` decorator.");
add("decorators", "stdlib-wraps", "drop", fn("wraps", "utils.py"), { "utils.py": t(`
    def wraps(f):
        return f
  `),
  "app.py": t(`
    import functools
    def outer(f):
        @functools.wraps(f)  # USE
        def inner():
            pass
        return inner
  `) }, "functools.wraps is stdlib.");
add("decorators", "local-def-same-name", "drop", fn("deco", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def deco(f):
        return f
  `),
  "app.py": t(`
    def deco(f):
        return f
    @deco  # USE
    def run():
        pass
  `) }, "the decorator is the file's own top-level `deco`.");
add("decorators", "class-decorator", "keep", fn("register", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def register(cls):
        return cls
  `),
  "app.py": t(`
    from pkg.util import register
    @register  # USE
    class Plugin:
        pass
  `) }, "decorator applied to a class.");

// ================= classmethod / staticmethod =================
const CFG = { "cfg.py": t(`
  class Config:
      @classmethod
      def load(cls):
          return cls()
      @staticmethod
      def parse(x):
          return x
`) };
add("class-static", "classmethod-via-class", "keep", me("load", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    from cfg import Config
    Config.load()  # USE
  `) }, "classmethod called on the class.");
add("class-static", "cls-in-subclass", "keep", me("load", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    from cfg import Config
    class Sub(Config):
        @classmethod
        def make(cls):
            return cls.load()  # USE
  `) }, "`cls.load()` in a subclass classmethod runs the inherited Config.load.");
add("class-static", "self-in-unrelated-class", "drop", me("load", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    class Other:
        def load(self):
            pass
        def go(self):
            self.load()  # USE
  `) }, "self belongs to an unrelated class with known (no) bases.");
add("class-static", "staticmethod-via-instance", "keep", me("parse", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    from cfg import Config
    Config().parse("x")  # USE
  `) }, "Cls(...).m() uses the class.");
add("class-static", "instance-of-unrelated-class", "drop", me("parse", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    class Other:
        def parse(self, x):
            return x
    Other().parse("x")  # USE
  `) }, "constructed instance of an unrelated class.");
add("class-static", "module-dotted-class", "keep", me("parse", "Config", "cfg.py"), { ...CFG,
  "app.py": t(`
    import cfg
    cfg.Config.parse("x")  # USE
  `) }, "module.Class.static() chain.");

// ================= inheritance / super =================
const BASE = { "base.py": t(`
  class Base:
      def run(self):
          pass
      def go(self):
          self.run()
`) };
add("inheritance", "subclass-self-call", "keep", me("run", "Base", "base.py"), { ...BASE,
  "child.py": t(`
    from base import Base
    class Child(Base):
        def go2(self):
            self.run()  # USE
  `) }, "Child inherits Base.run.");
add("inheritance", "base-calls-overridden", "keep", me("run", "Child", "child.py"), {
  "base.py": t(`
    class Base:
        def go(self):
            self.run()  # USE
  `),
  "child.py": t(`
    from base import Base
    class Child(Base):
        def run(self):
            pass
  `) }, "virtual dispatch: Base.go's self.run() may run Child.run.");
add("inheritance", "super-call", "keep", me("run", "Base", "base.py"), { ...BASE,
  "child.py": t(`
    from base import Base
    class Child(Base):
        def run(self):
            super().run()  # USE
  `) }, "super().run() calls Base.run.");
add("inheritance", "unrelated-self", "drop", me("run", "Base", "base.py"), { ...BASE,
  "other.py": t(`
    class Other:
        def go(self):
            self.run()  # USE
  `) }, "Other has no bases and is unrelated to Base.");
add("inheritance", "unknown-base-keeps", "keep", me("run", "Base", "base.py"), { ...BASE,
  "other.py": t(`
    import some_lib
    class Other(some_lib.Thing):
        def go(self):
            self.run()  # USE
  `) }, "an unresolvable base class could be (a subclass of) Base: unknown bases keep.");
add("inheritance", "sibling-subclasses", "drop", me("run", "Child1", "c1.py"), {
  "base.py": t(`
    class Base:
        pass
  `),
  "c1.py": t(`
    from base import Base
    class Child1(Base):
        def run(self):
            pass
  `),
  "c2.py": t(`
    from base import Base
    class Child2(Base):
        def go(self):
            self.run()  # USE
  `) }, "contract relation is same class / base / subclass; siblings are none of these (Child2 has no run at all).");
add("inheritance", "grandparent", "keep", me("run", "GrandBase", "gb.py"), {
  "gb.py": t(`
    class GrandBase:
        def run(self):
            pass
  `),
  "b.py": t(`
    from gb import GrandBase
    class B(GrandBase):
        pass
  `),
  "c.py": t(`
    from b import B
    class C(B):
        def go(self):
            self.run()  # USE
  `) }, "transitive ancestry.");
add("inheritance", "super-init", "keep", me("__init__", "Base", "base.py"), { "base.py": t(`
    class Base:
        def __init__(self, x):
            self.x = x
  `),
  "child.py": t(`
    from base import Base
    class Child(Base):
        def __init__(self):
            super().__init__(1)  # USE
  `) }, "super().__init__ reaches the base initializer.");
add("inheritance", "super-unrelated", "drop", me("run", "Other", "other.py"), {
  "other.py": t(`
    class Other:
        def run(self):
            pass
  `),
  "base.py": t(`
    class Base:
        def run(self):
            pass
  `),
  "child.py": t(`
    from base import Base
    class Child(Base):
        def run(self):
            super().run()  # USE
  `) }, "super() of Child is Base, never Other.");
add("inheritance", "descendant-instance", "keep", me("run", "Base", "base.py"), { ...BASE,
  "child.py": t(`
    from base import Base
    class Child(Base):
        pass
    Child().run()  # USE
  `) }, "instance of a subclass calls the inherited method.");
add("inheritance", "same-file-same-class", "keep", me("run", "Base", "base.py"), { ...BASE,
  "x.py": E }, "self.run() inside the very class that defines run (the usage in base.py's go) is a call.", {});
// the case above needs the usage marker inside base.py:
CASES[CASES.length - 1].files["base.py"] = t(`
  class Base:
      def run(self):
          pass
      def go(self):
          self.run()  # USE
`);

// ================= mixins / multiple bases =================
add("mixins", "second-base", "keep", me("run", "MixinB", "mix.py"), { "mix.py": t(`
    class MixinA:
        pass
    class MixinB:
        def run(self):
            pass
  `),
  "app.py": t(`
    from mix import MixinA, MixinB
    class C(MixinA, MixinB):
        def go(self):
            self.run()  # USE
  `) }, "multiple inheritance: run comes from the second base.");
add("mixins", "mixin-uses-host-method", "keep", me("run", "Concrete", "concrete.py"), {
  "mixin.py": t(`
    class M:
        def go(self):
            self.run()  # USE
  `),
  "concrete.py": t(`
    from mixin import M
    class Concrete(M):
        def run(self):
            pass
  `) }, "a mixin calls a hook the concrete class implements.");
add("mixins", "diamond-cooperative", "keep", me("run", "C", "c.py"), {
  "a.py": t(`
    class A:
        pass
  `),
  "b.py": t(`
    from a import A
    class B(A):
        def go(self):
            self.run()  # USE
  `),
  "c.py": t(`
    from a import A
    class C(A):
        def run(self):
            pass
  `),
  "d.py": t(`
    from b import B
    from c import C
    class D(B, C):
        pass
  `) }, "D(B, C): for a D instance, self.run() inside B.go resolves through the MRO to C.run even though B and C are siblings.", { risk: "literal 'same/base/subclass' relation drops this real call" });

// ================= dataclass / NamedTuple =================
add("dataclass", "method-on-instance", "keep", me("dist", "Point", "geo.py"), { "geo.py": t(`
    from dataclasses import dataclass
    @dataclass
    class Point:
        x: int
        y: int
        def dist(self):
            return 0
  `),
  "app.py": t(`
    from geo import Point
    Point(1, 2).dist()  # USE
  `) }, "method of a dataclass called on a fresh instance.");
add("dataclass", "construction", "keep", cl("Point", "geo.py"), { "geo.py": t(`
    from dataclasses import dataclass
    @dataclass
    class Point:
        x: int
  `),
  "app.py": t(`
    from geo import Point
    Point(1)  # USE
  `) }, "dataclass construction.");
add("dataclass", "namedtuple-instance-var", "keep", me("norm", "P", "geo.py"), { "geo.py": t(`
    from typing import NamedTuple
    class P(NamedTuple):
        x: int
        def norm(self):
            return self.x
  `),
  "app.py": t(`
    from geo import P
    p = P(1)
    p.norm()  # USE
  `) }, "variable assigned from construction is a P.");
add("dataclass", "field-stdlib", "drop", fn("field", "utils.py"), { "utils.py": t(`
    def field(x):
        return x
  `),
  "app.py": t(`
    from dataclasses import dataclass, field
    @dataclass
    class A:
        x: list = field(default_factory=list)  # USE
  `) }, "dataclasses.field is stdlib.");
add("dataclass", "functional-namedtuple-local", "keep", cl("P", "geo.py"), { "geo.py": t(`
    class P:
        pass
  `),
  "app.py": t(`
    from collections import namedtuple
    P = namedtuple("P", "x y")
    P(1, 2)  # USE
  `) }, "P is assigned at module level (not imported); `P = geo.P`-style aliases exist, so a module variable is kept (recall first).");

// ================= Protocol / ABC =================
add("protocol-abc", "untyped-loop-var", "keep", me("area", "Sq", "shapes.py"), { "shapes.py": t(`
    from abc import ABC, abstractmethod
    class Shape(ABC):
        @abstractmethod
        def area(self): ...
    class Sq(Shape):
        def area(self):
            return 1
  `),
  "app.py": t(`
    def total(shapes):
        for s in shapes:
            s.area()  # USE
  `) }, "unresolvable receiver of a method call -> keep.");
add("protocol-abc", "annotated-base-type", "keep", me("area", "Sq", "shapes.py"), { "shapes.py": t(`
    from abc import ABC, abstractmethod
    class Shape(ABC):
        @abstractmethod
        def area(self): ...
    class Sq(Shape):
        def area(self):
            return 1
  `),
  "app.py": t(`
    from shapes import Shape
    def total(s: Shape):
        return s.area()  # USE
  `) }, "annotated with the ABC; Sq is a subclass so Sq.area may run.");
add("protocol-abc", "structural-protocol", "keep", me("draw", "Circle", "shapes.py"), { "shapes.py": t(`
    from typing import Protocol
    class Drawable(Protocol):
        def draw(self): ...
    class Circle:
        def draw(self):
            pass
  `),
  "app.py": t(`
    from shapes import Drawable
    def render(d: Drawable):
        d.draw()  # USE
  `) }, "Protocols are structural: Circle satisfies Drawable without inheriting from it.", { risk: "name-based class relation (base/subclass) would call Circle unrelated to Drawable and drop a real call" });
add("protocol-abc", "abstract-base-called-on-subclass", "keep", me("area", "Shape", "shapes.py"), { "shapes.py": t(`
    from abc import ABC, abstractmethod
    class Shape(ABC):
        @abstractmethod
        def area(self): ...
    class Sq(Shape):
        def area(self):
            return 1
  `),
  "app.py": t(`
    from shapes import Sq
    Sq().area()  # USE
  `) }, "changed abstract Shape.area; Sq().area() is its override (descendant) -> related.");

// ================= property =================
add("property", "attribute-read-not-call", "drop", me("balance", "Account", "acct.py"), { "acct.py": t(`
    class Account:
        @property
        def balance(self):
            return 1
  `),
  "app.py": t(`
    from acct import Account
    a = Account()
    x = a.balance  # USE
  `) }, "contract: call sites only; an attribute read is not a call site.");
add("property", "property-returning-callable", "keep", me("handler", "Account", "acct.py"), { "acct.py": t(`
    class Account:
        @property
        def handler(self):
            return print
  `),
  "app.py": t(`
    from acct import Account
    a = Account()
    a.handler()  # USE
  `) }, "calling the attribute value runs the property getter first.");

// ================= __all__ =================
add("all", "star-honours-all", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    __all__ = ["helper"]
    def helper():
        pass
  `),
  "app.py": t(`
    from pkg.util import *
    helper()  # USE
  `) }, "helper is exported by __all__ and star-imported.");
add("all", "init-all-reexport", "keep", fn("helper", "pkg/util.py"), {
  "pkg/__init__.py": t(`
    from .util import helper
    __all__ = ["helper"]
  `), "pkg/util.py": UTIL,
  "app.py": t(`
    from pkg import *
    helper()  # USE
  `) }, "star import of a package whose __all__ re-exports helper.");
add("all", "dotted-attr-through-all", "keep", fn("helper", "pkg/util.py"), {
  "pkg/__init__.py": t(`
    from .util import helper
    __all__ = ["helper"]
  `), "pkg/util.py": UTIL,
  "app.py": t(`
    import pkg
    pkg.helper()  # USE
  `) }, "attribute on package re-exporting through __all__.");

// ================= getattr / dynamic strings =================
add("getattr", "string-lookup-then-call", "any", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import pkg.util
    fn = getattr(pkg.util, "helper")
    fn()  # USE
  `) }, "name is only in a string: not a syntactic call site of `helper` (contract); only requires no crash.");
add("getattr", "inline", "any", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import pkg.util
    getattr(pkg.util, "helper")()  # USE
  `) }, "same, inline.");
add("getattr", "method-by-string", "any", me("run", "Base", "base.py"), { ...BASE,
  "app.py": t(`
    from base import Base
    b = Base()
    getattr(b, "run")()  # USE
  `) }, "same for methods.");

// ================= same name in two modules =================
const AB = { "a.py": t(`
  def process():
      pass
`), "b.py": t(`
  def process():
      pass
`) };
add("same-name", "imports-other", "drop", fn("process", "a.py"), { ...AB, "app.py": t(`
    from b import process
    process()  # USE
  `) }, "imports b.process, not a.process.");
add("same-name", "imports-changed", "keep", fn("process", "a.py"), { ...AB, "app.py": t(`
    from a import process
    process()  # USE
  `) }, "imports a.process.");
add("same-name", "both-aliased-b", "drop", fn("process", "a.py"), { ...AB, "app.py": t(`
    from a import process as pa
    from b import process as pb
    pb()  # USE
  `) }, "alias pb is b.process.");
add("same-name", "both-aliased-a", "keep", fn("process", "a.py"), { ...AB, "app.py": t(`
    from a import process as pa
    from b import process as pb
    pa()  # USE
  `) }, "alias pa is a.process.");
add("same-name", "module-attr-b", "drop", fn("process", "a.py"), { ...AB, "app.py": t(`
    import a, b
    b.process()  # USE
  `) }, "module b is a different module than a.");
add("same-name", "module-attr-a", "keep", fn("process", "a.py"), { ...AB, "app.py": t(`
    import a, b
    a.process()  # USE
  `) }, "module a is the changed module.");
add("same-name", "unrelated-class-same-method-name", "drop", me("run", "Alpha", "a.py"), {
  "a.py": t(`
    class Alpha:
        def run(self):
            pass
  `),
  "b.py": t(`
    class Beta:
        def run(self):
            pass
  `),
  "app.py": t(`
    from b import Beta
    Beta().run()  # USE
  `) }, "different classes with the same method name; receiver is a Beta instance.");

// ================= stdlib / third-party collisions =================
add("collisions", "repo-json-module-shadows-stdlib", "keep", fn("dumps", "json.py"), { "json.py": t(`
    def dumps(x):
        return str(x)
  `),
  "app.py": t(`
    import json
    json.dumps({})  # USE
  `) }, "a repo-root json.py shadows the stdlib module when the root is on sys.path: Python imports the repo file.", { risk: "contract says stdlib top-level => package, which would drop this real call" });
add("collisions", "repo-package-shadows-stdlib", "keep", fn("getLogger", "logging/__init__.py"), { "logging/__init__.py": t(`
    def getLogger(n):
        return n
  `),
  "app.py": t(`
    import logging
    logging.getLogger("x")  # USE
  `) }, "same, with a repo package directory named like a stdlib module.", { risk: "stdlib-first rule" });
add("collisions", "utils-two-modules", "drop", fn("helper", "utils.py"), {
  "utils.py": t(`
    def helper():
        pass
  `),
  "other/__init__.py": E, "other/utils.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from other.utils import helper
    helper()  # USE
  `) }, "`other.utils` is not the top-level utils.");
add("collisions", "utils-top-level", "keep", fn("helper", "utils.py"), {
  "utils.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    from utils import helper
    helper()  # USE
  `) }, "top-level utils module.");
add("collisions", "stdlib-os", "drop", fn("getcwd", "helpers.py"), { "helpers.py": t(`
    def getcwd():
        return "/"
  `),
  "app.py": t(`
    import os
    os.getcwd()  # USE
  `) }, "stdlib os.");
add("collisions", "stdlib-from-import-class", "drop", cl("OrderedDict", "mine.py"), { "mine.py": t(`
    class OrderedDict:
        pass
  `),
  "app.py": t(`
    from collections import OrderedDict
    OrderedDict()  # USE
  `) }, "collections.OrderedDict is stdlib.");
add("collisions", "third-party-requirements", "drop", fn("get", "client.py"), {
  "client.py": t(`
    def get(url):
        return url
  `),
  "requirements.txt": "requests>=2\n",
  "app.py": t(`
    import requests
    requests.get("u")  # USE
  `) }, "requests is declared in requirements.txt and absent from the repo.");
add("collisions", "third-party-undeclared", "keep", fn("get", "client.py"), {
  "client.py": t(`
    def get(url):
        return url
  `),
  "app.py": t(`
    import mysterylib
    mysterylib.get("u")  # USE
  `) }, "undeclared, non-stdlib, not in repo: unknown -> keep.");
add("collisions", "third-party-pyproject", "drop", fn("array", "arrs.py"), {
  "arrs.py": t(`
    def array(x):
        return x
  `),
  "pyproject.toml": t(`
    [project]
    name = "demo"
    dependencies = ["numpy>=1.20"]
  `),
  "app.py": t(`
    import numpy as np
    np.array([1])  # USE
  `) }, "numpy declared in pyproject dependencies.");
add("collisions", "third-party-from-import", "drop", cl("BaseModel", "base.py"), {
  "base.py": t(`
    class BaseModel:
        pass
  `),
  "requirements.txt": "pydantic\n",
  "app.py": t(`
    from pydantic import BaseModel
    class M(BaseModel):
        pass
    BaseModel()  # USE
  `) }, "pydantic is declared; BaseModel is not the repo class.");
add("collisions", "builtin-name-unknown", "keep", fn("len", "util.py"), { "util.py": t(`
    def len(x):
        return 0
  `),
  "app.py": t(`
    n = len([1])  # USE
  `) }, "contract: builtins and everything else mean unknown -> keep (a precision loss, not a recall loss).");

// ================= conditional definitions =================
add("conditional", "use-file-version-branches", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import sys
    if sys.version_info >= (3, 8):
        def helper():
            return 1
    else:
        def helper():
            return 2
    helper()  # USE
  `) }, "the name is defined locally (both branches) in app.py; no import.");
add("conditional", "changed-file-two-defs", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    import sys
    if sys.platform == "win32":
        def helper():
            return 1
    else:
        def helper():
            return 2
  `),
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "two conditional definitions of the same name; either is reached.");
add("conditional", "platform-import-changed", "keep", fn("helper", "posiximpl.py"), {
  "posiximpl.py": t(`
    def helper():
        pass
  `), "winimpl.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    import sys
    if sys.platform == "win32":
        from winimpl import helper
    else:
        from posiximpl import helper
    helper()  # USE
  `) }, "if/else imports (contract covers if/else): both are candidates.");
add("conditional", "platform-import-neither", "drop", fn("helper", "other.py"), {
  "other.py": t(`
    def helper():
        pass
  `), "posiximpl.py": t(`
    def helper():
        pass
  `), "winimpl.py": t(`
    def helper():
        pass
  `),
  "app.py": t(`
    import sys
    if sys.platform == "win32":
        from winimpl import helper
    else:
        from posiximpl import helper
    helper()  # USE
  `) }, "neither branch imports other.py.");

// ================= nested classes =================
add("nested-class", "qualified-construct-and-call", "keep", me("go", "Inner", "nest.py"), { "nest.py": t(`
    class Outer:
        class Inner:
            def go(self):
                pass
  `),
  "app.py": t(`
    from nest import Outer
    Outer.Inner().go()  # USE
  `) }, "nested class instance method call.");
add("nested-class", "self-in-inner", "keep", me("go", "Inner", "nest.py"), { "nest.py": t(`
    class Outer:
        class Inner:
            def go(self):
                pass
            def other(self):
                self.go()  # USE
  `) }, "same nested class.");
add("nested-class", "self-in-outer-is-not-inner", "drop", me("go", "Inner", "nest.py"), { "nest.py": t(`
    class Outer:
        class Inner:
            def go(self):
                pass
        def run(self):
            self.go()  # USE
  `) }, "lexical nesting is not inheritance: Outer instances have no `go`.");

// ================= async / generators =================
add("async-gen", "await-call", "keep", fn("fetch", "net.py"), { "net.py": t(`
    async def fetch():
        return 1
  `),
  "app.py": t(`
    from net import fetch
    async def main():
        await fetch()  # USE
  `) }, "await of an imported coroutine function.");
add("async-gen", "async-for", "keep", fn("stream", "net.py"), { "net.py": t(`
    async def stream():
        yield 1
  `),
  "app.py": t(`
    from net import stream
    async def main():
        async for x in stream():  # USE
            pass
  `) }, "async generator call in `async for`.");
add("async-gen", "yield-from", "keep", fn("gen", "g.py"), { "g.py": t(`
    def gen():
        yield 1
  `),
  "app.py": t(`
    from g import gen
    def outer():
        yield from gen()  # USE
  `) }, "`yield from` call.");
add("async-gen", "gather-comprehension", "keep", fn("fetch", "net.py"), { "net.py": t(`
    async def fetch(x):
        return x
  `),
  "app.py": t(`
    import asyncio
    from net import fetch
    async def main(xs):
        return await asyncio.gather(*[fetch(x) for x in xs])  # USE
  `) }, "call inside comprehension inside call args.");
add("async-gen", "asyncio-sleep-stdlib", "drop", fn("sleep", "util.py"), { "util.py": t(`
    async def sleep(n):
        pass
  `),
  "app.py": t(`
    import asyncio
    async def main():
        await asyncio.sleep(1)  # USE
  `) }, "asyncio is stdlib.");
add("async-gen", "async-with-as-shadow", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    async def main(session):
        async with session() as helper:
            await helper()  # USE
  `) }, "async with ... as binds a local.");
add("async-gen", "async-method-self", "keep", me("fetch", "Client", "net.py"), { "net.py": t(`
    class Client:
        async def fetch(self):
            return 1
        async def run(self):
            return await self.fetch()  # USE
  `) }, "self.fetch() in the same class.");

// ================= annotations (incl. strings) =================
const USER = { "models.py": t(`
  class User:
      def save(self):
          pass
`), "other.py": t(`
  class Account:
      def save(self):
          pass
`) };
add("annotations", "annotation-is-not-a-call", "drop", cl("User", "models.py"), { ...USER,
  "app.py": t(`
    from models import User
    def f(u: User):  # USE
        return u
  `) }, "annotation position is not a call site.");
add("annotations", "string-annotation-is-not-a-call", "drop", cl("User", "models.py"), { ...USER,
  "app.py": t(`
    from models import User
    def f(u: "User"):  # USE
        return u
  `) }, "string annotation is not a call site.");
add("annotations", "param-annotated-receiver", "keep", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    from models import User
    def f(u: User):
        u.save()  # USE
  `) }, "receiver annotated with the owning class.");
add("annotations", "string-annotated-receiver", "keep", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    def f(u: "User"):
        u.save()  # USE
  `) }, "forward reference as string.");
add("annotations", "annotated-other-class", "drop", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    from other import Account
    def f(a: Account):
        a.save()  # USE
  `) }, "receiver annotated as an unrelated repo class.");
add("annotations", "optional-wrapper", "keep", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    from typing import Optional
    from models import User
    def f(u: Optional[User]):
        u.save()  # USE
  `) }, "Optional[User] still means a User.");
add("annotations", "variable-annotation", "keep", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    from models import User
    def f(make):
        u: User = make()
        u.save()  # USE
  `) }, "annotated variable.");
add("annotations", "pep604-union", "keep", me("save", "User", "models.py"), { ...USER,
  "app.py": t(`
    from models import User
    def f(u: User | None):
        u.save()  # USE
  `) }, "`User | None` annotation.");

// ================= unresolved dynamic constructs (must keep) =================
add("dynamic", "call-result-receiver", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    def f(make):
        obj = make()
        obj.run()  # USE
  `) }, "receiver from an unknown call: unresolved -> keep.");
add("dynamic", "subscript-receiver", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    def f(workers):
        workers[0].run()  # USE
  `) }, "subscript receiver.");
add("dynamic", "loop-receiver", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    def f(workers):
        for w in workers:
            w.run()  # USE
  `) }, "loop variable receiver.");
add("dynamic", "attribute-chain-receiver", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    class App:
        def go(self):
            self.worker.run()  # USE
  `) }, "self.worker.run(): chain receiver, type unknown.");
add("dynamic", "untyped-param-receiver", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    def f(w):
        w.run()  # USE
  `) }, "unannotated parameter.");
add("dynamic", "import-module-result", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    import importlib
    def f(name):
        importlib.import_module(name).helper()  # USE
  `) }, "dynamic import: the receiver may well be the module pkg.util.", { risk: "contract: function member call with non-module-alias unknown receiver => drop" });
add("dynamic", "dunder-import-var", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    def f():
        mod = __import__("pkg.util", fromlist=["helper"])
        mod.helper()  # USE
  `) }, "local variable holding a dynamically imported module.", { risk: "contract: drop for local-instance receivers" });
add("dynamic", "registry-call", "keep", me("run", "Worker", "w.py"), { "w.py": t(`
    class Worker:
        def run(self):
            pass
  `),
  "app.py": t(`
    REGISTRY = {}
    def f(k):
        REGISTRY[k]().run()  # USE
  `) }, "receiver is the result of calling a registry lookup.");
add("dynamic", "call-on-builtin-instance-method-name", "keep", me("append", "Buf", "w.py"), { "w.py": t(`
    class Buf:
        def append(self, x):
            pass
  `),
  "app.py": t(`
    def f(buf):
        buf.append(1)  # USE
  `) }, "parameter with unknown type may be a Buf, even though `append` also exists on lists.");

// ================= syntax errors =================
add("syntax-error", "trailing-garbage-in-use-file", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
    def broken(:
        pass
    x = = 1
  `) }, "tree-sitter error recovery must still expose the valid call above the error.");
add("syntax-error", "broken-changed-file", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def helper():
        pass
    class (:
        oops
  `),
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "the changed file has a later syntax error; the valid symbol is still extracted and its usage found.");
add("syntax-error", "garbage-sibling-file", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "garbage.py": "def (((( ]]]] @@@ \u0000\n",
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "an unparsable sibling file must not break the walk or other usages.");
add("syntax-error", "python2-print", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "legacy.py": t(`
    from pkg.util import helper
    print "hello"
    helper()  # USE
  `) }, "Python 2 syntax; the call is recoverable (or at least nothing throws).");

// ================= CRLF =================
add("crlf", "import-call", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    x = 1
    helper()  # USE
  `) }, "CRLF line endings everywhere; reported line must still be the call's line.", { crlf: true });
add("crlf", "shadow-param", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    def run(helper):
        return helper()  # USE
  `) }, "CRLF + shadowing.", { crlf: true });
add("crlf", "method-self", "keep", me("run", "Base", "base.py"), { "base.py": t(`
    class Base:
        def run(self):
            pass
        def go(self):
            self.run()  # USE
  `) }, "CRLF + self call; symbol line ranges must not drift.", { crlf: true });

// ================= unicode =================
add("unicode", "identifier", "keep", fn("größe", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def größe():
        return 1
  `),
  "app.py": t(`
    from pkg.util import größe
    größe()  # USE
  `) }, "non-ASCII identifiers.");
add("unicode", "astral-chars-before-call", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    print("日本語 😀 emoji"); helper()  # USE
  `) }, "multi-byte / astral characters earlier on the same line.");
add("unicode", "shadow-identifier", "drop", fn("größe", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def größe():
        return 1
  `),
  "app.py": t(`
    from pkg.util import größe
    def run(größe):
        größe()  # USE
  `) }, "shadowing with non-ASCII names.");

// ================= large files =================
const filler = (n: number, p = "f") => Array.from({ length: n }, (_, i) => `def ${p}${i}(a, b):\n    return a + b + ${i}\n`).join("\n");
add("large", "call-at-end-of-big-use-file", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": "from pkg.util import helper\n" + filler(4000) + "\nhelper()  # USE\n" }, "> 200 KB use file (beyond tree-sitter's default 32 KB read chunk).");
add("large", "big-changed-file-symbol-at-end", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E,
  "pkg/util.py": filler(3000, "g") + "\ndef helper():\n    return 1\n",
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "symbol extraction on a large changed file.");
add("large", "shadow-at-end-of-big-file", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": "from pkg.util import helper\n" + filler(4000) + "\ndef run(helper):\n    helper()  # USE\n" }, "scope analysis still works at the end of a very large file.");

// ================= layout: src/lib/scripts =================
add("layout", "src-layout", "keep", fn("helper", "src/pkg/util.py"), { "src/pkg/__init__.py": E, "src/pkg/util.py": UTIL,
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "contract: modules are also searched under src/.");
add("layout", "lib-layout", "keep", fn("helper", "lib/pkg/util.py"), { "lib/pkg/__init__.py": E, "lib/pkg/util.py": UTIL,
  "app.py": t(`
    from pkg.util import helper
    helper()  # USE
  `) }, "contract: also under lib/.");
add("layout", "scripts-dir-sibling", "keep", fn("helper", "scripts/util.py"), { "scripts/util.py": UTIL,
  "scripts/run.py": t(`
    from util import helper
    helper()  # USE
  `) }, "script directory is on sys.path: the importing file's directory chain is searched.");
add("layout", "two-candidates-both-returned", "keep", fn("helper", "util.py"), { "util.py": UTIL, "scripts/util.py": UTIL,
  "scripts/run.py": t(`
    from util import helper
    helper()  # USE
  `) }, "scripts/util.py and the root util.py both match; all candidates returned -> keep.");

// ================= local binding in the changed file / contract basics =================
add("local", "same-file-call", "keep", fn("helper", "pkg/util.py"), { "pkg/__init__.py": E, "pkg/util.py": t(`
    def helper():
        pass
    def run():
        helper()  # USE
  `) }, "local binding keeps iff the usage file is the changed file.");
add("local", "other-file-own-def", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    def helper():
        pass
    def run():
        helper()  # USE
  `) }, "app.py's own top-level helper (local) is not pkg.util.helper.");
add("local", "other-file-own-class", "drop", cl("User", "models.py"), { "models.py": t(`
    class User:
        pass
  `),
  "app.py": t(`
    class User:
        pass
    User()  # USE
  `) }, "app.py's own class named User.");

// ================= cross-language =================
add("cross-lang", "ts-usage-of-py-symbol", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.ts": t(`
    import { helper } from "./pkg/util";
    helper(); // USE
  `) }, "contract: a .py symbol only matches .py usages.");
add("cross-lang", "py-usage-of-ts-symbol", "drop", fn("helper", "util.ts"), {
  "util.ts": t(`
    export function helper() { return 1; }
  `),
  "app.py": t(`
    from util import helper
    helper()  # USE
  `) }, "contract: a .ts symbol only matches .ts usages (and vice versa).");

// ================= misc: lambda/walrus/default scoping and conditional expression =================
add("misc", "ternary-call", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    x = helper() if True else None  # USE
  `) }, "call within conditional expression.");
add("misc", "nested-call-argument", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    print(helper(1))  # USE
  `) }, "call nested as an argument.");
add("misc", "passed-as-argument-not-call", "drop", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    cbs = list(map(helper, [1]))  # USE
  `) }, "contract: `foo` passed as an argument is NOT a call site (only decorators are the exception).");
add("misc", "method-reference-not-call", "drop", me("run", "Base", "base.py"), { ...BASE,
  "app.py": t(`
    from base import Base
    b = Base()
    cb = b.run  # USE
  `) }, "bound-method reference without a call is not a call site.");
add("misc", "call-in-fstring", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    s = f"{helper()}"  # USE
  `) }, "call inside an f-string replacement field is still a call (grammar permitting).");
add("misc", "call-in-default-arg-class-body", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    class C:
        x = helper()  # USE
  `) }, "class-body call of the global import (no class-scope shadow).");
add("misc", "global-keyword-read-only", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    def run():
        global helper
        helper()  # USE
  `) }, "`global helper` without assignment does not create a new binding; still the import.", { risk: "contract lists 'global' as shadowing, but without any assignment the name still refers to the import" });
add("misc", "del-then-call-keep", "keep", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    def run():
        for i in range(3):
            helper()  # USE
  `) }, "call in a loop body, loop var is another name.");
add("misc", "match-capture", "any", fn("helper", "pkg/util.py"), { ...PKG,
  "app.py": t(`
    from pkg.util import helper
    def run(x):
        match x:
            case helper:
                helper()  # USE
  `) }, "match-case capture pattern shadows helper (Python 3.10); grammar support varies, so only no-crash is asserted.");
