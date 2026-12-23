import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { CodeSymbol, SymbolGraph } from "../graph/types.js";
import { findUsagesInWorktree, UsageLocation } from "../graph/usage.js";

export interface ConflictCandidate {
  symbolName: string;
  changedIn: "A" | "B";
  changedAt: { filePath: string; startLine: number; endLine: number };
  usedIn: "A" | "B";
  usageLocation: UsageLocation;
}

function toRelativePosix(root: string, filePath: string): string {
  return relative(root, filePath).split(sep).join("/");
}

function stripExtension(path: string): string {
  return path.replace(/\.(d\.)?(tsx?|jsx?|mjs|cjs)$/, "");
}

const EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs"];
const REEXPORT = /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s*from\b|\bexport\s*=\s*require\s*\(|\bmodule\.exports\s*=\s*require\s*\(/;

/** Normalizes a repo-relative posix path: no "./" prefix, no trailing slash, "" for the root. */
function cleanRel(path: string): string {
  const n = posix.normalize(path).replace(/\/+$/, "");
  return n === "." ? "" : n;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Finds the file an import target (extension-less, repo-relative) points at, in any of `roots`. */
function findTargetFile(target: string, roots: string[]): string | undefined {
  const base = stripExtension(target);
  const index = base ? `${base}/index` : "index";
  const candidates = [target, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => index + e)];
  for (const root of roots) {
    for (const cand of candidates) {
      if (cand && isFile(join(root, cand))) return join(root, cand);
    }
  }
  return undefined;
}

function isBarrel(file: string): boolean {
  try {
    return REEXPORT.test(readFileSync(file, "utf8"));
  } catch {
    return true; // unreadable: unknown, keep
  }
}

/**
 * Does import specifier `spec`, written inside `usageRel`, point at the file `changedRel`?
 * A target that is an index/barrel that re-exports, or an index that cannot be found,
 * is treated as unknown and kept (recall over precision).
 */
function specResolvesTo(
  spec: string,
  usageRel: string,
  changedRel: string,
  roots: string[] = []
): boolean {
  const joined = cleanRel(posix.join(posix.dirname(usageRel), spec));
  const target = stripExtension(joined);
  const changed = stripExtension(changedRel);
  const index = target ? `${target}/index` : "index";
  if (target === changed || index === changed) return true;

  const file = findTargetFile(joined, roots);
  if (file) return isBarrel(file);

  // Nothing found on disk. A directory-style specifier (".", "..", trailing slash, ./index,
  // or no extension) could be a barrel we cannot see: keep it.
  return /(^|\/)index$/.test(target) || /\/$/.test(spec) || /^\.{1,2}$/.test(spec);
}

/**
 * Decides whether a call site is plausibly a use of the symbol that changed,
 * rather than an unrelated symbol that shares its name.
 *
 * Matching is deliberately conservative: when a name cannot be resolved (a
 * global, a nested-scope binding, require(), ...) the usage is kept, so the
 * only candidates dropped are ones we can positively show are unrelated.
 */
export function isUsageOfSymbol(
  usage: UsageLocation,
  symbol: CodeSymbol,
  changedRoot: string,
  otherRoot: string
): boolean {
  if (!usage.style) return true; // usage carries no scope info: keep legacy behaviour

  const binding = usage.binding ?? { kind: "unknown" as const };
  const usageRel = toRelativePosix(otherRoot, usage.filePath);
  const changedRel = toRelativePosix(changedRoot, symbol.filePath);

  // Methods are only ever called through a receiver (obj.method()). We cannot
  // infer the receiver's type, but a receiver imported from an npm package
  // cannot be an instance of a class declared in this repo.
  if (symbol.kind === "method") {
    return usage.style === "member" && binding.kind !== "package";
  }

  // Functions and classes. A member call (x.name()) only counts when x is an
  // import of the very file that changed (import * as x from "./changed.js").
  if (usage.style === "member") {
    return binding.kind === "relative" && specResolvesTo(binding.spec, usageRel, changedRel, [otherRoot, changedRoot]);
  }

  // Direct calls (name()) and constructions (new Name()).
  switch (binding.kind) {
    case "relative":
      return specResolvesTo(binding.spec, usageRel, changedRel, [otherRoot, changedRoot]);
    case "package":
      return false; // comes from an npm package, not from this repo
    case "local":
      return usageRel === changedRel; // shadowed by a same-named declaration elsewhere
    default:
      return true;
  }
}

function detectOneDirection(
  changedGraph: SymbolGraph,
  changedLabel: "A" | "B",
  changedWorktreePath: string,
  otherWorktreePath: string,
  otherLabel: "A" | "B"
): ConflictCandidate[] {
  const changedNames = [...changedGraph.keys()];
  if (changedNames.length === 0) return [];

  const usages = findUsagesInWorktree(otherWorktreePath, changedNames);
  const candidates: ConflictCandidate[] = [];
  // One candidate per (usage location, changed symbol file + name). A usage that
  // matches symbols in several changed files is reported once per file.
  const seen = new Set<string>();

  for (const usage of usages) {
    const changedSymbols = changedGraph.get(usage.name);
    if (!changedSymbols) continue;

    for (const changedSymbol of changedSymbols) {
      if (!isUsageOfSymbol(usage, changedSymbol, changedWorktreePath, otherWorktreePath)) continue;

      const key = [usage.filePath, usage.line, usage.style ?? "", usage.name, changedSymbol.filePath, changedSymbol.kind, changedSymbol.kind === "method" ? changedSymbol.startLine : 0].join("\0");
      if (seen.has(key)) continue;
      seen.add(key);

      candidates.push({
        symbolName: usage.name,
        changedIn: changedLabel,
        changedAt: {
          filePath: changedSymbol.filePath,
          startLine: changedSymbol.startLine,
          endLine: changedSymbol.endLine,
        },
        usedIn: otherLabel,
        usageLocation: usage,
      });
    }
  }

  return candidates;
}

export function detectConflicts(
  changedInA: SymbolGraph,
  changedInB: SymbolGraph,
  pathA: string,
  pathB: string
): ConflictCandidate[] {
  return [
    ...detectOneDirection(changedInA, "A", pathA, pathB, "B"),
    ...detectOneDirection(changedInB, "B", pathB, pathA, "A"),
  ];
}