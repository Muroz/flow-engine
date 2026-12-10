/**
 * Which tasks would change the same files. Two tasks delivered side by side
 * that share a file conflict at the second merge, and each conflict costs a
 * fix round, a review and a stop at the merge gate. In one repo-dashboard
 * batch, five such rounds cost more than every other extra round together.
 *
 * A task's files are the paths its description and acceptance criteria name.
 * A task in flight also counts every file its worktree already changed, which
 * catches files its text never named.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_ROOT, RUNS_ROOT, mentionedPaths, type PlannedTask } from "@flows/core";
import { diffBase, generatedPaths, untrackedPaths, worktreePath } from "./agents/claude-code";

export type TaskFiles = { id: string; files: string[] };
export type Overlap = { id: string; other: string; files: string[] };

/** The repo paths a task's description and acceptance criteria name. */
export function plannedFiles(task: Pick<PlannedTask, "description" | "acceptanceCriteria">): string[] {
  return mentionedPaths([task.description ?? "", ...task.acceptanceCriteria].join("\n"));
}

/**
 * The files a worktree changed against `base`, committed or not, with new
 * files the checks didn't write. Reads only; the index stays as it is. Empty
 * when git can't answer.
 */
export function worktreeFiles(workdir: string, base: string): string[] {
  try {
    const changed = execFileSync("git", ["-C", workdir, "diff", "--name-only", diffBase(workdir, base)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter(Boolean);
    const generated = new Set(generatedPaths(workdir));
    return [...new Set([...changed, ...untrackedPaths(workdir).filter((p) => !generated.has(p))])];
  } catch {
    return [];
  }
}

/**
 * The tasks still to do whose worktree exists, so a run is under way or
 * waiting at a gate, each with the files it names and the files it changed.
 */
export function inFlight(project: string, tasks: PlannedTask[], base: string, exists = existsSync): TaskFiles[] {
  return tasks
    .filter((t) => (t.status ?? "todo") === "todo" && exists(worktreePath(project, t.id)))
    .map((t) => ({ id: t.id, files: [...new Set([...plannedFiles(t), ...worktreeFiles(worktreePath(project, t.id), base)])] }));
}

/** Each other task that shares a file with `task`, and the files they share. */
export function overlapsWith(task: TaskFiles, others: TaskFiles[]): Overlap[] {
  const mine = new Set(task.files);
  return others
    .filter((o) => o.id !== task.id)
    .map((o) => ({ id: task.id, other: o.id, files: o.files.filter((f) => mine.has(f)) }))
    .filter((o) => o.files.length);
}

/** Every pair among `tasks` that shares a file, each pair once. */
export function overlappingPairs(tasks: TaskFiles[]): Overlap[] {
  return tasks.flatMap((t, i) => overlapsWith(t, tasks.slice(i + 1)));
}

/** One line for an overlap, such as `T-066 and T-074 both change src/a.ts`. */
export function describeOverlap(o: Overlap, max = 3): string {
  const shown = o.files.slice(0, max).join(", ");
  const more = o.files.length > max ? ` and ${o.files.length - max} more` : "";
  return `${o.id} and ${o.other} both change ${shown}${more}`;
}

/**
 * The pull requests the merge gate opened for tasks still to do, from each
 * finished run's `state.json`: the task waits there until its pull request
 * merges and `flows tasks --sync` marks it done.
 */
export function openReviews(project: string, tasks: PlannedTask[], root = join(RUNS_ROOT, project)): { taskId: string; url: string; runId: string }[] {
  const todo = new Set(tasks.filter((t) => (t.status ?? "todo") === "todo").map((t) => t.id));
  const found = new Map<string, { taskId: string; url: string; runId: string }>();
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root).filter((d) => d.includes("-deliver-")).sort();
  } catch {
    return [];
  }
  for (const runId of dirs) {
    try {
      const s = JSON.parse(readFileSync(join(root, runId, "state.json"), "utf8")) as { outcome?: string; pullRequest?: string; task?: { id: string } };
      if (s.outcome === "pr-opened" && s.pullRequest && s.task && todo.has(s.task.id)) found.set(s.task.id, { taskId: s.task.id, url: s.pullRequest, runId });
    } catch {
      // A paused run has no state.json yet.
    }
  }
  return [...found.values()];
}
