#!/usr/bin/env bash
# DriftWatch demo: two AI agents work in parallel worktrees. Git merges their work
# cleanly and the TypeScript compiler is happy, yet the merged code is wrong.
# DriftWatch flags it before the merge.
#
# Usage (from the repository root, after `npm install`):  bash demo/run-demo.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
TSC="$ROOT/node_modules/.bin/tsc"
DRIFTWATCH=("$ROOT/node_modules/.bin/tsx" "$ROOT/src/cli/index.ts")

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
git_() { git -c user.name=demo -c user.email=demo@example.com "$@"; }

say "1. A tiny shop codebase"
mkdir -p "$WORK/shop/src" && cd "$WORK/shop"
git_ init -q -b main
cat > src/pricing.ts <<'TS'
/** discount is a PERCENTAGE: 20 means 20% off. */
export function applyDiscount(price: number, discount: number): number {
  return price - price * (discount / 100);
}
TS
cat > tsconfig.json <<'JSON'
{ "compilerOptions": { "strict": true, "noEmit": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler" }, "include": ["src"] }
JSON
git_ add -A && git_ commit -q -m "base: percentage discounts"
echo "applyDiscount(100, 20) = 80   (20 means 20%)"

say "2. Agent A (worktree 'pricing') makes discounts a FRACTION: 0.2 means 20%"
git_ worktree add -q -b agent-a "$WORK/pricing"
cat > "$WORK/pricing/src/pricing.ts" <<'TS'
/** discount is a FRACTION: 0.2 means 20% off. */
export function applyDiscount(price: number, discount: number): number {
  return price - price * discount;
}
TS
git_ -C "$WORK/pricing" commit -q -am "pricing: discount is now a fraction"

say "3. Agent B (worktree 'checkout') adds a caller that still assumes percentages"
git_ worktree add -q -b agent-b "$WORK/checkout"
cat > "$WORK/checkout/src/checkout.ts" <<'TS'
import { applyDiscount } from "./pricing";

export function totalWithMemberDiscount(cart: number[]): number {
  const subtotal = cart.reduce((sum, p) => sum + p, 0);
  return applyDiscount(subtotal, 20); // 20% member discount
}
TS
git_ -C "$WORK/checkout" add -A && git_ -C "$WORK/checkout" commit -q -m "checkout: member discount"

say "4. What git and the compiler say about merging them"
git_ checkout -q -b merged agent-a
git_ merge -q --no-edit agent-b >/dev/null && echo "git merge: clean, no textual conflict"
"$TSC" -p tsconfig.json --pretty false && echo "tsc: no errors"
echo "totalWithMemberDiscount([100]) would now be 100 - 100 * 20 = $((100 - 100 * 20))  (a negative price)"

say "5. What DriftWatch says, before the merge"
git_ checkout -q main
"${DRIFTWATCH[@]}" check "$WORK/pricing" "$WORK/checkout" || true
