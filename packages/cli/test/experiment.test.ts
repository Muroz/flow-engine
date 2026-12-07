import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Annotation, END, interrupt, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import type { GateDecision, LogEntry, PriorFinding } from "@flows/core";
import { drive } from "../src/drive";
import {
  diffStats,
  fidelityProblems,
  measure,
  parseJudge,
  sampled,
  shadowAnswer,
  summarizeExperiments,
  workTime,
  type ExperimentMetrics,
} from "../src/experiment";

const gate = (name: string, options: string[]) => ({ gate: name, title: "", summary: "", options });

test("a shadow delivery approves the plan, goes on unshaped and ends at an escalation", () => {
  assert.equal(shadowAnswer(gate("approve-plan", ["approve", "revise", "reject"])).decision, "approve");
  assert.equal(shadowAnswer(gate("clarify-task", ["answered", "proceed anyway", "reject"])).decision, "proceed anyway");
  assert.equal(shadowAnswer(gate("escalate", ["abort", "retry", "accept"])).decision, "abort");
});

test("sampling picks the same tasks every time, and 0 and 1 mean none and all", () => {
  const ids = Array.from({ length: 200 }, (_, i) => `T-${i}`);
  const half = ids.filter((id) => sampled(id, 0.5));
  assert.deepEqual(ids.filter((id) => sampled(id, 0.5)), half);
  assert.ok(half.length > 60 && half.length < 140, `about half picked, got ${half.length}`);
  assert.ok(ids.every((id) => sampled(id, 1)));
  assert.ok(!ids.some((id) => sampled(id, 0)));
});

const task = {
  title: "Tag details with the scan id",
  description: "Adds `scanId` to `repoDetails` (R-119).",
  acceptanceCriteria: ["`ScanEvent` has a `scanId`. Verified by: `pnpm run typecheck`.", "Stale results are dropped (ADR-0053 clause 9)."],
  outOfScope: ["No cache."],
};

test("a faithful rewrite keeps every code term, id and line count", () => {
  const rewrite = {
    ...task,
    acceptanceCriteria: ["The `ScanEvent` type shall have a `scanId`. Verified by: `pnpm run typecheck`.", "If a result is stale, the store shall drop it (ADR-0053 clause 9)."],
    outOfScope: ["The task shall not add a cache."],
  };
  assert.deepEqual(fidelityProblems(task, rewrite), []);
});

test("a rewrite that drops a criterion or a code term isn't faithful", () => {
  const problems = fidelityProblems(task, { ...task, description: "Adds a scan id.", acceptanceCriteria: [task.acceptanceCriteria[0]!] });
  assert.ok(problems.includes("2 criteria became 1"));
  assert.ok(problems.includes("`repoDetails` is missing"));
  assert.ok(problems.includes("`R-119` is missing"));
  assert.ok(problems.includes("`ADR-0053` is missing"));
});

test("the quality judge's reply is clamped to 1 to 5 and totalled; a reply without scores is no run", () => {
  const run = parseJudge(JSON.stringify({ criteria: [{ met: "yes" }, { met: "maybe" }], scores: { correctness: 9, tests: 0, simplicity: 3, scope: 4.4 }, problems: ["x"] }));
  assert.deepEqual(run?.scores, { correctness: 5, tests: 1, simplicity: 3, scope: 4, conventions: 1 });
  assert.equal(run?.total, 14);
  assert.deepEqual(run?.criteria.map((c) => c.met), ["yes", "no"]);
  assert.equal(parseJudge("not json"), undefined);
});

test("diff stats count files and changed lines, not headers", () => {
  const diff = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@", "-old", "+new", "+more", "diff --git a/y b/y", "--- a/y", "+++ b/y", "+y"].join("\n");
  assert.deepEqual(diffStats(diff), { files: 2, added: 3, removed: 1 });
});

const log = (node: string, costUsd = 0, extra: Partial<LogEntry> = {}): LogEntry => ({ node, at: "2026-12-06T00:00:00Z", costUsd, ...extra });
const finding = (round: number, severity: PriorFinding["severity"], title: string): PriorFinding => ({ round, reviewer: "spec", severity, title, rationale: "", status: "sent" });

test("measure counts loops, cost after round 1, findings and check time from a shadow delivery", () => {
  const dir = mkdtempSync(join(tmpdir(), "exp-"));
  writeFileSync(join(dir, "agent-1.json"), JSON.stringify({ duration_ms: 90_000 }));
  writeFileSync(join(dir, "agent-2.json"), JSON.stringify({ duration_ms: 30_000 }));
  writeFileSync(join(dir, "usage.jsonl"), [{ tag: "review.spec", ms: 4000 }, { tag: "experiment.quality", ms: 9000 }].map((l) => JSON.stringify(l)).join("\n"));
  const state = {
    outcome: "shadow" as const,
    task: { id: "T-1--ste" } as any,
    diff: "diff --git a/x b/x\n+a\n",
    checks: { passed: true, output: "", results: [] },
    ledger: [finding(1, "major", "A"), finding(1, "minor", "B"), finding(2, "major", "A")],
    log: [
      log("delivery.plan", 0.1),
      log("delivery.implement", 2),
      log("delivery.runChecks", 0, { details: ["✓ pnpm test (40.0s)", "✓ pnpm lint (5.5s, after a rerun)"] }),
      log("review.spec", 0.5),
      log("delivery.implement", 1),
      log("review.spec", 0.4),
    ],
  };
  const judge = [parseJudge(JSON.stringify({ criteria: [{ met: "yes" }], scores: { correctness: 4, tests: 4, simplicity: 4, scope: 4, conventions: 4 } }))!, parseJudge(JSON.stringify({ criteria: [{ met: "partial" }], scores: { correctness: 5, tests: 5, simplicity: 4, scope: 4, conventions: 4 } }))!];
  const m = measure({ task: "T-1", style: "ste", live: false, runId: "experiments/T-1/ste", dir, state, wallSeconds: 300, judge, overheadUsd: 0.2, criteriaTotal: 1 });
  assert.equal(m.outcome, "passed");
  assert.deepEqual(m.loops, { rounds: 2, fixRounds: 1, escalations: 0, repeatedFindings: 1 });
  assert.equal(m.cost.totalUsd, 4);
  assert.equal(m.cost.afterRound1Usd, 1.4);
  assert.deepEqual(m.time, { wallSeconds: 300, agentSeconds: 120, modelSeconds: 4, checkSeconds: 45.5 });
  assert.deepEqual(m.quality.findings, { blocker: 0, major: 2, minor: 1, nit: 0 });
  assert.equal(m.quality.firstRoundBlocking, 1);
  assert.equal(m.quality.score, 21);
  assert.equal(m.quality.spread, 2);
  assert.equal(m.results.criteriaMet, 0.5);
  assert.equal(m.results.criteriaPartial, 0.5);
});

test("a delivery the usage limit stopped is invalid, not a loss for its style", () => {
  const m = measure({ task: "T-1", style: "ears", live: false, runId: "r", dir: "/nonexistent", state: { outcome: "escalated", log: [log("delivery.implement", 0, { note: "round 1: usage limit (resets 7pm)" })] }, judge: [], overheadUsd: 0, criteriaTotal: 1 });
  assert.equal(m.outcome, "invalid");
});

test("work time leaves out the experiment's own model calls", () => {
  const dir = mkdtempSync(join(tmpdir(), "exp-"));
  writeFileSync(join(dir, "usage.jsonl"), `${JSON.stringify({ tag: "experiment.restyle", ms: 5000 })}\n${JSON.stringify({ tag: "delivery.plan", ms: 2000 })}\n`);
  assert.equal(workTime(dir, []).modelSeconds, 2);
});

function metric(task: string, style: string, over: { passed?: boolean; rounds?: number; cost?: number; quality?: number; spread?: number; live?: boolean; outcome?: ExperimentMetrics["outcome"] } = {}): ExperimentMetrics {
  const passed = over.passed ?? true;
  return {
    task,
    style,
    live: over.live ?? false,
    runId: `${task}/${style}`,
    at: "",
    outcome: over.outcome ?? (passed ? "passed" : "escalated"),
    loops: { rounds: over.rounds ?? 2, fixRounds: (over.rounds ?? 2) - 1, escalations: passed ? 0 : 1, repeatedFindings: 0 },
    cost: { totalUsd: over.cost ?? 5, afterRound1Usd: 1, stages: { shape: 0, plan: 0, agent: 0, reviewers: 0, verifier: 0, walkthrough: 0, other: 0 } },
    time: { wallSeconds: 600, agentSeconds: 0, modelSeconds: 0, checkSeconds: 0 },
    results: { passed, criteriaTotal: 4, criteriaMet: 4, criteriaPartial: 0 },
    quality: { score: over.quality ?? 20, spread: over.spread ?? 1, runs: [{} as any, {} as any], findings: { blocker: 0, major: 1, minor: 1, nit: 0 }, firstRoundBlocking: 1, openMinors: 0, diff: { files: 1, added: 1, removed: 0 } },
    overheadUsd: 0,
  };
}

test("the comparison uses only tasks every style finished, task by task against the task as written", () => {
  const all = [
    metric("T-1", "current", { rounds: 3, cost: 8, quality: 18 }),
    metric("T-1", "ste", { rounds: 2, cost: 5, quality: 21 }),
    metric("T-2", "current", { rounds: 2, cost: 5, quality: 20 }),
    metric("T-2", "ste", { rounds: 2, cost: 5.1, quality: 20.5 }),
    // T-3 has no ste result yet, and T-4's ste rewrite was skipped: neither counts.
    metric("T-3", "current"),
    metric("T-4", "current"),
    { ...metric("T-4", "ste"), outcome: "skipped" as const, reason: "the rewrite changed what the task asks" },
  ];
  const s = summarizeExperiments(all, ["current", "ste"], 30);
  assert.deepEqual(s.complete, ["T-1", "T-2"]);
  const by = (m: string) => s.paired.find((p) => p.style === "ste" && p.measure === m)!;
  assert.deepEqual([by("rounds").better, by("rounds").same, by("rounds").worse], [1, 1, 0]);
  // A $0.10 gap is within the $0.25 that counts as the same.
  assert.deepEqual([by("cost").better, by("cost").same], [1, 1]);
  // The judge's spread is 1, so T-2's half point is the same and T-1's three points are better.
  assert.deepEqual([by("quality").better, by("quality").same], [1, 1]);
  assert.equal(s.judgeNoise, 1);
  assert.deepEqual(s.skipped, [{ task: "T-4", style: "ste", reason: "the rewrite changed what the task asks" }]);
  assert.equal(s.leader, undefined);
});

test("a leader is named only once enough tasks are in, and the live run against its shadow measures chance", () => {
  const all = [
    metric("T-1", "current", { passed: false, quality: 15 }),
    metric("T-1", "ste", { quality: 22 }),
    metric("T-1", "live", { live: true, rounds: 3, cost: 7 }),
    metric("T-2", "current", { quality: 19 }),
    metric("T-2", "ste", { quality: 22 }),
  ];
  const s = summarizeExperiments(all, ["current", "ste"], 2);
  assert.equal(s.leader?.style, "ste");
  assert.deepEqual(s.runNoise, { tasks: 1, rounds: 1, costUsd: 2, quality: 5 });
  assert.equal(summarizeExperiments(all, ["current", "ste"], 3).leader, undefined);
});

test("drive answers every gate with a scripted answer when one is given", async () => {
  const S = Annotation.Root({ picked: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }) });
  const ask = (name: string) => () => ({ picked: [(interrupt({ gate: name, title: name, summary: "", options: ["first", "second"] }) as GateDecision).decision] });
  const graph = new StateGraph(S).addNode("one", ask("one")).addNode("two", ask("two")).addEdge(START, "one").addEdge("one", "two").addEdge("two", END).compile({ checkpointer: new MemorySaver() });
  const result = await drive<{ picked: string[] }>(graph, {}, "t1", { yes: false, answer: (r) => ({ decision: r.gate === "one" ? "second" : "first" }), print: () => {} });
  assert.equal(result.status, "done");
  assert.deepEqual(result.status === "done" && result.values.picked, ["second", "first"]);
});

test("a quality judge that throws leaves the delivery measured without a score", async () => {
  const { judgeQuality } = await import("../src/experiment");
  const deps = { model: { complete: async () => { throw new Error("You've hit your 5-hour limit"); } }, config: { models: { default: "m" } } } as any;
  const t = { id: "T-1", title: "t", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["a"], risk: "low" } as any;
  assert.deepEqual(await judgeQuality(deps, t, "diff --git a/x b/x\n+a\n", 2), { runs: [], costUsd: 0 });
});

test("a shadow delivery whose task was reshaped is invalid, since it didn't deliver the style's text", () => {
  const state = { outcome: "escalated" as const, log: [log("delivery.applyShape"), log("delivery.implement", 1)] };
  const m = measure({ task: "T-140", style: "gwt", live: false, runId: "r", dir: "/nonexistent", state, judge: [], overheadUsd: 0, criteriaTotal: 1 });
  assert.equal(m.outcome, "invalid");
  assert.match(m.reason!, /reshaped/);
  // The live delivery may be shaped: that's the task as you ran it.
  assert.equal(measure({ task: "T-140", style: "live", live: true, runId: "r", dir: "/nonexistent", state: { ...state, outcome: "merged" as const }, judge: [], overheadUsd: 0, criteriaTotal: 1 }).outcome, "passed");
});
