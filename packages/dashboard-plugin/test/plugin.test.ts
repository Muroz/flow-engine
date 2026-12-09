import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_ROOT } from "@flows/core";
import type { TaskBoard } from "@flows/delivery";
import type { RunSummary } from "@flows/cli/src/runs";
import { ago, cardStatus, repoStatus } from "../src/views";

const counts = (over: Partial<TaskBoard["counts"]> = {}): TaskBoard["counts"] => ({ done: 0, dropped: 0, "in-review": 0, running: 0, ready: 0, waiting: 0, ...over });
const run = (over: Partial<RunSummary>): RunSummary => ({ runId: "2026-12-06T00-00-00-000Z-deliver-T-1", project: "p", command: "deliver", task: "T-1", state: "paused", updatedAt: "2026-12-06T00:00:00Z", events: "", ...over });
const label = (s: ReturnType<typeof cardStatus>) => (s.primitives[0] as { label: string; tone: string });

test("the card puts a run waiting for you ahead of everything else", () => {
  const s = cardStatus({ counts: counts({ ready: 3, "in-review": 1 }) }, [run({ state: "running", task: "T-2" }), run({ gate: { gate: "approve-merge" } }), run({ task: "T-3", gate: { gate: "escalate" } })]);
  assert.deepEqual(label(s), { type: "badge", tone: "warning", label: "T-1 waits at the merge gate (+1)" });
  assert.deepEqual(s.actions, [
    { label: "Open", target: { page: "flow-repo" } },
    { label: "Deliver a task", target: { run: "deliver" } },
  ]);
});

test("without a waiting run the card shows running, then in review, then ready, then all done", () => {
  assert.equal(label(cardStatus({ counts: counts({ ready: 2 }) }, [run({ state: "running" })])).label, "T-1 running");
  assert.equal(label(cardStatus({ counts: counts({ ready: 2, "in-review": 1 }) }, [])).label, "1 in review, 2 ready");
  assert.equal(label(cardStatus({ counts: counts({ ready: 2, waiting: 4 }) }, [])).label, "2 ready, 4 waiting");
  assert.deepEqual(label(cardStatus({ counts: counts({ done: 121 }) }, [])), { type: "badge", tone: "success", label: "All 121 tasks done" });
  // A run stopped between gates isn't waiting for an answer.
  assert.equal(label(cardStatus({ counts: counts({ done: 1 }) }, [run({ state: "stopped" })])).label, "All 1 tasks done");
});

test("a badge never passes the protocol's 80 characters", () => {
  const s = cardStatus({ counts: counts() }, [run({ task: "A-".padEnd(90, "x"), gate: { gate: "approve-plan" } })]);
  assert.ok(label(s).label.length <= 80);
});

test("the repo page lists runs with how to resume them, open tasks by state and the doctor's warnings, not its notes", () => {
  const board: TaskBoard = {
    store: "file",
    tasks: [
      { id: "T-2", title: "Ready one", risk: "low", status: "todo", state: "ready", dependsOn: [] },
      { id: "T-3", title: "Later", risk: "high", status: "todo", state: "waiting", dependsOn: ["T-2"] },
      { id: "T-1", title: "Old", risk: "low", status: "done", state: "done", dependsOn: [] },
    ],
    counts: counts({ ready: 1, waiting: 1, done: 1 }),
    overlaps: [],
    pathGaps: [],
    synced: [],
  };
  const s = repoStatus({
    board,
    runs: [run({ gate: { gate: "approve-merge", title: "Merge T-1?", summary: "2 rounds", options: ["merge", "reject"] }, spentUsd: 4.5, updatedAt: "2026-12-06T00:00:00Z" })],
    deliveries: [],
    findings: [
      { id: "git.dirty", cost: "blocks", message: "uncommitted work", fix: "commit it" },
      { id: "adrs.count", cost: "info", message: "54 ADRs" },
    ],
    repoArg: "/r",
    now: Date.parse("2026-12-06T03:00:00Z"),
  });
  const types = s.primitives.map((p) => p.type);
  assert.deepEqual(types, ["stats", "list", "code", "list", "list"]);
  const runs = s.primitives[1] as any;
  assert.deepEqual(runs.groups[0].items[0], { title: "T-1: Merge T-1?", tone: "warning", detail: "2 rounds", meta: "2026-12-06T00-00-00-000Z-deliver-T-1 · $4.50 · 3h ago" });
  assert.equal((s.primitives[2] as any).text, "flows resume 2026-12-06T00-00-00-000Z-deliver-T-1");
  const tasks = s.primitives[3] as any;
  assert.deepEqual(tasks.groups.map((g: any) => g.title), ["Ready", "Waiting on dependencies"]);
  assert.equal(tasks.groups[1].items[0].detail, "After T-2");
  assert.deepEqual((s.primitives[4] as any).groups[0].items.map((i: any) => i.meta), ["git.dirty"]);
});

test("ago reads as minutes, hours or days", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(ago("2026-12-06T11:59:30Z", now), "just now");
  assert.equal(ago("2026-12-06T11:30:00Z", now), "30 min ago");
  assert.equal(ago("2026-12-06T07:00:00Z", now), "5h ago");
  assert.equal(ago("2026-12-02T12:00:00Z", now), "4 days ago");
});

test("the pinned plugin-check passes the plugin on the sample project, sample job included", () => {
  const dir = join(ENGINE_ROOT, "packages", "dashboard-plugin");
  const r = spawnSync("node", [join(dir, "protocol", "plugin-check"), join(dir, "bin", "flows-dashboard"), "--repo", join(ENGINE_ROOT, "examples", "sample-project")], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
});
