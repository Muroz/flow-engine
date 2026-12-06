import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { eventLog, readEvents } from "../src/events";
import { runSummary } from "../src/runs";

test("events number on across resumes, and a reader gets those after the last it saw", () => {
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  const first = eventLog(dir);
  first.log("✓ delivery.plan");
  first.decision({ gate: "approve-plan", title: "Approve?", summary: "", options: ["approve", "revise"] }, 0.42);
  appendFileSync(join(dir, "events.jsonl"), "{torn");
  // A resume opens the log again.
  eventLog(dir).done("merged", "cost $1.00");
  const all = readEvents(dir);
  assert.deepEqual(all.map((e) => [e.seq, e.kind]), [[1, "log"], [2, "decision"], [3, "done"]]);
  assert.deepEqual(readEvents(dir, 2).map((e) => e.seq), [3]);
});

test("a run marked running whose process is gone reads as stopped, and the summary carries its task and gate", () => {
  const base = { runId: "r1", project: "p", command: "deliver", here: "/", updatedAt: "t" };
  const gate = { gate: "approve-merge", title: "Merge T-1?", summary: "", options: ["merge", "reject"] };
  const paused = runSummary({ ...base, args: { task: "T-1" }, status: "paused", gate: "approve-merge", request: gate, spentUsd: 3.456 });
  assert.equal(paused.task, "T-1");
  assert.equal(paused.state, "paused");
  assert.deepEqual(paused.gate, gate);
  assert.equal(paused.spentUsd, 3.46);
  assert.equal(runSummary({ ...base, args: { id: "A-001" }, status: "running", pid: 2 ** 22 + 12345 }).state, "stopped");
  assert.equal(runSummary({ ...base, args: {}, status: "running", pid: process.pid }).state, "running");
});
