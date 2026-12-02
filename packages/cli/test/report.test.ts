import assert from "node:assert/strict";
import { test } from "node:test";
import { reportText, summarize } from "../src/report";

test("a run's row counts rounds, the cost after round 1, repeated findings, unchecked ones and escalations", () => {
  const sent = (round: number, title: string, severity = "major") => ({ round, reviewer: "spec", severity, title, rationale: "", status: "sent" }) as any;
  const row = summarize("2026-12-02T01-11-42-495Z-deliver-T-051", {
    outcome: "merged",
    task: { id: "T-051" },
    log: [
      { node: "delivery.implement", at: "", costUsd: 1 },
      { node: "review.verify", at: "", costUsd: 0.5, note: "1 call: 0 valid, 0 invalid, 0 conflict, 2 unchecked" },
      { node: "delivery.implement", at: "", costUsd: 0.75 },
      { node: "review.verify", at: "", costUsd: 0.25, note: "1 call: 1 valid, 0 invalid, 0 conflict" },
      { node: "delivery.escalate", at: "", note: "retry" },
    ],
    ledger: [sent(1, "Add postcss to package.json"), sent(2, "Add postcss to package.json"), sent(1, "A minor thing", "minor"), sent(2, "A minor thing", "minor")],
  });
  assert.deepEqual(row, {
    runId: "2026-12-02T01-11-42-495Z-deliver-T-051",
    task: "T-051",
    outcome: "merged",
    rounds: 2,
    costUsd: 2.5,
    extraUsd: 1,
    repeated: ["Add postcss to package.json"],
    unchecked: 2,
    escalations: 1,
  });
  const text = reportText([row, { ...row, task: "T-052", rounds: 1, extraUsd: 0, repeated: [], unchecked: 0, escalations: 0, costUsd: 1.5 }]);
  assert.match(text, /2 run\(s\), \$4\.00 in all, \$1\.00 \(25%\) after round 1\./);
  assert.match(text, /Worth a look:\n  T-051 \([^)]+\): sent more than once: Add postcss to package\.json, 2 finding\(s\) the verifier couldn't check, 1 escalation\(s\)$/);
  assert.doesNotMatch(text, /T-052 \(/, "a clean run isn't listed");
});
