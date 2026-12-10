/**
 * Which tasks change the same files, from their text and their worktrees.
 * The cases come from a repo-dashboard batch where five side-by-side tasks
 * conflicted at merge.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_ROOT, RUNS_ROOT, type PlannedTask } from "@flows/core";
import { ensureWorktree, worktreePath } from "../src/agents/claude-code";
import { describeOverlap, inFlight, overlappingPairs, overlapsWith, plannedFiles, worktreeFiles } from "../src/overlap";

const task = (id: string, criteria: string[], status: PlannedTask["status"] = "todo"): PlannedTask => ({
  id,
  title: id,
  status,
  requirementIds: [],
  adrRefs: [],
  dependsOn: [],
  acceptanceCriteria: criteria,
  risk: "low",
});

// Trimmed from the real criteria of the tasks that conflicted.
const t066 = task("T-066", [
  "src/renderer/components/repoCard/RepoCard.tsx renders a Group control (src/renderer/components/repoCard/RepoCard.test.tsx).",
  "e2e/layoutShift.spec.ts checks the card's height doesn't change.",
]);
const t074 = task("T-074", ["`src/renderer/components/repoCard/RepoCard.tsx` renders an Open web page button, tested in src/renderer/components/repoCard/RepoCard.test.tsx."]);
const t069 = task("T-069", ["e2e/layoutShift.spec.ts keeps the list still when the filter row fills."]);
const t077 = task("T-077", ["src/main/hosts/hostCounts.ts requests the counts."]);

test("plannedFiles reads the paths a task names, in backticks or not", () => {
  assert.deepEqual(plannedFiles(t074), ["src/renderer/components/repoCard/RepoCard.tsx", "src/renderer/components/repoCard/RepoCard.test.tsx"]);
});

test("overlappingPairs names each pair of tasks that share a file, once, and leaves the rest out", () => {
  const files = [t066, t074, t069, t077].map((t) => ({ id: t.id, files: plannedFiles(t) }));
  const pairs = overlappingPairs(files);
  assert.deepEqual(
    pairs.map((p) => [p.id, p.other, p.files]),
    [
      ["T-066", "T-074", ["src/renderer/components/repoCard/RepoCard.tsx", "src/renderer/components/repoCard/RepoCard.test.tsx"]],
      ["T-066", "T-069", ["e2e/layoutShift.spec.ts"]],
    ],
  );
  assert.equal(describeOverlap(pairs[1]!), "T-066 and T-069 both change e2e/layoutShift.spec.ts");
  assert.equal(describeOverlap({ id: "a", other: "b", files: ["1", "2", "3", "4", "5"] }), "a and b both change 1, 2, 3 and 2 more");
});

test("overlapsWith never pairs a task with itself", () => {
  const mine = { id: "T-066", files: plannedFiles(t066) };
  assert.deepEqual(overlapsWith(mine, [mine]), []);
});

test("inFlight counts a task with a worktree, with the files its text names and the files it changed", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "flows-overlap-"));
  const project = `test-overlap-${process.pid}`;
  t.after(() => {
    rmSync(join(RUNS_ROOT, project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(repo, "App.tsx"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  // T-074's worktree also changed App.tsx, which its text never named: the
  // file the real T-074 conflicted in.
  const dir = ensureWorktree(repo, project, "T-074", "main");
  writeFileSync(join(dir, "App.tsx"), "two\n");
  writeFileSync(join(dir, "new.ts"), "new\n");
  assert.deepEqual(worktreeFiles(dir, "main").sort(), ["App.tsx", "new.ts"]);

  const done = task("T-070", ["App.tsx"], "done");
  const running = inFlight(project, [t074, t069, done], "main", (p) => p === worktreePath(project, "T-074") || p === worktreePath(project, "T-070"));
  assert.deepEqual(running.map((r) => r.id), ["T-074"], "a task without a worktree, or already done, isn't in flight");
  assert.ok(running[0]!.files.includes("App.tsx"));
  assert.ok(running[0]!.files.includes("src/renderer/components/repoCard/RepoCard.tsx"));
});
