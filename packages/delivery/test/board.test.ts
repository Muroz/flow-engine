import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlannedTask } from "@flows/core";
import { boardText, taskBoard } from "../src/board";
import { describeOverlap } from "../src/overlap";

const task = (id: string, over: Partial<PlannedTask> = {}): PlannedTask => ({
  id,
  title: `Task ${id}`,
  requirementIds: [],
  adrRefs: [],
  dependsOn: [],
  acceptanceCriteria: [],
  risk: "low",
  status: "todo",
  ...over,
});

test("the task board gives each task one state, counts them and keeps overlaps and gaps as data", () => {
  const tasks = [
    task("T-001", { status: "done" }),
    task("T-002", { status: "dropped" }),
    task("T-003", { dependsOn: ["T-001"], issue: { number: 9, url: "https://github.com/o/r/issues/9" } }),
    task("T-004", { acceptanceCriteria: ["src/a.ts exports b"] }),
    task("T-005", { acceptanceCriteria: ["src/a.ts exports c"] }),
    task("T-006", { dependsOn: ["T-004"] }),
  ];
  const board = taskBoard({
    tasks,
    store: "github",
    inReview: new Map([["T-003", "https://github.com/o/r/pull/7"]]),
    running: [{ id: "T-004", files: ["src/a.ts"] }],
    ready: new Set(["T-003", "T-004", "T-005"]),
    pathGaps: ["T-005: src/a.ts is not a file in the repo"],
  });
  assert.deepEqual(board.tasks.map((t) => [t.id, t.state]), [
    ["T-001", "done"],
    ["T-002", "dropped"],
    ["T-003", "in-review"],
    ["T-004", "running"],
    ["T-005", "ready"],
    ["T-006", "waiting"],
  ]);
  assert.deepEqual(board.counts, { done: 1, dropped: 1, "in-review": 1, running: 1, ready: 1, waiting: 1 });
  assert.deepEqual(board.tasks[2], {
    id: "T-003",
    title: "Task T-003",
    risk: "low",
    status: "todo",
    state: "in-review",
    dependsOn: ["T-001"],
    issue: { number: 9, url: "https://github.com/o/r/issues/9" },
    pullRequest: "https://github.com/o/r/pull/7",
  });
  assert.deepEqual(board.overlaps, [{ id: "T-004", other: "T-005", files: ["src/a.ts"] }], "the running task and a ready one share a file");
  assert.equal(board.store, "github");
  assert.deepEqual(JSON.parse(JSON.stringify(board)), board, "plain JSON, as the plugin reads it");

  const text = boardText(board, describeOverlap);
  assert.match(text, /^◐ T-003 \[low\] Task T-003 {2}← T-001 {2}🔀 https:\/\/github\.com\/o\/r\/pull\/7$/m);
  assert.match(text, /T-004 \(in flight\)/);
  assert.match(text, /⚠ Paths that don't fit the repo \(1\)/);
});
