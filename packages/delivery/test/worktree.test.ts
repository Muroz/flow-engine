/**
 * The worktree helpers against a throwaway git repo. No agent runs here:
 * the test edits the worktree itself, the way an agent would.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_ROOT } from "@flows/core";
import { agentModel, baseMoved, describeEvent, ensureWorktree, generatedPaths, mergeWorktree, recordGenerated, removeWorktree, snapshotTree, snapshotWork, startBaseMerge, treeDiff, unmetDependencies, untrackedPaths, worktreeDiff } from "../src/agents/claude-code";
import { replayDiff } from "../src/agents/diff-file";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

function tempRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "flows-repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

test("ensureWorktree creates one worktree per task and reuses it; worktreeDiff shows the agent's changes", (t) => {
  const repo = tempRepo();
  const project = `test-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const dir = ensureWorktree(repo, project, "T-001", "main");
  assert.equal(dir, join(ENGINE_ROOT, "runs", project, "worktrees", "T-001"));
  assert.equal(git(dir, "branch", "--show-current").trim(), "flows/T-001");
  assert.equal(ensureWorktree(repo, project, "T-001", "main"), dir);

  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "b.txt"), "new\n");
  const diff = worktreeDiff(dir, "main");
  assert.match(diff, /^-one$/m);
  assert.match(diff, /^\+two$/m);
  assert.match(diff, /^\+\+\+ b\/b\.txt$/m);

  // The main checkout is untouched.
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("ensureWorktree refuses a folder inside a repo, so it never branches the wrong repository", (t) => {
  const repo = tempRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "sub"));
  assert.throws(() => ensureWorktree(join(repo, "sub"), "x", "T-001", "main"), /root of a git repository/);
});

test("agentModel takes the model from a claude-code/ implementer, else from claudeCode.model", () => {
  assert.equal(agentModel("claude-code/opus"), "opus");
  assert.equal(agentModel("claude-code/opus@low"), "opus", "the agent ignores an effort suffix");
  assert.equal(agentModel("claude-code/default"), undefined);
  assert.equal(agentModel("anthropic/claude-sonnet-5.5"), undefined);
  assert.equal(agentModel(undefined), undefined);
  assert.equal(agentModel("anthropic/claude-sonnet-5.5", "opus"), "opus", "claudeCode.model applies when implementer isn't a claude-code model");
  assert.equal(agentModel("claude-code/sonnet", "opus"), "sonnet");
});

test("describeEvent prints one line per tool call, with paths inside the worktree", () => {
  const event = {
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Let me look." },
        { type: "tool_use", name: "Edit", input: { file_path: "/w/T-001/src/app/page.tsx" } },
        { type: "tool_use", name: "Bash", input: { command: "pnpm test" } },
      ],
    },
  };
  assert.deepEqual(describeEvent(event, ["/w/T-001"]), ["Edit src/app/page.tsx", "Bash pnpm test"]);
  assert.deepEqual(describeEvent({ type: "result" }), []);
});

test("ensureWorktree copies listed untracked files, such as .env, into the worktree", (t) => {
  const repo = tempRepo();
  const project = `test-copy-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  writeFileSync(join(repo, ".env"), "DATABASE_URL=postgres://local\n");
  const dir = ensureWorktree(repo, project, "T-001", "main", [".env", "missing.txt"]);
  assert.equal(readFileSync(join(dir, ".env"), "utf8"), "DATABASE_URL=postgres://local\n");
  assert.ok(!existsSync(join(dir, "missing.txt")));

  writeFileSync(join(dir, ".env"), "DATABASE_URL=postgres://local\nEXTRA=agent\n");
  ensureWorktree(repo, project, "T-001", "main", [".env"]);
  assert.match(readFileSync(join(dir, ".env"), "utf8"), /EXTRA=agent/, "a copy the agent changed is kept");
});

test("snapshots leave the worktree alone and show what changed between rounds", (t) => {
  const repo = tempRepo();
  const project = `test-snap-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");

  writeFileSync(join(dir, "a.txt"), "round one\n");
  worktreeDiff(dir, "main");
  const status = git(dir, "status", "--porcelain");
  const head = git(dir, "rev-parse", "HEAD");
  const first = snapshotTree(dir);
  assert.equal(git(dir, "status", "--porcelain"), status, "snapshot changes nothing in the worktree or index");
  assert.equal(git(dir, "rev-parse", "HEAD"), head, "snapshot makes no commit");

  writeFileSync(join(dir, "b.txt"), "round two\n");
  worktreeDiff(dir, "main");
  const second = snapshotTree(dir);
  const delta = treeDiff(dir, first, second);
  assert.match(delta, /^\+\+\+ b\/b\.txt$/m);
  assert.doesNotMatch(delta, /round one/, "the delta leaves out what the last round already saw");
});

test("mergeWorktree commits the task's work and fast-forwards the base to it", async (t) => {
  const repo = tempRepo();
  const project = `test-merge-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  worktreeDiff(dir, "main");

  const r = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b");
  assert.equal(r.merged, true);
  assert.equal(r.caughtUp, undefined, "nothing to catch up with");
  assert.equal(git(repo, "rev-parse", "main").trim(), r.commit);
  assert.equal(git(repo, "log", "-1", "--format=%s", "main").trim(), "T-001: Add b");
  assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "new\n", "the checked-out base moves with it");
  assert.equal(git(dir, "status", "--porcelain"), "");
});

/** A repo with T-001's worktree adding b.txt, and a commit on main made after the worktree started. */
function movedBase(t: { after(fn: () => void): void }, name: string, mainFile: string, mainText: string) {
  const repo = tempRepo();
  const project = `test-${name}-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  writeFileSync(join(repo, mainFile), mainText);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "moved");
  return { repo, dir };
}

test("mergeWorktree merges a base that moved on into the branch, checks it, then fast-forwards", async (t) => {
  const { repo, dir } = movedBase(t, "moved", "c.txt", "elsewhere\n");
  const checked: string[] = [];
  const r = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b", async (d) => {
    checked.push(readFileSync(join(d, "c.txt"), "utf8"));
    return undefined;
  });
  assert.equal(r.merged, true);
  assert.equal(r.caughtUp, true);
  assert.deepEqual(checked, ["elsewhere\n"], "the checks ran on the merged result");
  assert.equal(git(repo, "rev-parse", "main").trim(), r.commit);
  assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "new\n");
  assert.equal(readFileSync(join(repo, "c.txt"), "utf8"), "elsewhere\n", "the base keeps its own change");
});

test("mergeWorktree leaves the base alone when the merged result fails the checks", async (t) => {
  const { repo, dir } = movedBase(t, "failing", "c.txt", "elsewhere\n");
  const r = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b", async () => "pnpm test failed");
  assert.equal(r.merged, false);
  assert.match(r.why ?? "", /after merging it in, pnpm test failed/);
  assert.equal(git(repo, "log", "-1", "--format=%s", "main").trim(), "moved");
  assert.equal(git(repo, "rev-parse", "flows/T-001").trim(), r.commit, "the merge stays on the branch to fix");
});

test("mergeWorktree stops on a conflict with the moved base and names the files", async (t) => {
  const { repo, dir } = movedBase(t, "conflict", "b.txt", "theirs\n");
  const r = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b");
  assert.equal(r.merged, false);
  assert.match(r.why ?? "", /conflicts with flows\/T-001 in b\.txt/);
  assert.equal(git(repo, "log", "-1", "--format=%s", "main").trim(), "moved");
  assert.equal(git(repo, "log", "-1", "--format=%s", "flows/T-001").trim(), "T-001: Add b", "the aborted merge leaves the task's commit");
  assert.equal(git(dir, "status", "--porcelain"), "");
});

test("removeWorktree deletes a merged task's worktree and branch", async (t) => {
  const repo = tempRepo();
  const project = `test-remove-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "x.js"), "\n");
  assert.equal((await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b")).merged, true);

  const r = removeWorktree(repo, dir, "T-001", "main");
  assert.deepEqual(r, { removed: true });
  assert.equal(existsSync(dir), false, "ignored files such as node_modules don't block the removal");
  assert.equal(git(repo, "branch", "--list", "flows/T-001"), "");
  assert.equal(git(repo, "worktree", "list").trim().split("\n").length, 1);
});

test("removeWorktree keeps a worktree whose branch isn't in the base, or that has uncommitted work", (t) => {
  const repo = tempRepo();
  const project = `test-keep-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");

  const unmerged = removeWorktree(repo, dir, "T-001", "main");
  assert.equal(unmerged.removed, false);
  assert.match(unmerged.why ?? "", /not merged into main/);
  assert.equal(existsSync(dir), true);

  git(repo, "merge", "-q", "--ff-only", "flows/T-001");
  writeFileSync(join(dir, "b.txt"), "changed after the merge\n");
  const dirty = removeWorktree(repo, dir, "T-001", "main");
  assert.equal(dirty.removed, false);
  assert.ok(dirty.why);
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "changed after the merge\n", "the uncommitted work survives");
  assert.notEqual(git(repo, "branch", "--list", "flows/T-001"), "", "the branch stays with its worktree");
});

test("unmetDependencies flags uncommitted and unmerged dependencies, and clears once merged", (t) => {
  const repo = tempRepo();
  const project = `test-deps-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const none = new Set<string>();
  assert.deepEqual(unmetDependencies(repo, project, ["T-000"], "main", new Set(["T-000"])), [], "no worktree or branch, and the plan or journal says done");
  assert.match(unmetDependencies(repo, project, ["T-000"], "main", none)[0]!, /T-000: not delivered yet/, "no worktree or branch, and nothing says done: never started");

  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  assert.match(unmetDependencies(repo, project, ["T-001"], "main", none)[0]!, /T-001: its worktree has uncommitted work/);

  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  assert.match(unmetDependencies(repo, project, ["T-001"], "main", none)[0]!, /branch flows\/T-001 is not merged into main/);

  git(repo, "merge", "-q", "--ff-only", "flows/T-001");
  assert.deepEqual(unmetDependencies(repo, project, ["T-001"], "main", none), [], "a merged branch counts even before the plan says done");
});

test("replayDiff applies the diff in the task's worktree, fresh on every attempt", (t) => {
  const repo = tempRepo();
  const project = `test-replay-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  writeFileSync(join(repo, ".env"), "KEY=1\n");
  const diff = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n";

  const dir = replayDiff(repo, project, "T-001", "main", diff, [".env"]);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "two\n");
  assert.match(worktreeDiff(dir, "main"), /^\+two$/m);

  // A leftover from the last attempt is gone, the diff applies again, and the copied .env stays.
  writeFileSync(join(dir, "stray.txt"), "x\n");
  assert.equal(replayDiff(repo, project, "T-001", "main", diff, [".env"]), dir);
  assert.equal(existsSync(join(dir, "stray.txt")), false);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "two\n");
  assert.equal(readFileSync(join(dir, ".env"), "utf8"), "KEY=1\n");

  // The main checkout is untouched.
  assert.equal(git(repo, "status", "--porcelain", "--untracked-files=no"), "");
});

test("replayDiff refuses a diff that doesn't apply to the base", (t) => {
  const repo = tempRepo();
  const project = `test-replay-bad-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const bad = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-nope\n+two\n";
  assert.throws(() => replayDiff(repo, project, "T-001", "main", bad), /doesn't apply to main/);
});

test("files the checks write stay out of the diff and the commit, and don't keep the worktree alive", async (t) => {
  const repo = tempRepo();
  const project = `test-generated-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "the agent's work\n");
  worktreeDiff(dir, "main");

  // The checks run: an e2e report lands in a folder git doesn't ignore.
  const before = untrackedPaths(dir);
  mkdirSync(join(dir, "test-results"));
  writeFileSync(join(dir, "test-results", ".last-run.json"), '{"status":"failed"}\n');
  assert.deepEqual(recordGenerated(dir, before), ["test-results/"]);
  assert.deepEqual(recordGenerated(dir, []), [], "recorded once");
  assert.deepEqual(generatedPaths(dir), ["test-results/"]);

  // The next round's diff and the merge commit carry only the agent's work.
  writeFileSync(join(dir, "c.txt"), "round two\n");
  const diff = worktreeDiff(dir, "main");
  assert.match(diff, /^\+\+\+ b\/c\.txt$/m);
  assert.doesNotMatch(diff, /last-run/);
  const r = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b and c");
  assert.equal(r.merged, true);
  assert.deepEqual(git(repo, "ls-tree", "-r", "--name-only", "main").trim().split("\n"), ["a.txt", "b.txt", "c.txt"]);

  const removed = removeWorktree(repo, dir, "T-001", "main");
  assert.equal(removed.removed, true, removed.why);
  assert.equal(existsSync(dir), false);
});

test("a worktree that holds untracked work of the agent's own is kept", async (t) => {
  const repo = tempRepo();
  const project = `test-generated-keep-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  worktreeDiff(dir, "main");
  const before = untrackedPaths(dir);
  writeFileSync(join(dir, "report.txt"), "from the checks\n");
  recordGenerated(dir, before);
  await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b");
  writeFileSync(join(dir, "notes.txt"), "written after the merge\n");
  const removed = removeWorktree(repo, dir, "T-001", "main");
  assert.equal(removed.removed, false);
  assert.equal(existsSync(dir), true);
});

test("runChecks records what the checks wrote and says it stays out of the change", async (t) => {
  const { runChecks } = await import("../src/nodes/run-checks");
  const repo = tempRepo();
  const project = `test-checks-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  const deps = { config: { delivery: { checks: ["mkdir -p test-results && echo '{}' > test-results/.last-run.json"] } }, offline: false } as any;
  const out = await runChecks(deps)({ workdir: dir } as any);
  assert.equal(out.checks?.passed, true);
  assert.deepEqual(generatedPaths(dir), ["test-results/"]);
  assert.match(out.log![0]!.details!.join("\n"), /left out of the change, since the checks wrote them: test-results\//);
  assert.doesNotMatch(worktreeDiff(dir, "main"), /last-run/);
});

test("a conflict at the merge gate leaves markers for a fix round, and the next merge commits the resolution", async (t) => {
  const { repo, dir } = movedBase(t, "resolve", "b.txt", "theirs\n");
  const first = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b");
  assert.equal(first.merged, false);

  const { mergeFixNote } = await import("../src/nodes/approve-merge");
  const conflicts = startBaseMerge(dir, "main", "T-001: Add b");
  assert.deepEqual(conflicts, ["b.txt"]);
  assert.match(readFileSync(join(dir, "b.txt"), "utf8"), /^<<<<<<< /m, "the markers stay for the agent");
  const note = mergeFixNote("main", conflicts, first.why!);
  assert.match(note, /conflicts with flows\/T-001 in b\.txt\. main is now being merged in, and these files have git conflict markers: b\.txt\./);
  assert.match(note, /Don't run git/);

  // What a fix round does: resolve the markers, keeping both sides.
  writeFileSync(join(dir, "b.txt"), "theirs\nnew\n");
  const second = await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b");
  assert.equal(second.merged, true, second.why);
  assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "theirs\nnew\n");
  assert.equal(git(repo, "rev-list", "--parents", "-n", "1", "main").trim().split(" ").length, 3, "the resolution is the merge commit");
});

test("startBaseMerge lists nothing when the base merges in cleanly", (t) => {
  const { dir } = movedBase(t, "clean", "c.txt", "elsewhere\n");
  assert.deepEqual(startBaseMerge(dir, "main", "T-001: Add b"), []);
  assert.equal(readFileSync(join(dir, "c.txt"), "utf8"), "elsewhere\n");
});

test("a fix round merges in a base that moved on, and the next review sees only the agent's resolution", async (t) => {
  // repo-dashboard T-066 and T-079: a comment fix ran on a branch behind main,
  // then the merge conflicted and took another round, whose review re-read
  // everything main brought in.
  const { repo, dir } = movedBase(t, "fixmerge", "b.txt", "theirs\n");
  writeFileSync(join(repo, "c.txt"), "from another task\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "another task");
  const reviewed = snapshotWork(dir);
  assert.equal(baseMoved(dir, "main"), true);

  const { mergeBaseForFix } = await import("../src/nodes/approve-merge");
  const merged = mergeBaseForFix({ workdir: dir, base: "main", task: { id: "T-001", title: "Add b" } as any });
  assert.ok(merged, "a fix on a branch behind its base merges the base in");
  assert.match(merged.note, /^main moved on since this task started, so it is merged in before this round\. main is now being merged in, and these files have git conflict markers: b\.txt\./);
  assert.notEqual(merged.tree, reviewed);

  // The agent resolves the marker; the round's change is that alone.
  writeFileSync(join(dir, "b.txt"), "theirs\nnew\n");
  const delta = treeDiff(dir, merged.tree, snapshotWork(dir));
  assert.match(delta, /^\+\+\+ b\/b\.txt$/m);
  assert.doesNotMatch(delta, /c\.txt/, "what main brought in stays out of the round's change");
  assert.match(treeDiff(dir, reviewed, snapshotWork(dir)), /c\.txt/, "measured from the last review instead, it would be in");

  assert.equal((await mergeWorktree(repo, dir, "T-001", "main", "T-001: Add b")).merged, true);
});

test("a fix round on a branch that has its base leaves the merge alone", (t) => {
  const repo = tempRepo();
  const project = `test-fixfresh-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  writeFileSync(join(dir, "b.txt"), "new\n");
  assert.equal(baseMoved(dir, "main"), false);
  return import("../src/nodes/approve-merge").then(({ mergeBaseForFix }) => {
    assert.equal(mergeBaseForFix({ workdir: dir, base: "main", task: { id: "T-001", title: "Add b" } as any }), undefined);
    assert.equal(git(dir, "rev-list", "--count", "HEAD").trim(), "1", "nothing committed or merged");
  });
});

test("a task's diff is measured from where its branch started, so tasks merged since don't show as deleted", async (t) => {
  const { diffBase } = await import("../src/agents/claude-code");
  const repo = tempRepo();
  const project = `test-diffbase-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-103", "main");
  writeFileSync(join(dir, "README.md"), "plugins\n");
  // T-107 lands on main while T-103 waits.
  writeFileSync(join(repo, "guard.mts"), "export const markupHits = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "T-107");
  const diff = worktreeDiff(dir, "main");
  assert.match(diff, /^\+\+\+ b\/README\.md$/m);
  assert.doesNotMatch(diff, /guard\.mts/, "the other task's file isn't shown as removed");

  // While the merge gate's fix merges main in, the change is measured from main itself.
  startBaseMerge(dir, "main", "T-103: README");
  assert.equal(diffBase(dir, "main"), "main");
  assert.doesNotMatch(worktreeDiff(dir, "main"), /guard\.mts/);
});

test("the agent is denied git, on its own and through any package runner", async () => {
  const { DENIED_TOOLS } = await import("../src/agents/claude-code");
  for (const c of ["git", "pnpm exec git", "npx git", "yarn dlx git", "bunx git"]) assert.ok(DENIED_TOOLS.includes(`Bash(${c}:*)`), c);
});

test("a retry at the escalate gate merges in a base that moved on", async (t) => {
  // repo-dashboard T-112: it escalated waiting on wiring A-813 then added to
  // main, and its retry ran two rounds on a branch without it.
  const { dir } = movedBase(t, "retrymerge", "b.txt", "theirs\n");
  const { retryUpdate } = await import("../src/nodes/escalate");
  const deps = { config: { delivery: { retryAttempts: 2 } } } as any;
  const s = { workdir: dir, base: "main", task: { id: "T-001", title: "Add b" }, fixNotes: ["earlier"], attempts: 3, log: [], ledger: [] } as any;
  const u = retryUpdate(deps, s, "go on");
  assert.equal(u.escalation, "retry");
  assert.equal(u.attemptLimit, 5);
  assert.equal(u.fixNotes!.length, 3);
  assert.equal(u.fixNotes![0], "earlier");
  assert.match(u.fixNotes![1]!, /^main moved on since this task started/);
  assert.ok(u.reviewedTree, "the next review measures from right after the merge");
  assert.match(u.log![0]!.note!, /retry, after merging in the newer main/);

  const fresh = retryUpdate(deps, { ...s, workdir: undefined }, undefined, () => undefined);
  assert.deepEqual(fresh.fixNotes, ["earlier"]);
  assert.equal(fresh.reviewedTree, undefined);
});

test("a check that fails and then passes on a rerun goes on, and is kept as flaky", async (t) => {
  // repo-dashboard T-102 and T-117 each spent a round on the same integration
  // test timing out under load, then collided at merge on the fix.
  const { runChecks } = await import("../src/nodes/run-checks");
  const repo = tempRepo();
  const project = `test-flaky-${process.pid}`;
  t.after(() => {
    rmSync(join(ENGINE_ROOT, "runs", project), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const dir = ensureWorktree(repo, project, "T-001", "main");
  const once = "if [ -f .seen ]; then exit 0; else touch .seen; echo 'row timed out in 5000ms'; exit 1; fi";
  const deps = { config: { delivery: { checks: [once] } }, offline: false } as any;
  const out = await runChecks(deps)({ workdir: dir } as any);
  assert.equal(out.checks?.passed, true);
  assert.equal(out.fixNotes, undefined, "no round for the agent");
  assert.equal(out.flaky?.length, 1);
  assert.match(out.flaky![0]!, /failed, then passed on a rerun: row timed out in 5000ms/);
  assert.match(out.log![0]!.note!, /1 passed, 1 only on a rerun/);

  rmSync(join(dir, ".seen"));
  const off = await runChecks({ config: { delivery: { checks: [once], rerunChecks: false } }, offline: false } as any)({ workdir: dir } as any);
  assert.equal(off.checks?.passed, false, "with rerunChecks off, the first failure counts");

  const always = await runChecks({ config: { delivery: { checks: ["echo broken; exit 1"] } }, offline: false } as any)({ workdir: dir } as any);
  assert.equal(always.checks?.passed, false, "a check that fails twice still fails");
  assert.equal(always.flaky, undefined);
});

test("finish: pr pushes the branch without moving the base, and the run lists the task as in review", async (t) => {
  const { pushForReview, removeWorktreeKeepBranch } = await import("../src/agents/claude-code");
  const { openReviews } = await import("../src/overlap");
  const { prBody } = await import("../src/nodes/approve-merge");
  const { openPullRequest } = await import("../src/issues");
  const { repo, dir } = movedBase(t, "pr", "c.txt", "elsewhere\n");
  const remote = mkdtempSync(join(tmpdir(), "flows-remote-"));
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  git(remote, "init", "-q", "--bare");
  git(repo, "remote", "add", "origin", remote);
  const mainBefore = git(repo, "rev-parse", "main").trim();
  const r = await pushForReview(repo, dir, "T-001", "main", "T-001: Add b", async () => undefined);
  assert.equal(r.pushed, true, r.why);
  assert.equal(r.caughtUp, true, "main moved on, so the branch merged it in first");
  assert.equal(git(repo, "rev-parse", "main").trim(), mainBefore, "the base doesn't move");
  assert.equal(git(remote, "rev-parse", "flows/T-001").trim(), git(dir, "rev-parse", "HEAD").trim());
  assert.equal(removeWorktreeKeepBranch(repo, dir).removed, true);
  assert.ok(git(repo, "branch", "--list", "flows/T-001").includes("flows/T-001"), "the branch stays for the pull request");

  // gh, faked: no open pull request, so one is created with the task's title and the issue it closes.
  const calls: string[][] = [];
  const fake = (args: string[], _cwd: string, input?: string) => {
    calls.push([...args, input ?? ""]);
    return args[1] === "list" ? "[]" : "https://github.com/o/r/pull/7";
  };
  const task = { id: "T-001", title: "Add b", issue: { number: 12, url: "u" } } as any;
  assert.deepEqual(openPullRequest(task, "main", "body", repo, fake), { url: "https://github.com/o/r/pull/7" });
  assert.deepEqual(calls[1]!.slice(0, 9), ["pr", "create", "--base", "main", "--head", "flows/T-001", "--title", "T-001: Add b", "--body-file"]);
  assert.match(calls[1]!.at(-1)!, /^body\n\nCloses #12$/);
  assert.match(prBody({ task, walkthrough: { path: "/nope", gist: "Adds b." } }, ["[minor] Name it"]), /^Adds b\.\n\n## Left open by the review\n\n- \[minor\] Name it$/);

  const runs = mkdtempSync(join(tmpdir(), "flows-runs-"));
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  mkdirSync(join(runs, "2026-12-06T10-00-00-000Z-deliver-T-001"));
  writeFileSync(join(runs, "2026-12-06T10-00-00-000Z-deliver-T-001", "state.json"), JSON.stringify({ outcome: "pr-opened", pullRequest: "https://github.com/o/r/pull/7", task: { id: "T-001" } }));
  assert.deepEqual(openReviews("p", [{ id: "T-001", status: "todo" } as any], runs).map((x) => x.url), ["https://github.com/o/r/pull/7"]);
  assert.deepEqual(openReviews("p", [{ id: "T-001", status: "done" } as any], runs), [], "a done task is no longer in review");
});
