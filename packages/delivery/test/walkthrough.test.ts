import assert from "node:assert/strict";
import { test } from "node:test";
import { checksText, gistOf, howItWorksOf, journalEntry } from "../src/walkthrough";

test("a journal entry lists the minor findings a pass left open, and nothing when there are none", () => {
  const task = { id: "T-7", title: "Worktrees", requirementIds: [], adrRefs: [], dependsOn: [], acceptanceCriteria: [], risk: "low" as const };
  const w = { path: "x", gist: "The app groups worktrees." };
  const entry = journalEntry(task, w, "run-1", "2026-11-29", ["[minor] Check git prints the mocked path (`src/w.ts:102`)"]);
  assert.match(entry, /## T-7: Worktrees \(2026-11-29\)\n\nThe app groups worktrees\.\n\nFollow-ups the review left open:\n\n- \[minor\] Check git prints the mocked path/);
  assert.match(entry, /\[Walkthrough\]\(run-1\/walkthrough\.md\)/);
  assert.doesNotMatch(journalEntry(task, w, "run-1", "2026-11-29"), /Follow-ups/);
});

test("gistOf takes the In short section and stops at the next heading", () => {
  const md = "## In short\nUsers can search orders.\nResults come in pages.\n\n## How it works\nDetails.";
  assert.equal(gistOf(md), "Users can search orders.\nResults come in pages.");
});

test("gistOf falls back to the first paragraph that isn't a heading", () => {
  assert.equal(gistOf("# Title\n\nFirst paragraph.\n\nSecond."), "First paragraph.");
});

test("howItWorksOf takes the How it works section and swaps diagrams for a pointer", () => {
  const md = "## In short\nX.\n\n## How it works\nA calls B.\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nB answers.\n\n## What changed\n| File |";
  assert.equal(howItWorksOf(md), "A calls B.\n\n(Diagram in the full text.)\n\nB answers.");
  assert.equal(howItWorksOf("## In short\nX."), undefined);
});

test("the walkthrough lists the checks the pipeline ran, so it can't claim a test runs automatically when none does", () => {
  assert.equal(checksText([{ command: "pnpm test", status: "passed" }, { command: "pnpm run build", status: "passed" }]), "- pnpm test: passed\n- pnpm run build: passed");
  assert.match(checksText([]), /ran no checks/);
  assert.equal(checksText(undefined), "(not recorded)");
});
