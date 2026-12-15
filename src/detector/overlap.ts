import { posix, relative, sep } from "node:path";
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

/** Does import specifier `spec`, written inside `usageRel`, point at the file `changedRel`? */
function specResolvesTo(spec: string, usageRel: string, changedRel: string): boolean {
  const target = stripExtension(posix.normalize(posix.join(posix.dirname(usageRel), spec)));
  const changed = stripExtension(changedRel);
  return target === changed || `${target}/index` === changed;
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
    return binding.kind === "relative" && specResolvesTo(binding.spec, usageRel, changedRel);
  }

  // Direct calls (name()) and constructions (new Name()).
  switch (binding.kind) {
    case "relative":
      return specResolvesTo(binding.spec, usageRel, changedRel);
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

  for (const usage of usages) {
    const changedSymbols = changedGraph.get(usage.name);
    if (!changedSymbols) continue;

    for (const changedSymbol of changedSymbols) {
      if (!isUsageOfSymbol(usage, changedSymbol, changedWorktreePath, otherWorktreePath)) continue;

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