/**
 * The plugin's jobs, protocol version 1. A job is one engine command that the
 * dashboard started: a delivery, whose job id is the engine's run id, or a
 * check of the repo's base, or the setup of a repo the engine doesn't know
 * yet. The engine does the work in a detached process
 * group and writes its own event log; this file starts those processes, turns
 * the engine's events into the protocol's, answers gates through
 * `flows resume --answer` and stops a job on cancel.
 *
 * Each job keeps `job.json` and the command's output in
 * `runs/dashboard-jobs/<job id>/`. A delivery's events stay in its run folder,
 * where `flows runs`, `flows resume` and the terminal see the same run.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_ROOT, loadConfig, newRunId, type GateRequest } from "@flows/core";
import { diagnose, draftConfig } from "@flows/delivery";
import { eventLog, readEvents, type RunEvent } from "@flows/cli/src/events";
import { findRun, saveRun } from "@flows/cli/src/runs";

/** The protocol's job id pattern, from repo-dashboard's `run.schema.json`. */
export const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OPTION_ID = /^[a-z0-9][a-z0-9-]*$/;
/** Gate choices that throw work away, so the app asks you to confirm them. The CLI asks for the same ones. */
const DISCARDS = new Set(["discard", "reject", "abort"]);
/** Gate choices that need notes. The CLI insists on the same ones. */
const NEEDS_NOTES = new Set(["revise", "adjust", "resolve"]);
/** Choices that only make sense in the terminal. */
const TERMINAL_ONLY = new Set(["back", "pause"]);

export type JobKind = "deliver" | "checks" | "setup";
export type JobRecord = {
  jobId: string;
  kind: JobKind;
  repo: string;
  /** The folder whose `events.jsonl` holds the job's events. */
  eventsDir: string;
  /** The detached process group doing the work now. */
  pgid?: number;
  /** The engine seq of the last decision answered, so a resume that dies before it logs anything counts as stopped. */
  answeredSeq?: number;
  startedAt: string;
  /** A setup job's drafted `.flows.yaml` and where it goes, kept so the answer writes exactly what the decision showed. */
  draft?: { file: string; text: string };
};

export type ProtocolEvent = { seq: number; time: string; jobId: string } & (
  | { kind: "progress"; phase: string; fraction?: number }
  | { kind: "log"; line: string }
  | { kind: "decision"; decision: Decision }
  | { kind: "done"; outcome: "done" | "failed" | "cancelled"; summary: string }
);
export type Decision = {
  type: "decision";
  id: string;
  title: string;
  summary: string;
  options: { id: string; label: string }[];
  discards?: string[];
  requiresNotes?: string[];
  jobName?: string;
};

export const jobsRoot = () => join(ENGINE_ROOT, "runs", "dashboard-jobs");
const jobDir = (jobId: string) => join(jobsRoot(), jobId);

/** Every job the plugin started, newest first. */
export function allJobs(): JobRecord[] {
  if (!existsSync(jobsRoot())) return [];
  return readdirSync(jobsRoot())
    .flatMap((id) => {
      const job = openJob(id);
      return job ? [job] : [];
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The gate a job waits at and nobody has answered yet, if any. */
export function openDecision(job: JobRecord): Decision | undefined {
  const last = readEvents(job.eventsDir).at(-1);
  return last?.kind === "decision" && last.seq > (job.answeredSeq ?? 0) ? toDecision(last.request, jobName(job)) : undefined;
}

/** The name a job's decisions carry: a delivery's task. */
export const jobName = (job: JobRecord) => (job.kind === "deliver" ? job.jobId.match(/-deliver-(.+)$/)?.[1] : job.kind === "setup" ? "Set up flows" : undefined);

/** Whether the engine knows the repo: it has a `.flows.yaml` at its root. */
export const isSetUp = (repo: string) => existsSync(join(repo, ".flows.yaml"));

/** Reads a job's record, or undefined for an id the plugin never started. */
export function loadJob(jobId: string): JobRecord | undefined {
  if (!JOB_ID.test(jobId)) return undefined;
  const file = join(jobDir(jobId), "job.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as JobRecord) : undefined;
}

function saveJob(job: JobRecord): void {
  mkdirSync(jobDir(job.jobId), { recursive: true });
  writeFileSync(join(jobDir(job.jobId), "job.json"), `${JSON.stringify(job, null, 2)}\n`);
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/-/g, " ");

/** A gate as a protocol decision. Its id is the gate's name, and the terminal-only choices drop out. */
export function toDecision(request: GateRequest, jobName?: string): Decision {
  const ids = request.options.filter((o) => !TERMINAL_ONLY.has(o) && OPTION_ID.test(o));
  const discards = ids.filter((o) => DISCARDS.has(o));
  const requiresNotes = ids.filter((o) => NEEDS_NOTES.has(o));
  const title = request.title.trim() || capital(request.gate);
  return {
    type: "decision",
    id: OPTION_ID.test(request.gate) ? request.gate : "gate",
    title,
    summary: request.summary.trim() || title,
    options: ids.map((id) => ({ id, label: capital(id) })),
    ...(discards.length ? { discards } : {}),
    ...(requiresNotes.length ? { requiresNotes } : {}),
    ...(jobName ? { jobName } : {}),
  };
}

/** An engine outcome as one of the protocol's three. A merge, a pull request and a finished plan are all done. */
export function outcomeOf(outcome: string): "done" | "failed" | "cancelled" {
  if (outcome === "cancelled") return "cancelled";
  return ["merged", "pr-opened", "done", "emitted"].includes(outcome) ? "done" : "failed";
}

const NODE_LINE = /^\s*[✓✗]\s+(?:delivery|planning|review)\.(\w+)/;
const PHASES: Record<string, string> = {
  plan: "Planning",
  approvePlan: "Plan approved",
  implement: "Implementing",
  checks: "Running the checks",
  review: "Reviewing",
  walkthrough: "Writing the walkthrough",
  approveMerge: "Merging",
};

/**
 * The engine's events as protocol events. Engine event n becomes protocol
 * seq 2n, and a progress event that one of its node lines implies becomes
 * 2n + 1, so every number is stable across calls and resumes.
 */
export function toProtocol(events: RunEvent[], jobId: string, jobName?: string): ProtocolEvent[] {
  const out: ProtocolEvent[] = [];
  for (const e of events) {
    const base = { seq: e.seq * 2, time: e.at, jobId };
    if (e.kind === "log") {
      const line = e.line.replace(/\r?\n/g, " ");
      out.push({ ...base, kind: "log", line });
      const node = line.match(NODE_LINE)?.[1];
      if (node && PHASES[node]) out.push({ ...base, seq: base.seq + 1, kind: "progress", phase: PHASES[node] });
    } else if (e.kind === "decision") out.push({ ...base, kind: "decision", decision: toDecision(e.request, jobName) });
    else if (e.kind === "done") out.push({ ...base, kind: "done", outcome: outcomeOf(e.outcome), summary: e.outcome === "cancelled" || e.outcome === "done" ? (e.summary ?? capital(e.outcome)) : [e.outcome, e.summary].filter(Boolean).join(", ") });
    else out.push({ ...base, kind: "done", outcome: "failed", summary: e.error });
  }
  return out;
}

/** True while any process of the group is alive. */
function groupAlive(pgid: number | undefined): boolean {
  if (!pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

const finished = (e: RunEvent | undefined) => e?.kind === "done" || e?.kind === "failed";

/** The last non-empty lines of the job's output, for a failure the engine had no chance to log. */
function outputTail(jobId: string): string {
  const file = join(jobDir(jobId), "output.log");
  if (!existsSync(file)) return "no output";
  const lines = readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(-3).join(" / ").slice(0, 400) || "no output";
}

/**
 * A job's protocol events after `after`. A job whose processes are gone
 * without a final event, and that isn't waiting at an unanswered gate,
 * stopped: the plugin logs that once, with the output's last lines.
 */
export function jobEvents(job: JobRecord, after: number, jobName?: string): ProtocolEvent[] {
  let events = readEvents(job.eventsDir);
  const last = events.at(-1);
  const waiting = last?.kind === "decision" && last.seq > (job.answeredSeq ?? 0);
  if (!finished(last) && !waiting && !groupAlive(job.pgid)) {
    mkdirSync(job.eventsDir, { recursive: true });
    eventLog(job.eventsDir).failed(`The job stopped without finishing: ${outputTail(job.jobId)}`);
    events = readEvents(job.eventsDir);
  }
  return toProtocol(events, job.jobId, jobName).filter((e) => e.seq > after);
}

/** Starts an engine command in its own process group, with its output in the job's folder. Returns the group id. */
function startDetached(jobId: string, args: string[], env: NodeJS.ProcessEnv = {}): number {
  mkdirSync(jobDir(jobId), { recursive: true });
  const out = openSync(join(jobDir(jobId), "output.log"), "a");
  const tsx = join(ENGINE_ROOT, "node_modules", ".bin", "tsx");
  const child = spawn(tsx, [join(ENGINE_ROOT, "packages", "cli", "src", "index.ts"), ...args], {
    cwd: ENGINE_ROOT,
    detached: true,
    // No input: a gate pauses the run, and the job waits at its decision.
    stdio: ["ignore", out, out],
    env: { ...process.env, ...env },
  });
  child.unref();
  closeSync(out);
  if (!child.pid) throw new Error("couldn't start the engine");
  return child.pid;
}

export type StartInput = { task?: string; finish?: string };

/** Starts a delivery of one task. The job id is the run's id, so the terminal and the dashboard share the run. */
export function startDelivery(repo: string, input: StartInput, claudeCode: boolean): JobRecord {
  const task = input.task?.trim();
  if (!task || !/^[A-Za-z][A-Za-z0-9-]{0,30}$/.test(task)) throw new Error(`Give a task id, such as T-012${task ? `, not ${task}` : ""}.`);
  if (input.finish !== undefined && input.finish !== "merge" && input.finish !== "pr") throw new Error(`Finish takes merge or pr, not ${input.finish}.`);
  const jobId = newRunId(`deliver-${task}`);
  const args = ["deliver", "--repo", repo, "--task", task, "--run-id", jobId, ...(input.finish ? ["--finish", input.finish] : []), ...(claudeCode ? ["--claude-code"] : []), ...(process.env.FLOWS_DASHBOARD_OFFLINE === "1" ? ["--offline"] : [])];
  const pgid = startDetached(jobId, args);
  // The engine creates the run folder; until it does, its events are empty.
  const job: JobRecord = { jobId, kind: "deliver", repo, eventsDir: "", pgid, startedAt: new Date().toISOString() };
  return withRunFolder(job);
}

/** Fills in a delivery's run folder once the engine has made it. */
function withRunFolder(job: JobRecord): JobRecord {
  if (job.kind !== "deliver" || job.eventsDir) {
    saveJob(job);
    return job;
  }
  const run = findRun(job.jobId);
  const filled = { ...job, eventsDir: run ? join(ENGINE_ROOT, "runs", run.project, job.jobId) : join(jobDir(job.jobId), "pending") };
  if (run) saveJob(filled);
  else saveJob(job);
  return filled;
}

/** Reads a job and, for a delivery, finds its run folder when the record doesn't have it yet. */
export function openJob(jobId: string): JobRecord | undefined {
  const job = loadJob(jobId);
  return job ? withRunFolder(job) : undefined;
}

/** Starts `flows doctor --run-checks`, the repo's checks on its base, with each output line as an event. */
export function startChecks(repo: string): JobRecord {
  const jobId = newRunId("checks");
  const job: JobRecord = { jobId, kind: "checks", repo, eventsDir: jobDir(jobId), startedAt: new Date().toISOString() };
  saveJob(job);
  // The plugin itself turns the doctor's output into events, in the same process group.
  const self = join(ENGINE_ROOT, "packages", "dashboard-plugin", "src", "plugin.ts");
  const tsx = join(ENGINE_ROOT, "node_modules", ".bin", "tsx");
  mkdirSync(jobDir(jobId), { recursive: true });
  const out = openSync(join(jobDir(jobId), "output.log"), "a");
  const child = spawn(tsx, [self, "_work", jobId], { cwd: ENGINE_ROOT, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  closeSync(out);
  const started = { ...job, pgid: child.pid };
  saveJob(started);
  return started;
}

/** The `_work` verb: runs the checks job's command and logs its lines, then how it ended. */
export async function workChecks(jobId: string): Promise<void> {
  const job = loadJob(jobId);
  if (!job || job.kind !== "checks") throw new Error(`No checks job ${jobId}.`);
  const log = eventLog(job.eventsDir);
  log.log(`flows doctor --run-checks in ${job.repo}`);
  const tsx = join(ENGINE_ROOT, "node_modules", ".bin", "tsx");
  const child = spawn(tsx, [join(ENGINE_ROOT, "packages", "cli", "src", "index.ts"), "doctor", "--repo", job.repo, "--run-checks"], { cwd: ENGINE_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let rest = "";
  const lines: string[] = [];
  const take = (chunk: Buffer) => {
    const text = rest + chunk.toString("utf8");
    const parts = text.split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) if (line.trim()) (lines.push(line.trim()), log.log(line));
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const code = await new Promise<number>((done) => child.on("close", (c) => done(c ?? 1)));
  if (rest.trim()) (lines.push(rest.trim()), log.log(rest));
  if (code === 0) log.done("done", lines.at(-1) ?? "The checks ran.");
  else log.failed(lines.at(-1)?.slice(0, 400) ?? `flows doctor exited with ${code}`);
}

/**
 * Drafts a `.flows.yaml` the way `flows doctor --fix config` does and waits
 * at a decision that shows it. Nothing is written until the answer is Write.
 * The draft takes a second or two, so it runs inside the `run` call.
 */
export function startSetup(repo: string): JobRecord {
  if (isSetUp(repo)) throw new Error(`${repo} already has a .flows.yaml.`);
  const jobId = newRunId("setup");
  const config = loadConfig(repo);
  const report = diagnose(config, config.delivery.base ?? "main");
  const draft = draftConfig(undefined, config, report.detected, report.suggestedBase);
  const job: JobRecord = { jobId, kind: "setup", repo, eventsDir: jobDir(jobId), startedAt: new Date().toISOString(), draft: { file: join(config.artifactsDir, ".flows.yaml"), text: draft.text } };
  mkdirSync(job.eventsDir, { recursive: true });
  saveJob(job);
  const log = eventLog(job.eventsDir);
  log.log(`Detected: ${report.detected.ecosystems.join(", ") || "no ecosystem the doctor recognises"}`);
  if (report.detected.checks.length) log.log(`Suggested checks: ${report.detected.checks.join(", ")}`);
  log.decision({
    gate: "write-config",
    title: "Write .flows.yaml?",
    summary: `The doctor drafted this config for the repo from what it found. Write puts it at the repo root and changes nothing else; review its checks after.\n\n\`\`\`yaml\n${draft.text.trimEnd()}\n\`\`\``,
    options: ["write", "skip"],
  });
  return job;
}

/** A setup job's answer: Write saves the draft it showed, Skip ends with nothing written. */
function answerSetup(job: JobRecord, choice: string): JobRecord {
  const log = eventLog(job.eventsDir);
  if (choice === "write") {
    if (isSetUp(job.repo)) log.failed("A .flows.yaml appeared since the draft, so nothing was written.");
    else {
      writeFileSync(job.draft!.file, job.draft!.text);
      log.done("done", "Wrote .flows.yaml. Review its checks, then use Run the checks.");
    }
  } else log.done("done", "Skipped. Nothing was written.");
  return job;
}

/**
 * Answers the gate a delivery waits at, through `flows resume --answer`,
 * which carries the run on to its next gate or its end. Refuses an answer to
 * any decision but the open one, or a choice it doesn't offer.
 */
export function answerJob(job: JobRecord, decisionId: string, choice: string, notes: string | undefined): JobRecord {
  if (job.kind === "checks") throw new Error(`Job ${job.jobId} asks no questions.`);
  const events = readEvents(job.eventsDir);
  const last = events.at(-1);
  if (last?.kind !== "decision" || last.seq <= (job.answeredSeq ?? 0) || groupAlive(job.pgid)) throw new Error(`Job ${job.jobId} isn't waiting for an answer.`);
  const open = toDecision(last.request);
  if (open.id !== decisionId) throw new Error(`Job ${job.jobId} waits at ${open.id}, not ${decisionId}.`);
  if (!open.options.some((o) => o.id === choice)) throw new Error(`${open.id} takes ${open.options.map((o) => o.id).join(", ")}, not ${choice}.`);
  if (NEEDS_NOTES.has(choice) && !notes?.trim()) throw new Error(`${choice} needs notes.`);
  if (job.kind === "setup") return answerSetup({ ...job, answeredSeq: last.seq }, choice);
  // The run keeps the options it started with, its models among them.
  const pgid = startDetached(job.jobId, ["resume", job.jobId, "--answer", choice, ...(notes?.trim() ? ["--notes", notes] : [])]);
  const answered = { ...job, pgid, answeredSeq: last.seq };
  saveJob(answered);
  return answered;
}

/**
 * Stops a job. A running one gets SIGTERM for its whole process group, and
 * both kinds end with a `cancelled` event. A delivery keeps its worktree and
 * branch, and leaves `flows runs`, since nothing waits for it any more.
 */
export function cancelJob(job: JobRecord): "cancelled" {
  const events = readEvents(job.eventsDir);
  if (finished(events.at(-1))) return "cancelled";
  if (groupAlive(job.pgid)) {
    try {
      process.kill(-job.pgid!, "SIGTERM");
    } catch {
      // Gone between the check and the signal.
    }
  }
  const run = job.kind === "deliver" ? findRun(job.jobId) : undefined;
  const kept = run ? ` The work stays on branch flows/${String(run.args.task ?? "")}, and flows resume ${job.jobId} picks the run up again.` : "";
  eventLog(job.eventsDir).done("cancelled", `Cancelled from the dashboard.${kept}`);
  if (run) {
    const { updatedAt: _u, ...record } = run;
    saveRun(job.eventsDir, { ...record, status: "done" });
  }
  return "cancelled";
}
