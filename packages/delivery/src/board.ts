/**
 * Deterministic. The task list as `flows tasks` shows it, for the terminal
 * and, with `--json`, for the repo dashboard's flow-engine plugin: each
 * task's state, what is ready, running and in review, the pairs that would
 * conflict at the second merge, and paths that don't fit the repo.
 */
import type { PlannedTask, Risk, TaskStatus } from "@flows/core";
import { overlappingPairs, plannedFiles, type Overlap, type TaskFiles } from "./overlap";

/** Where a task stands: `running` has a worktree, so a run is under way or waiting at a gate. */
export type TaskState = "done" | "dropped" | "in-review" | "running" | "ready" | "waiting";

export type BoardTask = {
  id: string;
  title: string;
  risk: Risk;
  status: TaskStatus;
  state: TaskState;
  dependsOn: string[];
  /** The task's GitHub issue, with `tasks.store: github` or for an ad hoc task from an issue. */
  issue?: { number: number; url: string };
  /** The open pull request, for a task in review. */
  pullRequest?: string;
};

export type TaskBoard = {
  /** `file` or `github`, from `tasks.store`. */
  store: "file" | "github";
  tasks: BoardTask[];
  counts: Record<TaskState, number>;
  /** Tasks running or ready that change the same files, and the files. */
  overlaps: Overlap[];
  /** Paths tasks name that don't fit the repo; deliver stops at the plan gate for each. */
  pathGaps: string[];
  /** What `--sync` changed, one line each. */
  synced: string[];
};

export function taskBoard(x: {
  tasks: PlannedTask[];
  store: "file" | "github";
  /** Tasks to count as done for this listing only, from `--done`. */
  done?: Set<string>;
  /** Task id to its open pull request. */
  inReview?: Map<string, string>;
  running?: TaskFiles[];
  pathGaps?: string[];
  synced?: string[];
  ready: Set<string>;
}): TaskBoard {
  const done = x.done ?? new Set<string>();
  const inReview = x.inReview ?? new Map<string, string>();
  const running = x.running ?? [];
  const runningIds = new Set(running.map((r) => r.id));
  const stateOf = (t: PlannedTask): TaskState =>
    t.status === "done" || done.has(t.id)
      ? "done"
      : t.status === "dropped"
        ? "dropped"
        : inReview.has(t.id)
          ? "in-review"
          : runningIds.has(t.id)
            ? "running"
            : x.ready.has(t.id)
              ? "ready"
              : "waiting";
  const tasks: BoardTask[] = x.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    risk: t.risk,
    status: t.status ?? "todo",
    state: stateOf(t),
    dependsOn: t.dependsOn,
    ...(t.issue ? { issue: { number: t.issue.number, url: t.issue.url } } : {}),
    ...(inReview.has(t.id) ? { pullRequest: inReview.get(t.id)! } : {}),
  }));
  const counts = { done: 0, dropped: 0, "in-review": 0, running: 0, ready: 0, waiting: 0 } as Record<TaskState, number>;
  for (const t of tasks) counts[t.state]++;
  const candidates = [...running, ...tasks.filter((t) => t.state === "ready").map((t) => ({ id: t.id, files: plannedFiles(x.tasks.find((p) => p.id === t.id)!) }))];
  return { store: x.store, tasks, counts, overlaps: overlappingPairs(candidates), pathGaps: x.pathGaps ?? [], synced: x.synced ?? [] };
}

const MARKS: Record<TaskState, string> = { done: "✔", dropped: "✗", "in-review": "◐", running: "▶", ready: "▶", waiting: "·" };

/** The board as the terminal shows it. */
export function boardText(b: TaskBoard, describe: (o: Overlap) => string): string {
  const lines = b.tasks.map(
    (t) => `${MARKS[t.state]} ${t.id} [${t.risk}] ${t.title}  ← ${t.dependsOn.join(", ") || "—"}${t.pullRequest ? `  🔀 ${t.pullRequest}` : ""}`,
  );
  const running = new Set(b.tasks.filter((t) => t.state === "running").map((t) => t.id));
  const label = (id: string) => (running.has(id) ? `${id} (in flight)` : id);
  if (b.overlaps.length) {
    lines.push(
      `\n⚠ Tasks in flight or ready that change the same files (${b.overlaps.length}); deliver each pair one after the other, or the second merge conflicts:`,
      ...b.overlaps.map((o) => `  ${describe({ ...o, id: label(o.id), other: label(o.other) })}`),
    );
  }
  if (b.pathGaps.length) lines.push(`\n⚠ Paths that don't fit the repo (${b.pathGaps.length}); correct them before you deliver:`, ...b.pathGaps.map((g) => `  ${g}`));
  return lines.join("\n");
}
