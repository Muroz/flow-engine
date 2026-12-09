import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunEvent } from "@flows/cli/src/events";
import { jobEvents, outcomeOf, toDecision, toProtocol, type JobRecord } from "../src/jobs";

const merge = { gate: "approve-merge", title: "Merge T-1?", summary: "2 rounds", options: ["merge", "fix", "reject", "back", "pause"] };

test("a gate becomes a decision: its name is the id, discarding choices need confirming, terminal-only choices drop out", () => {
  assert.deepEqual(toDecision(merge, "T-1"), {
    type: "decision",
    id: "approve-merge",
    title: "Merge T-1?",
    summary: "2 rounds",
    options: [
      { id: "merge", label: "Merge" },
      { id: "fix", label: "Fix" },
      { id: "reject", label: "Reject" },
    ],
    discards: ["reject"],
    jobName: "T-1",
  });
  const plan = toDecision({ gate: "approve-plan", title: "", summary: "", options: ["approve", "revise", "reject"] });
  assert.deepEqual(plan.requiresNotes, ["revise"]);
  assert.equal(plan.title, "Approve plan", "an empty title falls back to the gate's name");
  assert.equal(plan.summary, "Approve plan", "so does an empty summary");
});

test("merges, pull requests and finished plans are done; a cancel is cancelled; anything else failed", () => {
  assert.deepEqual(["merged", "pr-opened", "done", "emitted", "cancelled", "rejected", "aborted"].map(outcomeOf), ["done", "done", "done", "done", "cancelled", "failed", "failed"]);
});

test("engine event n becomes seq 2n, a node line also gives a progress event at 2n + 1, and a failure ends the job", () => {
  const at = "2026-12-09T10:00:00.000Z";
  const events: RunEvent[] = [
    { seq: 1, at, kind: "log", line: "  ✓ delivery.implement   423.4s  $2.66  round 1" },
    { seq: 2, at, kind: "log", line: "two\nlines" },
    { seq: 3, at, kind: "decision", request: merge },
    { seq: 4, at, kind: "failed", error: "usage limit" },
  ];
  const out = toProtocol(events, "job-1");
  assert.deepEqual(
    out.map((e) => [e.seq, e.kind]),
    [
      [2, "log"],
      [3, "progress"],
      [4, "log"],
      [6, "decision"],
      [8, "done"],
    ],
  );
  assert.equal((out[1] as { phase: string }).phase, "Implementing");
  assert.equal((out[2] as { line: string }).line, "two lines", "a log line never holds a line break");
  assert.deepEqual(out[4], { seq: 8, time: at, jobId: "job-1", kind: "done", outcome: "failed", summary: "usage limit" });
});

test("a job whose processes are gone stops once, unless it waits at a gate nobody answered", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flows-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = "2026-12-09T10:00:00.000Z";
  const job: JobRecord = { jobId: "test-job-gone", kind: "deliver", repo: "/r", eventsDir: dir, pgid: 999_999, startedAt: at };
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ seq: 1, at, kind: "decision", request: merge })}\n`);
  assert.deepEqual(jobEvents(job, 0).map((e) => e.kind), ["decision"], "waiting, not stopped");

  // Answered, then the resume died before it logged anything.
  const answered = { ...job, answeredSeq: 1 };
  const after = jobEvents(answered, 2);
  assert.equal(after.length, 1);
  assert.equal(after[0]!.kind, "done");
  assert.match((after[0] as { summary: string }).summary, /stopped without finishing/);
  assert.equal(jobEvents(answered, 2).length, 1, "logged once");
});

test("Set up flows drafts a .flows.yaml, shows it at a decision and writes it only on Write", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync, readFileSync } = await import("node:fs");
  const { answerJob, isSetUp, openDecision, startSetup } = await import("../src/jobs");
  const repo = mkdtempSync(join(tmpdir(), "flows-setup-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node -e 1" } }));
  execFileSync("git", ["init", "-q"], { cwd: repo });

  const skipped = startSetup(repo);
  assert.equal(openDecision(skipped)?.id, "write-config");
  answerJob(skipped, "write-config", "skip", undefined);
  assert.equal(existsSync(join(repo, ".flows.yaml")), false, "Skip writes nothing");
  assert.equal(jobEvents(skipped, 0).at(-1)?.kind === "done" && (jobEvents(skipped, 0).at(-1) as any).summary, "Skipped. Nothing was written.");

  const job = startSetup(repo);
  const decision = openDecision(job)!;
  assert.deepEqual(decision.options.map((o) => o.id), ["write", "skip"]);
  assert.equal(decision.jobName, "Set up flows");
  assert.throws(() => answerJob(job, "write-config", "merge", undefined), /takes write, skip/);
  answerJob(job, "write-config", "write", undefined);
  assert.ok(isSetUp(repo));
  assert.ok(decision.summary.includes(readFileSync(join(repo, ".flows.yaml"), "utf8").trimEnd()), "it writes what the decision showed");
  assert.equal((jobEvents(job, 0).at(-1) as any).summary, "Wrote .flows.yaml. Review its checks, then use Run the checks.");
  assert.throws(() => startSetup(repo), /already has a .flows.yaml/);
});
