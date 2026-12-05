import assert from "node:assert/strict";
import { test } from "node:test";
import { reportText, summarize, taskText, verifierStats } from "../src/report";

test("a run's row counts rounds, the cost after round 1, repeated findings, unchecked ones and escalations", () => {
  const sent = (round: number, title: string, severity = "major") => ({ round, reviewer: "spec", severity, title, rationale: "", status: "sent" }) as any;
  const row = summarize("2026-12-02T01-11-42-495Z-deliver-T-051", {
    outcome: "merged",
    task: { id: "T-051" },
    log: [
      { node: "delivery.researchTask", at: "", costUsd: 0.3 },
      { node: "delivery.implement", at: "", costUsd: 1 },
      { node: "review.verify", at: "", costUsd: 0.5, note: "1 call: 0 valid, 0 invalid, 0 conflict, 2 unchecked" },
      { node: "delivery.implement", at: "", costUsd: 0.75 },
      { node: "review.verify", at: "", costUsd: 0.25, note: "1 call: 1 valid, 0 invalid, 0 conflict" },
      { node: "delivery.escalate", at: "", note: "retry" },
    ],
    ledger: [sent(1, "Add postcss to package.json"), sent(2, "Add postcss to package.json"), sent(1, "A minor thing", "minor"), sent(2, "A minor thing", "minor")],
  });
  assert.equal(row.task, "T-051");
  assert.equal(row.rounds, 2);
  assert.equal(row.costUsd, 2.8);
  assert.equal(row.extraUsd, 1);
  assert.deepEqual(row.stages, { shape: 0.3, plan: 0, agent: 1.75, reviewers: 0, verifier: 0.75, walkthrough: 0, other: 0 }, "shaping is its own stage, not other");
  assert.deepEqual(row.repeated, ["Add postcss to package.json"]);
  assert.deepEqual(row.blockingPerRound, [["[major] Add postcss to package.json"], ["[major] Add postcss to package.json"]]);
  assert.equal(row.unchecked, 2);
  assert.equal(row.escalations, 1);
  assert.equal(row.tokens, undefined);
  const text = reportText([row, { ...row, task: "T-052", rounds: 1, extraUsd: 0, repeated: [], unchecked: 0, escalations: 0, costUsd: 1.5 }]);
  assert.match(text, /2 run\(s\), \$4\.30 in all, \$1\.00 \(23%\) after round 1\./);
  assert.match(text, /Where it went: shape \$0\.60 \(14%\)/, "shaping shows in the breakdown");
  assert.match(text, /Worth a look:\n  T-051 \([^)]+\): sent more than once: Add postcss to package\.json, 2 finding\(s\) the verifier couldn't check, 1 escalation\(s\)$/);
  assert.doesNotMatch(text, /T-052 \(/, "a clean run isn't listed");
});

test("tokens add up the agent's and the usage log's, and the verifier models are compared where both checked", () => {
  const tokens = (n: number) => ({ input: n, output: n, cacheRead: n, cacheWrite: n });
  const verify = [
    { round: 1, title: "a", severity: "minor", tier: "minor", model: "sonnet", verdict: "valid", kept: true, shadow: { model: "opus", verdict: "valid", agrees: true } },
    { round: 1, title: "b", severity: "minor", tier: "minor", model: "sonnet", verdict: "valid", kept: true, shadow: { model: "opus", verdict: "invalid", agrees: false } },
    { round: 1, title: "c", severity: "major", tier: "major", model: "opus", verdict: "invalid", kept: false },
  ];
  const row = summarize("r-deliver-T-1", { log: [{ node: "delivery.implement", at: "" }] }, { agentTokens: tokens(10), usageTokens: tokens(5), verify });
  assert.deepEqual(row.tokens, tokens(15));
  assert.equal(row.tokensComplete, true);
  assert.deepEqual(verifierStats([row]), [
    "  sonnet (minor): 2 finding(s), 2 valid, 0 invalid, 0 conflict, 0 unchecked; the main verifier also checked 2 and agreed on 1 (50%)",
    "  opus (major): 1 finding(s), 0 valid, 1 invalid, 0 conflict, 0 unchecked",
  ]);
  assert.match(reportText([row]), /Tokens: 60 \(15 input, 15 output, 15 cache reads, 15 cache writes\)\.\n\nVerifier models:/);
  assert.match(taskText(row), /^T-1 \(r-deliver-T-1\): unknown, 1 round\(s\)[\s\S]*Round 1: nothing blocking\n  verifier: valid \(minor\), valid \(minor\), invalid$/);
});

test("listing open runs skips files in the runs folder, such as checkpoints.db", async () => {
  const { openRuns } = await import("../src/runs");
  assert.doesNotThrow(() => openRuns());
});
