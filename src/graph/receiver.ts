import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";
import { readFileSync } from "node:fs";
import type { Binding } from "./usage.js";
import { parseSource } from "./parse.js";

type Node = Parser.SyntaxNode;

/** Where the evidence for a receiver's class came from. */
export type TypeOrigin = "new" | "annotation" | "static" | "prop";

export interface ReceiverType {
  /** Class-like name: `Cls` from `new Cls()`, `: Cls`, `Cls.m()`, or a property declared `: Cls`. */
  name: string;
  binding: Binding;
  origin: TypeOrigin;
}

/** What the syntax of a member call's receiver says about its class. Absent fields mean "no evidence". */
export interface ReceiverInfo {
  form: "this" | "super" | "this.prop" | "ident" | "new" | "other";
  /** For this / super / this.prop: the named class the call sits in. */
  enclosingClass?: string;
  types?: ReceiverType[];
}

/** Class/interface declarations of a worktree, name-based (no module resolution). */
export interface ClassIndex {
  /** name -> names it extends / implements */
  supers: Map<string, Set<string>>;
  subs: Map<string, Set<string>>;
  /** declared class names */
  classes: Set<string>;
  /** declared class + interface names */
  types: Set<string>;
  /** interface names (structural typing: anything may satisfy them) */
  interfaces: Set<string>;
  /** classes whose heritage is computed (mixin calls etc.), so their ancestry is not fully known */
  opaque: Set<string>;
}

export function createClassIndex(): ClassIndex {
  return { supers: new Map(), subs: new Map(), classes: new Set(), types: new Set(), interfaces: new Set(), opaque: new Set() };
}

const language = TypeScript.typescript;
const classQuery = new Parser.Query(
  language,
  `[(class_declaration) (abstract_class_declaration) (class) (interface_declaration)] @c`
);

function addTo(map: Map<string, Set<string>>, k: string, v: string): void {
  let s = map.get(k);
  if (!s) map.set(k, (s = new Set()));
  s.add(v);
}

function lastName(node: Node): string | undefined {
  switch (node.type) {
    case "identifier":
    case "type_identifier":
    case "property_identifier":
      return node.text;
    case "member_expression":
      return node.childForFieldName("property")?.text;
    case "nested_type_identifier":
      return node.childForFieldName("name")?.text;
    case "generic_type":
      return node.childForFieldName("name") ? lastName(node.childForFieldName("name")!) : undefined;
    default:
      return undefined;
  }
}

function allIdentifiers(node: Node, out: string[]): void {
  if (node.type === "identifier" || node.type === "type_identifier") out.push(node.text);
  for (const c of node.namedChildren) allIdentifiers(c, out);
}

function declaredClassName(cls: Node): string | undefined {
  const n = cls.childForFieldName("name");
  if (n) return n.text;
  if (cls.type === "class" && cls.parent?.type === "variable_declarator") return cls.parent.childForFieldName("name")?.text;
  return undefined;
}

/** Records the classes / interfaces / methods of one parsed file. */
export function indexTree(root: Node, index: ClassIndex): void {
  // Top-level variables: `const M = Mixin(Base); class Foo extends M` hides Foo's real ancestry.
  const variables = new Set<string>();
  for (const child of root.namedChildren) {
    const node = child.type === "export_statement" ? child.childForFieldName("declaration") : child;
    if (node && (node.type === "lexical_declaration" || node.type === "variable_declaration")) {
      for (const d of node.namedChildren) {
        const n = d.type === "variable_declarator" ? d.childForFieldName("name") : null;
        if (n?.type === "identifier") variables.add(n.text);
      }
    }
  }
  for (const m of classQuery.matches(root)) {
    const cls = m.captures[0].node;
    const name = declaredClassName(cls);
    if (!name) continue;
    index.types.add(name);
    if (cls.type !== "interface_declaration") index.classes.add(name);
    else index.interfaces.add(name);
    const supers: string[] = [];
    for (const c of cls.namedChildren) {
      if (c.type === "class_heritage") {
        for (const clause of c.namedChildren) {
          for (const h of clause.namedChildren) {
            if (h.type === "type_arguments") continue;
            const ln = lastName(h);
            if (ln && h.type !== "call_expression") supers.push(ln);
            else {
              allIdentifiers(h, supers); // mixin(Base), cond ? A : B: keep every name mentioned
              index.opaque.add(name);
            }
          }
        }
      } else if (c.type === "extends_type_clause") {
        for (const h of c.namedChildren) {
          const ln = lastName(h);
          if (ln) supers.push(ln);
        }
      }
    }
    if (supers.some((s) => variables.has(s))) index.opaque.add(name);
    for (const s of supers) {
      addTo(index.supers, name, s);
      addTo(index.subs, s, name);
    }
  }
}

/** Adds a file (e.g. a changed file in the other worktree) to the index. */
export function indexFile(filePath: string, index: ClassIndex): void {
  const parser = new Parser();
  parser.setLanguage(language);
  indexTree(parseSource(parser, readFileSync(filePath, "utf8")).rootNode, index);
}

function closure(start: string, edges: Map<string, Set<string>>): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    for (const n of edges.get(stack.pop()!) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  }
  return seen;
}

/** True when `cls` or any of its ancestors has a computed heritage (e.g. `extends Mixin(Base)`). */
export function hasOpaqueAncestry(cls: string, index: ClassIndex): boolean {
  if (index.opaque.has(cls)) return true;
  for (const a of closure(cls, index.supers)) if (index.opaque.has(a)) return true;
  return false;
}

/** `cls` itself, everything it extends/implements, and everything that extends/implements it. */
export function relatedClasses(cls: string, index: ClassIndex): Set<string> {
  const out = closure(cls, index.supers);
  for (const s of closure(cls, index.subs)) out.add(s);
  out.add(cls);
  return out;
}

// ---------------------------------------------------------------- receiver analysis

const PREDEFINED: Record<string, string> = {
  string: "String", number: "Number", boolean: "Boolean", bigint: "BigInt", symbol: "Symbol", void: "undefined",
};

/** Names a type annotation node commits the value to; undefined when the type says nothing (any, object literal, ...). */
function typeNamesOf(node: Node | null | undefined): string[] | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "type_annotation":
    case "parenthesized_type":
      return typeNamesOf(node.namedChildren[0]);
    case "type_identifier":
      return [node.text];
    case "nested_type_identifier":
    case "generic_type": {
      const n = lastName(node);
      return n ? [n] : undefined;
    }
    case "array_type":
    case "tuple_type":
      return ["Array"];
    case "predefined_type": {
      const p = PREDEFINED[node.text];
      return p ? [p] : undefined;
    }
    case "union_type":
    case "intersection_type": {
      const out: string[] = [];
      for (const c of node.namedChildren) {
        if (c.type === "literal_type" && /^(undefined|null)$/.test(c.text)) continue;
        const sub = typeNamesOf(c);
        if (!sub) return undefined; // any member we cannot name could be the class
        out.push(...sub);
      }
      return out.length ? out : undefined;
    }
    default:
      return undefined;
  }
}

function patternIds(p: Node, out: string[]): void {
  if (p.type === "identifier" || p.type === "shorthand_property_identifier_pattern") out.push(p.text);
  else if (p.type === "pair_pattern") { const v = p.childForFieldName("value"); if (v) patternIds(v, out); }
  else if (p.type === "assignment_pattern" || p.type === "object_assignment_pattern") { const l = p.childForFieldName("left"); if (l) patternIds(l, out); }
  else for (const c of p.namedChildren) patternIds(c, out);
}

type Resolver = (name: string) => Binding;

function mkTypes(names: string[] | undefined, origin: TypeOrigin, resolve: Resolver): ReceiverType[] | undefined {
  return names?.map((name) => ({ name, binding: resolve(name), origin }));
}

function stripWrappers(n: Node | null): Node | null {
  let c = n;
  while (c && (c.type === "parenthesized_expression" || c.type === "non_null_expression")) c = c.namedChildren[0] ?? null;
  return c;
}

/** Types implied by an initialiser: `new Cls()`, `x as Cls`. */
function typesOfValue(value: Node | null, resolve: Resolver): ReceiverType[] | undefined {
  const v = stripWrappers(value);
  if (!v) return undefined;
  if (v.type === "new_expression") {
    const c = v.childForFieldName("constructor");
    const n = c ? lastName(c) : undefined;
    return n ? mkTypes([n], "new", resolve) : undefined;
  }
  if (v.type === "as_expression" || v.type === "satisfies_expression") {
    return mkTypes(typeNamesOf(v.namedChildren[v.namedChildren.length - 1]), "annotation", resolve);
  }
  return undefined;
}

const FUNCTION_SCOPES = new Set([
  "arrow_function", "function_expression", "function", "function_declaration",
  "generator_function", "generator_function_declaration", "method_definition",
]);
const NON_CLASS_THIS = new Set(["function_expression", "function", "function_declaration", "generator_function", "generator_function_declaration"]);
const CLASS_NODES = new Set(["class_declaration", "abstract_class_declaration", "class"]);

/** The class whose `this` is meant at `node`, or null (plain function, object literal, top level). */
function enclosingClassNode(node: Node): Node | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (NON_CLASS_THIS.has(cur.type)) return null;
    if (cur.type === "method_definition" && cur.parent?.type !== "class_body") return null;
    if (CLASS_NODES.has(cur.type)) return cur;
  }
  return null;
}

interface Found { found: boolean; types?: ReceiverType[] }

const declCache = new WeakMap<Resolver, Map<number, Map<string, Found>>>();

/** Every name declared directly in `block`, first declaration wins. Cached per block so a file with many call sites stays linear. */
function declarationsOf(block: Node, resolve: Resolver): Map<string, Found> {
  const cacheable = typeof block.id === "number";
  let perBlock: Map<number, Map<string, Found>> | undefined;
  if (cacheable) {
    perBlock = declCache.get(resolve);
    if (!perBlock) declCache.set(resolve, (perBlock = new Map()));
    const hit = perBlock.get(block.id);
    if (hit) return hit;
  }
  const out = new Map<string, Found>();
  const add = (n: string, f: Found) => { if (!out.has(n)) out.set(n, f); };
  for (const child of block.namedChildren) {
    const node = child.type === "export_statement" ? child.childForFieldName("declaration") : child;
    if (!node) continue;
    if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
      for (const d of node.namedChildren) {
        if (d.type !== "variable_declarator") continue;
        const target = d.childForFieldName("name");
        if (!target) continue;
        if (target.type === "identifier") {
          if (out.has(target.text)) continue;
          const ann = typeNamesOf(d.childForFieldName("type"));
          add(target.text, { found: true, types: mkTypes(ann, "annotation", resolve) ?? typesOfValue(d.childForFieldName("value"), resolve) });
          continue;
        }
        const ids: string[] = [];
        patternIds(target, ids);
        for (const id of ids) add(id, { found: true });
      }
    } else if (node.type === "class_declaration" || node.type === "abstract_class_declaration") {
      const n = node.childForFieldName("name")?.text;
      if (n) add(n, { found: true, types: [{ name: n, binding: resolve(n), origin: "static" }] });
    } else if (node.type === "function_declaration" || node.type === "generator_function_declaration" || node.type === "enum_declaration" || node.type === "internal_module") {
      const n = node.childForFieldName("name")?.text;
      if (n) add(n, { found: true });
    }
  }
  if (cacheable && perBlock) perBlock.set(block.id, out);
  return out;
}
function scanDeclarations(block: Node, name: string, resolve: Resolver): Found {
  return declarationsOf(block, resolve).get(name) ?? { found: false };
}
function findLocal(node: Node, name: string, resolve: Resolver): Found {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (FUNCTION_SCOPES.has(cur.type)) {
      const single = cur.childForFieldName("parameter");
      if (single?.type === "identifier" && single.text === name) return { found: true };
      const params = cur.childForFieldName("parameters");
      if (params) {
        for (const p of params.namedChildren) {
          const pat = p.childForFieldName("pattern") ?? (p.type === "assignment_pattern" ? p.childForFieldName("left") : null) ?? p.namedChildren.find((c) => c.type === "identifier" || c.type.endsWith("_pattern")) ?? null;
          if (!pat) continue;
          const ids: string[] = [];
          patternIds(pat, ids);
          if (!ids.includes(name)) continue;
          if (pat.type === "identifier") return { found: true, types: mkTypes(typeNamesOf(p.childForFieldName("type")), "annotation", resolve) };
          return { found: true };
        }
      }
      if ((cur.type === "function_expression" || cur.type === "function") && cur.childForFieldName("name")?.text === name) return { found: true };
    }
    switch (cur.type) {
      case "statement_block":
      case "program":
      case "switch_case":
      case "switch_default":
      case "class_static_block": {
        const f = scanDeclarations(cur, name, resolve);
        if (f.found) return f;
        break;
      }
      case "for_in_statement": {
        const left = cur.childForFieldName("left");
        const ids: string[] = [];
        if (left) patternIds(left, ids);
        if (ids.includes(name)) return { found: true };
        break;
      }
      case "for_statement": {
        const init = cur.childForFieldName("initializer");
        if (init) {
          const f = scanDeclarations({ namedChildren: [init] } as unknown as Node, name, resolve);
          if (f.found) return f;
        }
        break;
      }
      case "catch_clause": {
        const p = cur.childForFieldName("parameter");
        const ids: string[] = [];
        if (p) patternIds(p, ids);
        if (ids.includes(name)) return { found: true };
        break;
      }
    }
  }
  return { found: false };
}

/** Declared type of property `prop` of class node `cls`: `prop: Cls`, `prop = new Cls()`, `constructor(private prop: Cls)`. */
function propertyTypes(cls: Node, prop: string, resolve: Resolver): ReceiverType[] | undefined {
  const body = cls.childForFieldName("body");
  if (!body) return undefined;
  for (const m of body.namedChildren) {
    if (m.type === "public_field_definition" && m.childForFieldName("name")?.text === prop) {
      return mkTypes(typeNamesOf(m.childForFieldName("type")), "prop", resolve) ?? typesOfValue(m.childForFieldName("value"), resolve)?.map((t) => ({ ...t, origin: "prop" as const }));
    }
    if (m.type === "method_definition" && m.childForFieldName("name")?.text === "constructor") {
      for (const p of m.childForFieldName("parameters")?.namedChildren ?? []) {
        const isProp = p.namedChildren.some((c) => c.type === "accessibility_modifier") || p.children.some((c) => c.type === "readonly");
        const id = p.childForFieldName("pattern");
        if (isProp && id?.type === "identifier" && id.text === prop) return mkTypes(typeNamesOf(p.childForFieldName("type")), "prop", resolve);
      }
    }
  }
  return undefined;
}

/** Classifies the receiver `object` of a member call `object.method()`. */
export function analyzeReceiver(object: Node | null, resolve: Resolver): ReceiverInfo {
  const o = stripWrappers(object);
  if (!o) return { form: "other" };
  if (o.type === "as_expression" || o.type === "satisfies_expression" || o.type === "type_assertion") {
    const t = mkTypes(typeNamesOf(o.type === "type_assertion" ? o.namedChildren[0] : o.namedChildren[o.namedChildren.length - 1]), "annotation", resolve);
    return { form: "other", types: t };
  }
  if (o.type === "await_expression") return { form: "other" };
  if (o.type === "this" || o.type === "super") {
    const cls = enclosingClassNode(o);
    return { form: o.type, enclosingClass: cls ? declaredClassName(cls) : undefined };
  }
  if (o.type === "new_expression") return { form: "new", types: typesOfValue(o, resolve) };
  if (o.type === "identifier") {
    const f = findLocal(o, o.text, resolve);
    if (f.found) return { form: "ident", types: f.types };
    return { form: "ident", types: [{ name: o.text, binding: resolve(o.text), origin: "static" }] };
  }
  if (o.type === "member_expression") {
    const base = stripWrappers(o.childForFieldName("object"));
    const prop = o.childForFieldName("property");
    if (base?.type === "this" && prop?.type === "property_identifier") {
      const cls = enclosingClassNode(base);
      if (!cls) return { form: "other" };
      return { form: "this.prop", enclosingClass: declaredClassName(cls), types: propertyTypes(cls, prop.text, resolve) };
    }
  }
  return { form: "other" };
}
