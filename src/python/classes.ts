import { readFileSync } from "node:fs";
import { parsePython, pyQuery, PyNode } from "./pyparse.js";

/** Class declarations of a worktree, name-based (no module resolution). Mirrors graph/receiver.ts's ClassIndex. */
export interface PyClassIndex {
  /** class name -> names of its bases (last component of dotted bases) */
  supers: Map<string, Set<string>>;
  subs: Map<string, Set<string>>;
  /** declared class names */
  classes: Set<string>;
  /** classes whose bases are computed (calls, variables, unpacking), so their ancestry is not fully known */
  opaque: Set<string>;
  /** typing.Protocol classes: structural, anything may satisfy them */
  protocols: Set<string>;
  /** abc.ABC / ABCMeta classes: virtual subclasses may be registered, so they are never provably unrelated */
  abcs: Set<string>;
  /** class name -> root identifiers of dotted bases (`models.Model` records `models`) */
  baseRoots: Map<string, Set<string>>;
}

export function createPyClassIndex(): PyClassIndex {
  return { supers: new Map(), subs: new Map(), classes: new Set(), opaque: new Set(), protocols: new Set(), abcs: new Set(), baseRoots: new Map() };
}

function addTo(map: Map<string, Set<string>>, k: string, v: string): void {
  let s = map.get(k);
  if (!s) map.set(k, (s = new Set()));
  s.add(v);
}

const IGNORED_BASES = new Set(["object", "Generic", "Protocol"]);

/** Names assigned at module level (not def/class/import): `Base = declarative_base()` hides the real base. */
function moduleVariables(root: PyNode): Set<string> {
  const vars = new Set<string>();
  const visit = (n: PyNode): void => {
    for (const c of n.namedChildren) {
      if (c.type === "expression_statement") {
        const a = c.namedChildren[0];
        if (a?.type === "assignment" || a?.type === "augmented_assignment") {
          const l = a.childForFieldName("left");
          const names = l ? (l.type === "identifier" ? [l] : l.namedChildren.filter((x) => x.type === "identifier")) : [];
          for (const x of names) vars.add(x.text);
        }
      } else if (["if_statement", "try_statement", "block", "else_clause", "elif_clause", "except_clause", "finally_clause", "with_statement", "for_statement", "while_statement"].includes(c.type)) visit(c);
    }
  };
  visit(root);
  return vars;
}

function baseName(n: PyNode): { name?: string; root?: string } {
  if (n.type === "identifier") return { name: n.text };
  if (n.type === "attribute") {
    let r: PyNode | null = n;
    while (r && r.type === "attribute") r = r.childForFieldName("object");
    return { name: n.childForFieldName("attribute")?.text, root: r?.type === "identifier" ? r.text : undefined };
  }
  return {};
}

/** Records the classes of one parsed file. */
export function indexPythonTree(root: PyNode, index: PyClassIndex): void {
  const variables = moduleVariables(root);
  for (const m of pyQuery(`(class_definition) @c`).matches(root)) {
    const cls = m.captures[0].node;
    const name = cls.childForFieldName("name")?.text;
    if (!name) continue;
    index.classes.add(name);
    const supers: string[] = [];
    const args = cls.childForFieldName("superclasses");
    for (const a of args?.namedChildren ?? []) {
      if (a.type === "comment") continue;
      if (a.type === "keyword_argument") {
        const k = a.childForFieldName("name")?.text;
        const v = a.childForFieldName("value");
        if (k === "metaclass" && v && baseName(v).name === "ABCMeta") index.abcs.add(name);
        continue;
      }
      let target: PyNode = a;
      if (a.type === "subscript") {
        // Generic[T] / Base[int]: the head names the base
        const head = a.childForFieldName("value");
        if (head && (head.type === "identifier" || head.type === "attribute")) target = head;
        else { index.opaque.add(name); continue; }
      }
      const { name: bn, root: br } = baseName(target);
      if (!bn) { index.opaque.add(name); continue; } // call, unpacking, ...
      if (br) addTo(index.baseRoots, name, br);
      if (bn === "Protocol") index.protocols.add(name);
      if (bn === "ABC") index.abcs.add(name);
      if (target.type === "identifier" && variables.has(bn)) index.opaque.add(name);
      if (!IGNORED_BASES.has(bn)) supers.push(bn);
    }
    for (const s of supers) {
      addTo(index.supers, name, s);
      addTo(index.subs, s, name);
    }
  }
}

export function indexPythonFile(filePath: string, index: PyClassIndex): void {
  indexPythonTree(parsePython(readFileSync(filePath, "utf8")).rootNode, index);
}

function closure(start: string, edges: Map<string, Set<string>>): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    for (const n of edges.get(stack.pop()!) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  }
  return seen;
}

/** True when `cls` or any of its ancestors has computed bases. */
export function pyHasOpaqueAncestry(cls: string, index: PyClassIndex): boolean {
  if (index.opaque.has(cls)) return true;
  for (const a of closure(cls, index.supers)) if (index.opaque.has(a)) return true;
  return false;
}

/**
 * `cls`, its ancestors, its descendants, and (multiple inheritance / mixins) every other base of those
 * descendants: a mixin method may legitimately call `self.m()` that a sibling base defines.
 */
export function pyRelatedClasses(cls: string, index: PyClassIndex): Set<string> {
  const out = closure(cls, index.supers);
  const descendants = closure(cls, index.subs);
  for (const d of descendants) {
    out.add(d);
    for (const a of closure(d, index.supers)) out.add(a);
  }
  out.add(cls);
  return out;
}
