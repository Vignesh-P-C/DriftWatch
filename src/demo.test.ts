import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

describe("demo script", () => {
  it("shows a clean git merge and clean tsc, yet DriftWatch flags the semantic conflict", () => {
    const out = execFileSync("bash", [join(__dirname, "..", "demo", "run-demo.sh")], { encoding: "utf8", timeout: 90_000, env: { ...process.env, GEMINI_API_KEY: "", DRIFTWATCH_LLM_PROVIDER: "" } });
    expect(out).toContain("git merge: clean, no textual conflict");
    expect(out).toContain("tsc: no errors");
    expect(out).toContain("Found 1 conflict candidate(s)");
    expect(out).toMatch(/"applyDiscount" changed in worktree A .*used in worktree B at .*checkout\.ts:5/);
  }, 100_000);
});
