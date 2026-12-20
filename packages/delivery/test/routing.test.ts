/**
 * Conditional edges are plain functions of state — test the policy directly.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockJudge, MockModelClient, type FlowDeps, type ProjectConfig } from "@flows/core";
import { END } from "@langchain/langgraph";
import { afterChecks, afterEscalate, afterImplement, afterMerge, afterPlanGate, afterReview, afterRisk, decisionNote, pickComments, similarTitle } from "../src/nodes";
import type { DeliveryState } from "../src/state";

const deps = {
  config: { delivery: { maxAttempts: 3, autoApproveRisk: "low", checks: [], maxCostUsd: 5, retryAttempts: 1 } } as unknown as ProjectConfig,
  model: new MockModelClient(),
  judge: new MockJudge(),
  offline: true,
  backends: [],
} satisfies FlowDeps;

const s = (over: Partial<DeliveryState>): DeliveryState =>
  ({ attempts: 1, fixNotes: [], log: [], budgetFrom: 0, plan: { summary: "", steps: [], risk: "low" }, ...over }) as DeliveryState;

test("low-risk plans skip the human gate; others don't", () => {
  assert.equal(afterRisk(deps)(s({})), "implement");
  assert.equal(afterRisk(deps)(s({ plan: { summary: "", steps: [], risk: "medium" } })), "approvePlan");
});

test("a criterion that needs a command the agent can't run opens the plan gate, whatever the risk", () => {
  const plan = { summary: "", steps: [], risk: "low" as const, toolGaps: ["Recorded fixtures: needs git"] };
  assert.equal(afterRisk(deps)(s({ plan })), "approvePlan");
  assert.equal(afterRisk(deps)(s({ plan: { ...plan, toolGaps: [] } })), "implement");
});

test("a fix after a blocked round goes to you, since the next round would hit the same denied command", () => {
  const blocked = { items: ["Record the fixtures — git was denied"], denied: ["git --version"] };
  const fix = { verdict: "fix" as const, reason: "", findings: [], report: "" };
  assert.equal(afterReview(deps)(s({ review: fix, blocked })), "escalate");
  assert.equal(afterReview(deps)(s({ review: fix, blocked: { items: [], denied: ["git --version"] } })), "implement", "denials alone don't stop the run");
  assert.equal(afterReview(deps)(s({ review: { ...fix, verdict: "pass" }, blocked })), "explainWork", "a pass still goes on; the gates list what was blocked");
});

test("a path that doesn't fit the repo opens the plan gate, whatever the risk", () => {
  const plan = { summary: "", steps: [], risk: "low" as const, pathGaps: ["`test/x.test.ts` doesn't exist"] };
  assert.equal(afterRisk(deps)(s({ plan })), "approvePlan");
});

// The titles T-032's review and agent used in rounds 1 to 3.
const T032 = [
  "Extend the offline integration test the criterion names, or get ADR-0021 accepted first",
  "Extend test/integration/offline.integration.test.ts with the Inter font check, or get ADR-0021 accepted first",
  "Extend test/integration/offline.integration.test.ts with the Inter check, or get ADR-0021 accepted and the criterion reworded",
];

test("a reworded finding title still matches; a different finding doesn't", () => {
  assert.ok(similarTitle(T032[0]!, T032[1]!));
  assert.ok(similarTitle(T032[1]!, T032[2]!));
  assert.ok(!similarTitle(T032[2]!, "Flag remote <link> hrefs written as JSX expressions in .tsx files"));
});

test("a blocking finding the agent already declined goes to you, not back to the agent", () => {
  const finding = (title: string, judgedSeverity = "major") => ({ title, judgedSeverity, reviewer: "spec" }) as any;
  const declined = { round: 2, reviewer: "spec", severity: "major" as const, title: T032[1]!, rationale: "", status: "declined" as const, note: "needs a person" };
  const fix = (title: string, sev?: string) => ({ verdict: "fix" as const, reason: "", findings: [finding(title, sev)], report: "" });
  assert.equal(afterReview(deps)(s({ review: fix(T032[2]!), ledger: [declined] })), "escalate");
  assert.equal(afterReview(deps)(s({ review: fix("Flag remote <link> hrefs"), ledger: [declined] })), "implement", "a new finding still goes to the agent");
  assert.equal(afterReview(deps)(s({ review: fix(T032[2]!), ledger: [{ ...declined, status: "sent" }] })), "implement", "sent once isn't declined");
  assert.equal(afterReview(deps)(s({ review: fix(T032[2]!, "minor"), ledger: [declined] })), "implement", "only blocking findings count");
});

test("a fix after a round that changed nothing goes to you", () => {
  const fix = { verdict: "fix" as const, reason: "", findings: [], report: "" };
  assert.equal(afterReview(deps)(s({ review: { ...fix, unchanged: true } })), "escalate");
  assert.equal(afterReview(deps)(s({ review: fix })), "implement");
});

test("the agent's spend counts toward the cost limit", () => {
  const failed = { passed: false, output: "x", results: [] };
  const log = [{ node: "delivery.implement", at: "", costUsd: 5.5 }];
  assert.equal(afterChecks(deps)(s({ checks: failed, attempts: 1, log })), "escalate");
  assert.equal(afterChecks(deps)(s({ checks: failed, attempts: 1, log, budgetFrom: 5.5 })), "implement", "a retry starts the count again");
});

test("an empty diff skips checks and review and goes to you", () => {
  const online = { ...deps, offline: false };
  assert.equal(afterImplement(online)(s({ diff: "" })), "escalate");
  assert.equal(afterImplement(online)(s({ diff: "diff --git a/x b/x" })), "runChecks");
  assert.equal(afterImplement(deps)(s({ diff: "" })), "runChecks", "offline runs replay a diff file");
});

test("failing checks loop until the stop rule, then escalate", () => {
  const failed = { passed: false, output: "x", results: [] };
  assert.equal(afterChecks(deps)(s({ checks: failed, attempts: 2 })), "implement");
  assert.equal(afterChecks(deps)(s({ checks: failed, attempts: 3 })), "escalate");
});

test("review verdicts route to the walkthrough, another attempt, or you", () => {
  const r = (verdict: "pass" | "fix" | "escalate") => ({ verdict, reason: "", findings: [], report: "" });
  assert.equal(afterReview(deps)(s({ review: r("pass") })), "explainWork");
  assert.equal(afterReview(deps)(s({ review: r("fix"), attempts: 1 })), "implement");
  assert.equal(afterReview(deps)(s({ review: r("fix"), attempts: 3 })), "escalate");
  assert.equal(afterReview(deps)(s({ review: r("escalate") })), "escalate");
});

test("escalation: abort ends, retry goes back to the agent, accept goes to the walkthrough", () => {
  assert.equal(afterEscalate(s({ outcome: "escalated" })), END);
  assert.equal(afterEscalate(s({ escalation: "retry", attempts: 2 })), "implement");
  assert.equal(afterEscalate(s({ escalation: "accept", attempts: 3 })), "explainWork");
});

test("escalation follows your choice, not the attempt count", () => {
  // A review escalate verdict or the cost limit opens the gate with attempts left.
  assert.equal(afterEscalate(s({ escalation: "accept", attempts: 1 })), "explainWork");
  // retryAttempts: 0 leaves attempts at the limit after a retry.
  assert.equal(afterEscalate(s({ escalation: "retry", attempts: 3 })), "implement");
});

test("spend over the cost limit stops the loop, counting from the last retry", () => {
  const spent = (usd: number) => [{ node: "review.correctness", at: "", costUsd: usd }];
  const r = { verdict: "fix" as const, reason: "", findings: [], report: "" };
  assert.equal(afterReview(deps)(s({ review: r, log: spent(5.2) })), "escalate");
  assert.equal(afterReview(deps)(s({ review: r, log: spent(5.2), budgetFrom: 4 })), "implement");
});

test("the cost limit can depend on the plan's risk", () => {
  const spent = [{ node: "delivery.implement", at: "", costUsd: 12 }];
  const r = { verdict: "fix" as const, reason: "", findings: [], report: "" };
  const byRisk = { ...deps, config: { ...deps.config, delivery: { ...deps.config.delivery, maxCostUsd: { low: 10, high: 25 } } } } as typeof deps;
  const plan = (risk: "low" | "medium" | "high") => ({ summary: "", steps: [], risk });
  assert.equal(afterReview(byRisk)(s({ review: r, log: spent, plan: plan("low") })), "escalate");
  assert.equal(afterReview(byRisk)(s({ review: r, log: spent, plan: plan("high") })), "implement");
  assert.equal(afterReview(byRisk)(s({ review: r, log: spent, plan: plan("medium") })), "implement", "a risk left out takes its default, $15");
  const off = { ...deps, config: { ...deps.config, delivery: { ...deps.config.delivery, maxCostUsd: 0 } } } as typeof deps;
  assert.equal(afterReview(off)(s({ review: r, log: spent })), "implement", "0 turns the limit off");
});

test("plan gate: revise writes a new plan, reject ends", () => {
  assert.equal(afterPlanGate(s({ planFeedback: "smaller steps" })), "makePlan");
  assert.equal(afterPlanGate(s({ outcome: "rejected" })), END);
  assert.equal(afterPlanGate(s({})), "implement");
});

test("merge gate: fix goes back to implement, merge and reject end", () => {
  assert.equal(afterMerge(s({})), "implement");
  assert.equal(afterMerge(s({ outcome: "merged" })), END);
  assert.equal(afterMerge(s({ mergeProblem: "main moved on and conflicts with flows/T-001 in b.txt" })), "approveMerge", "a merge that didn't land opens the gate again");
});

test("fix at the merge gate picks all comments, some by number, or your own text", () => {
  const comments = ["a", "b", "c"];
  assert.deepEqual(pickComments(comments, undefined), ["a", "b", "c"]);
  assert.deepEqual(pickComments(comments, "1, 3"), ["a", "c"]);
  assert.deepEqual(pickComments(comments, "2: also rename it"), ["b", "also rename it"]);
  assert.deepEqual(pickComments(comments, "rename the helper"), ["rename the helper"]);
});

test("the agent's prompt lists the project standards to read first", async () => {
  const { agentPrompt } = await import("../src/nodes");
  const withStandards = {
    ...deps,
    config: {
      ...deps.config,
      artifactsDir: "/nowhere",
      conventions: [],
      standards: [{ path: "docs/standards/modules.md", reviewers: ["architecture"] }],
    } as unknown as ProjectConfig,
  };
  const task = { id: "T-1", title: "Thing", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], risk: "low" as const };
  const prompt = agentPrompt(s({ task }), withStandards);
  assert.match(prompt, /Read these project standards before you start[\s\S]*- docs\/standards\/modules\.md/);
  assert.match(prompt, /AUDIENCE: A developer/);
  assert.match(prompt, /reread every comment and doc comment you added or changed, and check each claim in it against the code/, "every round, so a comment-only fix round checks its new wording too");
  assert.match(agentPrompt(s({ task, fixNotes: ["[docs: minor] Correct the comment"] }), withStandards), /reread every comment and doc comment you added or changed/);
  for (const p of [prompt, agentPrompt(s({ task, fixNotes: ["[major] X"] }), withStandards)]) {
    assert.match(p, /HARDWARE SAFETY[\s\S]*Never load or stress the machine[\s\S]*by emulating it/, "first round and fix rounds alike");
  }
});

test("the agent may decline a note, and the declines match the ledger by title", async () => {
  const { parseDeclines, openItems } = await import("../src/nodes");
  const ledger = [
    { round: 3, reviewer: "correctness", severity: "major" as const, title: "Move the shared database client under src/lib", rationale: "", status: "sent" as const },
  ];
  const text = "Fixed the rest.\n\nDeclined: [major] Move the shared database client under src/lib — ADR-0007 puts it in src/db/client.ts\n";
  const declined = parseDeclines(text, ledger, 4);
  assert.equal(declined.length, 1);
  assert.equal(declined[0]!.reviewer, "correctness");
  assert.equal(declined[0]!.status, "declined");
  assert.equal(declined[0]!.round, 4);
  assert.match(declined[0]!.note!, /ADR-0007/);
  assert.deepEqual(parseDeclines("All fixed.", ledger, 4), []);
  assert.deepEqual(openItems([...ledger, ...declined]), [
    "round 4, declined by the agent: Move the shared database client under src/lib (ADR-0007 puts it in src/db/client.ts)",
  ]);
  assert.deepEqual(openItems(ledger), [], "a sent finding isn't open");
});

test("a follow-up round tells the agent how to decline a note", async () => {
  const { agentPrompt } = await import("../src/nodes");
  const cfg = { ...deps, config: { ...deps.config, artifactsDir: "/nowhere", conventions: [], standards: [] } as unknown as ProjectConfig };
  const task = { id: "T-1", title: "Thing", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], risk: "low" as const };
  assert.match(agentPrompt(s({ task, fixNotes: ["[major] X"] }), cfg), /JSON code block that answers every note[\s\S]*"status": "fixed\|declined\|already-done\|blocked"/);
  assert.match(agentPrompt(s({ task, fixNotes: ["[major] X"] }), cfg), /something the code already has, change nothing for it/);
  assert.match(agentPrompt(s({ task, fixNotes: ["[major] X"] }), cfg), /reject or treat differently more input than before, the same table also shows that ordinary input still works/);
  assert.doesNotMatch(agentPrompt(s({ task }), cfg), /answers every note/);
  assert.match(agentPrompt(s({ task, fixNotes: ["[major] X"] }), cfg), /pick the smallest one that solves the problem/);
  assert.match(agentPrompt(s({ task }), cfg), /What you can run[\s\S]*Blocked: <note title or criterion>/, "every round, not only fix rounds");
  assert.match(agentPrompt(s({ task }), cfg), /Run one command per call/);
  assert.match(agentPrompt(s({ task }), cfg), /Before you finish, check your own work[\s\S]*each error path/);
});

test("a finding note carries the verifier's fix when the reviewer's own would break a rule", async () => {
  const { findingNote } = await import("../src/nodes");
  const base = { reviewer: "correctness", title: "Move SQL out of the route", file: "src/a.ts", line: 3, severity: "major" as const, rationale: "The route runs SQL. It owns a pool.", judgedSeverity: "major" as const, confidence: 1, kept: true };
  assert.equal(findingNote(base), "[correctness: major] Move SQL out of the route (src/a.ts:3): The route runs SQL.");
  const fixed = { ...base, verification: { verdict: "valid" as const, evidence: "line 3", fix: "Put the query in src/db/repository.ts.", checked: true } };
  assert.equal(findingNote(fixed), "[correctness: major] Move SQL out of the route (src/a.ts:3): The route runs SQL. Fix: Put the query in src/db/repository.ts.");
});

test("a finding note carries the whole suggestion, and marks a finding beyond the task", async () => {
  const { findingNote } = await import("../src/nodes");
  const base = { reviewer: "correctness", title: "Stop bind-mount loops", file: "src/w.ts", severity: "major" as const, rationale: "It recurses.", judgedSeverity: "minor" as const, confidence: 1, kept: true };
  const suggested = { ...base, suggestion: "Dedupe by dev:ino, or add a depth cap." };
  assert.equal(findingNote(suggested), "[correctness: minor] Stop bind-mount loops (src/w.ts): It recurses. Suggestion: Dedupe by dev:ino, or add a depth cap.");
  const beyond = { ...suggested, verification: { verdict: "valid" as const, evidence: "x", anchor: "none" as const, checked: true } };
  assert.match(findingNote(beyond), /^\[correctness: minor, beyond the task\] Stop bind-mount loops/);
});

test("the agent reports blocked work on Blocked lines, and denied commands come from Claude Code's result", async () => {
  const { parseBlocked, deniedCommands } = await import("../src/nodes/implement");
  const text = "Done mostly.\n\nBlocked: [major] Record the status fixtures — `git init` was denied, needed for scratch repos\nDeclined: X — y";
  assert.deepEqual(parseBlocked(text), [{ title: "Record the status fixtures", reason: "`git init` was denied, needed for scratch repos" }]);
  assert.deepEqual(parseBlocked("all done"), []);
  const result = JSON.stringify({ permission_denials: [{ tool_name: "Bash", tool_input: { command: "git --version\necho hi" } }, { tool_name: "Write", tool_input: { file_path: "/tmp/x" } }] });
  assert.deepEqual(deniedCommands(result), ["git --version", "/tmp/x"]);
  assert.deepEqual(deniedCommands("not json"), []);
});

test("the agent and the planner see the allowed commands, and a script runner when there is one", async () => {
  const { commandsBrief, scriptRunner, agentTools } = await import("../src/agents/claude-code");
  const tools = ["Read", "Edit", "Bash(pnpm test:*)", "Bash(pnpm exec:*)"];
  assert.equal(scriptRunner(tools), "pnpm exec");
  assert.equal(scriptRunner(["Bash(pnpm test:*)"]), undefined);
  assert.match(commandsBrief(tools), /Shell commands: `pnpm test:\*`, `pnpm exec:\*`/);
  assert.match(commandsBrief(tools), /`pnpm exec` can run a script file/);
  assert.match(commandsBrief(["Read"]), /Shell commands: none[\s\S]*No listed command can run a script file/);
  assert.deepEqual(agentTools({ checks: ["pnpm test"] }), ["Read", "Edit", "Write", "Glob", "Grep", "Bash(pnpm test:*)"], "a prefix, so the agent can run one test file");
  assert.deepEqual(agentTools({ checks: ["pnpm test"], agentTools: ["Read"] }), ["Read"]);
});

test("a gate note carries the open items it answers, so the agent knows what it decides", () => {
  const ledger = [
    { round: 2, reviewer: "correctness", severity: "major", title: "Skip build dirs only at the root", file: "scripts/x.mts", rationale: "Nested out/ is source.", status: "sent" },
    { round: 3, reviewer: "correctness", severity: "major", title: "Skip node_modules at any depth", file: "scripts/x.mts", rationale: "Nested deps get flagged.", status: "escalated", note: "conflicts with round 2" },
    { round: 3, reviewer: "tests", severity: "major", title: "Revisit include files", rationale: "Depth limit.", status: "sent" },
  ] as const;
  const note = decisionNote([...ledger], "skip those at any depth");
  assert.match(note.split("\n")[0]!, /^Your call.*"skip those at any depth"/);
  assert.match(note, /round 3, conflict: Skip node_modules at any depth \[scripts\/x\.mts\] \(conflicts with round 2\)\. Nested deps get flagged\./);
  assert.doesNotMatch(note, /Revisit include files|Skip build dirs only/, "items sent to the agent are not open");
  assert.equal(decisionNote([ledger[0], ledger[2]], "also rename it"), "also rename it", "nothing open: the note goes as is");
});

test("merge-gate fix wraps only your own text, not the picked comments", () => {
  const wrap = (t: string) => `<${t}>`;
  assert.deepEqual(pickComments(["a", "b"], "2: and c", wrap), ["b", "<and c>"]);
  assert.deepEqual(pickComments(["a", "b"], "just c", wrap), ["<just c>"]);
  assert.deepEqual(pickComments(["a", "b"], "1", wrap), ["a"]);
});

test("after-merge commands run in order, stop at the first failure and never undo the merge", async () => {
  const { runAfterMerge } = await import("../src/nodes/approve-merge");
  const ran: string[] = [];
  const fake = async (command: string) => {
    ran.push(command);
    return command === "pnpm run build" ? { code: 1, output: "building\nerror: stylex failed\n" } : { code: 0, output: "" };
  };
  assert.equal(await runAfterMerge([], "/repo", undefined, fake), undefined);
  assert.equal(await runAfterMerge(["pnpm install"], "/repo", undefined, fake), "after merge, ran pnpm install");
  ran.length = 0;
  const note = await runAfterMerge(["pnpm install", "pnpm run build", "echo never"], "/repo", undefined, fake);
  assert.deepEqual(ran, ["pnpm install", "pnpm run build"]);
  assert.equal(note, "after merge, pnpm run build failed (exit 1): error: stylex failed; run it in /repo");
});

test("a retry or fix raises the attempt limit and the count keeps going", async () => {
  const { attemptLimit, raisedLimit } = await import("../src/nodes/shared");
  const fixDeps = { ...deps, config: { ...deps.config, delivery: { ...deps.config.delivery, retryAttempts: 2 } } } as FlowDeps;
  const used = s({ attempts: 3 });
  assert.equal(attemptLimit(fixDeps, used), 3, "maxAttempts until a retry or fix");
  assert.equal(raisedLimit(fixDeps, used), 5);
  const after = s({ attempts: 4, attemptLimit: 5, review: { verdict: "fix", reason: "", findings: [], report: "" } });
  assert.equal(afterReview(fixDeps)(after), "implement", "attempt 4 of 5 leaves one more");
  assert.equal(afterReview(fixDeps)({ ...after, attempts: 5 }), "escalate");
  assert.equal(afterChecks(fixDeps)({ ...after, attempts: 5, checks: { passed: false, output: "", results: [] } }), "escalate");
});

test("the walkthrough is kept when nothing but comments changed since it was written", async () => {
  const { onlyCommentsSince } = await import("../src/nodes");
  const at = (tree: string) => ({ walkthrough: { path: "w.md", gist: "g", tree: "t1" }, workdir: "/w", tree });
  const file = (...lines: string[]) => `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
  assert.equal(onlyCommentsSince(at("t2"), () => file("-// old", "+// new")), true);
  assert.equal(onlyCommentsSince(at("t2"), () => file("-const a = 1;", "+const a = 2;")), false);
  assert.equal(onlyCommentsSince(at("t1"), () => ""), true, "nothing changed");
  assert.equal(onlyCommentsSince({ ...at("t2"), walkthrough: { path: "w.md", gist: "g" } }, () => ""), false, "an old walkthrough without a tree is written again");
  assert.equal(onlyCommentsSince(at("t2"), () => { throw new Error("gone"); }), false);
});

test("the agent re-runs every check after its last edit and tests the wiring", async () => {
  const { agentPrompt } = await import("../src/nodes");
  const cfg = { ...deps.config, standards: [], conventions: [], repoDir: "/r", artifactsDir: "/r", delivery: { ...deps.config.delivery, checks: ["pnpm test"] } };
  const task = { id: "T-1", title: "t", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], risk: "low" as const };
  const prompt = agentPrompt(s({ task }), { ...deps, config: cfg } as FlowDeps);
  assert.match(prompt, /Run every check again after your last edit, including the type checker/);
  assert.match(prompt, /Test the wiring too/);
  assert.match(prompt, /fails when any one term is dropped/);
});

test("the agent may decline a note whatever its label says, and it still matches the ledger", async () => {
  const { parseDeclines } = await import("../src/nodes");
  const ledger = [{ round: 2, reviewer: "docs", severity: "minor" as const, title: "Reword the cache comment", rationale: "", status: "sent" as const }];
  for (const label of ["[docs: minor]", "[docs: minor, beyond the task]", "[minor, beyond the task]", "[minor]"]) {
    const [d] = parseDeclines(`Declined: ${label} Reword the cache comment — it is accurate`, ledger, 3);
    assert.equal(d!.reviewer, "docs", label);
    assert.equal(d!.title, "Reword the cache comment", label);
  }
});

test("a merge marks its task done in the plan the repo carries", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { markDone, taskStatusFile } = await import("../src/nodes/approve-merge");
  const repo = mkdtempSync(join(tmpdir(), "status-"));
  const work = join(repo, "worktree");
  mkdirSync(join(work, "plan"), { recursive: true });
  writeFileSync(join(work, "plan", "tasks.yaml"), "tasks:\n  - id: T-001\n    title: One\n");
  const inRepo = taskStatusFile({ config: { repoDir: repo, artifactsDir: repo } } as any, work);
  assert.deepEqual(inRepo, { path: join(work, "plan", "tasks.yaml"), inRepo: true });
  assert.equal(markDone(inRepo.path, "T-001"), true);
  assert.match(readFileSync(inRepo.path, "utf8"), /  - id: T-001\n    status: done\n/);
  assert.equal(markDone(inRepo.path, "T-009"), false, "a task the plan doesn't list is left alone");
  assert.equal(taskStatusFile({ config: { repoDir: repo, artifactsDir: join(tmpdir(), "elsewhere") } } as any, work).inRepo, false);
  rmSync(repo, { recursive: true, force: true });
});

test("findings the agent declined, or the flow left for you, become journal follow-ups unless a later round raised them again", async () => {
  const { openDecisions } = await import("../src/nodes/shared");
  const base = { reviewer: "correctness", rationale: "" };
  const ledger = [
    { ...base, round: 2, severity: "minor" as const, title: "Worktree refs by index can resolve to a different worktree", file: "src/store.ts", status: "sent" as const },
    { ...base, round: 3, severity: "minor" as const, title: "Worktree refs by index can resolve to a different worktree", file: "src/store.ts", status: "declined" as const, note: "the criteria fix the IPC shape" },
    { ...base, round: 2, severity: "major" as const, title: "Cache the scan result", status: "declined" as const, note: "out of scope" },
    { ...base, round: 3, severity: "major" as const, title: "Cache the scan result between runs", status: "sent" as const },
    { ...base, round: 3, severity: "major" as const, title: "Sort order breaks R-22", status: "escalated" as const },
  ];
  assert.deepEqual(openDecisions(ledger), [
    "[declined: minor] Worktree refs by index can resolve to a different worktree (`src/store.ts`). Reason: the criteria fix the IPC shape",
    "[left for you: major] Sort order breaks R-22",
  ]);
});

test("the agent hears what its dependencies left open, and never cites task ids in code", async (t) => {
  const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { RUNS_ROOT } = await import("@flows/core");
  const { agentPrompt } = await import("../src/nodes");
  const project = `test-inherited-${process.pid}`;
  const dir = join(RUNS_ROOT, project);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "journal.md"),
    "# journal\n\n## T-1: Base (2026-12-01)\n\nGist.\n\nFollow-ups the review left open:\n\n- [declined: minor] Index refs go stale\n\n[Walkthrough](x)\n\n## T-2: Other (2026-12-01)\n\nGist.\n\nFollow-ups the review left open:\n\n- [docs: minor] Unrelated\n",
  );
  const cfg = { ...deps, config: { ...deps.config, project, artifactsDir: "/nowhere", conventions: [], standards: [] } as unknown as ProjectConfig };
  const task = { id: "T-3", title: "Thing", requirementIds: [], adrRefs: [], dependsOn: ["T-1"], acceptanceCriteria: ["works"], risk: "low" as const };
  const prompt = agentPrompt(s({ task }), cfg);
  assert.match(prompt, /tasks this one builds on left open[\s\S]*- T-1: \[declined: minor\] Index refs go stale/);
  assert.doesNotMatch(prompt, /Unrelated/);
  assert.match(prompt, /Don't cite plan task ids/);
  assert.match(prompt, /Files the flow's checks write[\s\S]*stay out of the change/);
  assert.doesNotMatch(agentPrompt(s({ task: { ...task, dependsOn: [] } }), cfg), /builds on left open/);
});

test("the agent's JSON answers become declines and blocks, and outrank its Declined: lines", async () => {
  // From T-051 in repo-dashboard: "no change was needed" in prose was never read as a decline.
  const { parseNoteAnswers, answeredDeclines } = await import("../src/nodes/implement");
  const reply = [
    "I fixed the regex. postcss was already listed.",
    "```json",
    '{"notes": [',
    '  {"title": "Add postcss to devDependencies in package.json", "status": "already-done", "evidence": "package.json:44"},',
    '  {"title": "Report `<img` in icon strings", "status": "fixed", "evidence": "scripts/check.mts:104"},',
    '  {"title": "Record the fixtures", "status": "blocked", "evidence": "git was denied"},',
    '  {"title": "", "status": "declined"}, {"title": "Odd", "status": "maybe"}',
    "]}",
    "```",
  ].join("\n");
  const answers = parseNoteAnswers(reply);
  assert.deepEqual(answers.map((a) => [a.title, a.status]), [
    ["Add postcss to devDependencies in package.json", "already-done"],
    ["Report <img in icon strings", "fixed"],
    ["Record the fixtures", "blocked"],
  ]);
  const ledger = [{ round: 2, reviewer: "spec", severity: "major" as const, title: "Add postcss to devDependencies in package.json", rationale: "", status: "sent" as const }];
  const declined = answeredDeclines(answers, ledger, 3);
  assert.equal(declined.length, 1);
  assert.equal(declined[0]!.status, "declined");
  assert.equal(declined[0]!.reviewer, "spec", "matched to the note it answers");
  assert.equal(declined[0]!.note, "already done: package.json:44");
  assert.deepEqual(parseNoteAnswers("no block here"), []);
});

test("a finding that comes back with nothing it rests on changed stops the loop, whatever the agent wrote", async () => {
  // From T-051 in repo-dashboard: "add postcss to package.json" came back three times.
  const { recurringFindings, touchedFiles } = await import("../src/nodes/shared");
  const f = (title: string, file: string, judgedSeverity = "major") => ({ title, file, judgedSeverity, reviewer: "spec" }) as any;
  const sent = (round: number, title: string, file: string) => ({ round, reviewer: "spec", severity: "major" as const, title, file, rationale: "", status: "sent" as const });
  const pkg = "Add postcss to devDependencies in package.json";
  const ledger = [sent(1, pkg, "scripts/check.mts"), sent(2, pkg, "scripts/check.mts")];
  const delta = "diff --git a/test/check.test.ts b/test/check.test.ts\n--- a/test/check.test.ts\n+++ b/test/check.test.ts\n";
  assert.deepEqual(touchedFiles(delta), ["test/check.test.ts"]);

  assert.match(recurringFindings([f(pkg, "scripts/check.mts")], ledger.slice(0, 1), 2, touchedFiles(delta))[0]!, /round 1 sent it, and scripts\/check\.mts hasn't changed since/);
  assert.deepEqual(recurringFindings([f(pkg, "scripts/check.mts")], ledger.slice(0, 1), 2, ["scripts/check.mts"]), [], "the agent changed the cited file, so the finding may be new");
  assert.match(recurringFindings([f(pkg, "test/check.test.ts")], ledger, 3, ["test/check.test.ts"])[0]!, /sent in rounds 1 and 2/, "two rounds in a row, even when a file changed");
  assert.deepEqual(recurringFindings([f(pkg, "scripts/check.mts", "minor")], ledger.slice(0, 1), 2, []), [], "a minor finding never blocks");
  assert.deepEqual(recurringFindings([f("Something new", "scripts/check.mts")], ledger, 3, []), []);

  const review = { verdict: "fix" as const, reason: "", findings: [], report: "", recurring: ["x"] };
  assert.equal(afterReview(deps)(s({ attempts: 2, review })), "escalate");
});

test("notes from approving the plan reach every round as instructions, not as a follow-up round's notes", async () => {
  const { agentPrompt } = await import("../src/nodes");
  const cfg = { ...deps, config: { ...deps.config, artifactsDir: "/nowhere", conventions: [], standards: [] } as unknown as ProjectConfig };
  const task = { id: "T-1", title: "Thing", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: ["works"], risk: "low" as const };
  const first = agentPrompt(s({ task, planNotes: "Use the existing store." }), cfg);
  assert.match(first, /approved the plan with these notes\. Follow them:\nUse the existing store\./);
  assert.doesNotMatch(first, /This is a follow-up round/);
  assert.match(agentPrompt(s({ task, planNotes: "Use the existing store.", fixNotes: ["[major] X"] }), cfg), /Follow them:\nUse the existing store\.[\s\S]*This is a follow-up round/);
});

test("failing checks go to you when the agent was blocked or declined the failure", async () => {
  // repo-dashboard T-112: round 1 ended "Blocked: … Someone needs to decide which
  // task owns that wiring", and rounds 2 and 3 declined the same e2e failure.
  const failed = { passed: false, output: "x", results: [] };
  const blocked = { items: ["pnpm run test:e2e failed — the renderer never receives plugin data"], denied: [] };
  assert.equal(afterChecks(deps)(s({ checks: failed, attempts: 1, blocked })), "escalate");
  assert.equal(afterChecks(deps)(s({ checks: { ...failed, passed: true }, blocked })), "runReview", "passing checks still go to review");

  const { checkDeclines } = await import("../src/nodes/implement");
  const answers = [
    { title: "pnpm run test:e2e failed", status: "declined" as const, evidence: "nothing feeds the store" },
    { title: "Add a test", status: "declined" as const, evidence: "out of scope" },
  ];
  assert.deepEqual(checkDeclines(answers, failed), [{ title: "pnpm run test:e2e failed", reason: "declined: nothing feeds the store" }]);
  assert.deepEqual(checkDeclines(answers, { ...failed, passed: true }), [], "only while the checks that sent the round failed");
});

test("a round the usage limit stopped goes to you and the limit message is read", async () => {
  // repo-dashboard T-097, T-098 and T-109 each lost an attempt to the limit.
  const { usageLimit } = await import("../src/nodes/implement");
  assert.equal(usageLimit("You've hit your 5-hour limit · resets 7pm (America/Halifax)"), "You've hit your 5-hour limit · resets 7pm (America/Halifax)");
  assert.equal(usageLimit("I fixed the rate limit check in src/limit.ts."), undefined);
  assert.equal(usageLimit(`${"Long reply. ".repeat(50)}\nThe test covers the usage limit banner.`), undefined, "a long reply that mentions a limit is work, not the limit");
  assert.equal(afterImplement(deps)(s({ limited: "You've hit your 5-hour limit", diff: "diff --git a/x b/x" })), "escalate");
});

test("a fix after a merge that didn't land sends only the merge unless you pick comments", async () => {
  // repo-dashboard T-101: the merge fix took its five minor comments along.
  const { fixComments } = await import("../src/nodes/approve-merge");
  const comments = ["a", "b", "c"];
  assert.deepEqual(fixComments(comments, undefined, true), []);
  assert.deepEqual(fixComments(comments, "2", true), ["b"]);
  assert.deepEqual(fixComments(comments, undefined, false), ["a", "b", "c"], "a fix for comments still sends them all");
});

test("a shadow delivery ends at the merge gate without a gate, a merge or a walkthrough", async () => {
  const { approveMerge, explainWork } = await import("../src/nodes");
  const shadow = s({ shadow: true, task: { id: "T-1--ste", title: "t", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: [], risk: "low" } });
  // A gate outside a running graph throws, so reaching one fails the test.
  const merged = await approveMerge(deps)(shadow);
  assert.equal(merged.outcome, "shadow");
  assert.equal(afterMerge({ ...shadow, ...merged } as DeliveryState), END);
  const explained = await explainWork(deps)(shadow);
  assert.equal(explained.walkthrough, undefined);
  assert.match(explained.log![0]!.note!, /shadow delivery/);
});

test("passing checks go to you, not to review, when the agent declined every blocking note the last review sent", async () => {
  const { declinedAllBlocking } = await import("../src/nodes/shared");
  const major = { reviewer: "spec", title: "Reference the v0 settings field definition", severity: "major", judgedSeverity: "major", rationale: "", confidence: 1, kept: true } as any;
  const minor = { ...major, title: "Give openDecisions its own heading", severity: "minor", judgedSeverity: "minor" };
  const implemented = [{ node: "delivery.implement", at: "" }, { node: "delivery.implement", at: "" }];
  const declined = (title: string, round = 2) => ({ round, reviewer: "spec", severity: "major" as const, title, rationale: "", status: "declined" as const, note: "kept the copy" });
  const base = { checks: { passed: true, output: "", results: [] }, log: implemented, review: { verdict: "fix" as const, reason: "", report: "", findings: [major, minor] } };
  const stuck = s({ ...base, ledger: [declined(major.title)] });
  assert.equal(declinedAllBlocking(stuck), true);
  assert.equal(afterChecks(deps)(stuck), "escalate");
  // Declined in an earlier round only, or not declined: the review runs.
  assert.equal(afterChecks(deps)(s({ ...base, ledger: [declined(major.title, 1)] })), "runReview");
  assert.equal(afterChecks(deps)(s({ ...base, ledger: [] })), "runReview");
  // No blocking note: nothing to decline.
  assert.equal(afterChecks(deps)(s({ ...base, review: { ...base.review, findings: [minor] }, ledger: [declined(minor.title)] })), "runReview");
});
