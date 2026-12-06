/**
 * Run records: `run.json` in each run folder holds what `flows resume` needs
 * to rebuild a run, and what `flows runs` lists.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_ROOT, type GateRequest } from "@flows/core";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

export type RunRecord = {
  runId: string;
  project: string;
  command: string;
  /** Parsed CLI arguments, with `here` to resolve relative paths the same way. */
  args: Record<string, unknown>;
  here: string;
  status: "running" | "paused" | "done";
  /** The gate a paused run waits at. */
  gate?: string;
  /** What that gate asks, so a front end can show it without the checkpoint. */
  request?: GateRequest;
  /** Model spend so far, at the pause. */
  spentUsd?: number;
  /** The process running it, while `status` is running. */
  pid?: number;
  gateStack?: { configurable?: Record<string, unknown> }[];
  updatedAt: string;
};

const RUNS = join(ENGINE_ROOT, "runs");

/** Every gated run's checkpoints, in one file under the git-ignored runs folder. */
export const checkpointer = () => SqliteSaver.fromConnString(join(RUNS, "checkpoints.db"));

export function saveRun(dir: string, record: Omit<RunRecord, "updatedAt">): void {
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2));
}

export function findRun(runId: string): RunRecord | undefined {
  if (!existsSync(RUNS)) return undefined;
  for (const project of readdirSync(RUNS)) {
    const file = join(RUNS, project, runId, "run.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  }
  return undefined;
}

/** Runs that can be resumed, newest first. */
export function openRuns(project?: string): RunRecord[] {
  if (!existsSync(RUNS)) return [];
  // runs/ also holds files such as checkpoints.db; only folders are projects.
  const projects = project ? [project] : readdirSync(RUNS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  return projects
    .flatMap((p) => {
      const dir = join(RUNS, p);
      if (!existsSync(dir)) return [];
      if (!statSync(dir).isDirectory()) return [];
      return readdirSync(dir).map((id) => join(dir, id, "run.json")).filter(existsSync);
    })
    .map((file) => JSON.parse(readFileSync(file, "utf8")) as RunRecord)
    .filter((r) => r.status !== "done")
    .sort((a, b) => b.runId.localeCompare(a.runId));
}

/** True when a process with this id exists. */
function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM: it exists, but belongs to someone else.
    return e?.code === "EPERM";
  }
}

/**
 * One open run for `flows runs --json`. A run marked running whose process
 * is gone stopped between gates, such as on a crash; `flows resume` carries
 * it on from its last checkpoint.
 */
export type RunSummary = {
  runId: string;
  project: string;
  command: string;
  task?: string;
  /** paused: waits at `gate`. running: its process is working. stopped: marked running, but its process is gone. */
  state: "running" | "paused" | "stopped";
  gate?: Partial<GateRequest> & { gate: string };
  spentUsd?: number;
  updatedAt: string;
  /** The run's event log, for `readEvents`. */
  events: string;
};

export function runSummary(r: RunRecord): RunSummary {
  const task = typeof r.args.task === "string" ? r.args.task : typeof r.args.id === "string" ? r.args.id : undefined;
  const state: RunSummary["state"] = r.status === "running" ? (alive(r.pid) ? "running" : "stopped") : "paused";
  return {
    runId: r.runId,
    project: r.project,
    command: r.command,
    ...(task ? { task } : {}),
    state,
    ...(r.request ? { gate: r.request } : r.gate ? { gate: { gate: r.gate } } : {}),
    ...(r.spentUsd !== undefined ? { spentUsd: Math.round(r.spentUsd * 100) / 100 } : {}),
    updatedAt: r.updatedAt,
    events: join(RUNS, r.project, r.runId, "events.jsonl"),
  };
}
