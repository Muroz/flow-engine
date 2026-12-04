#!/usr/bin/env -S npx tsx
/**
 * flows — run a flow against a project.
 *
 *   flows review  --repo <dir> [--diff-file f | --base main --head HEAD] [--task T-002]
 *   flows deliver --repo <dir> --task T-002 [--diff-file f] [--base main]
 *   flows plan    --repo <dir> --brief brief.md [--write]
 *   flows plan    --repo <dir> --amend feedback.md [--include-follow-ups] [--write]
 *   flows tasks   --repo <dir> [--done T-001,T-002] [--sync]     task DAG, with paths that don't fit the repo
 *   flows explain --repo <dir> --task T-002 [--diff-file f | --base main --head HEAD]
 *   flows adrs    --repo <dir>            ADR statuses and links, with broken links
 *   flows runs    [--repo <dir>]          paused runs
 *   flows resume  <run id>                pick a paused run up at its gate
 *
 * Common: [--artifacts <dir>] (shadow workspace) [--offline] [--claude-code] (every model on local Claude Code)
 *         [--yes] (auto-approve gates)
 *
 * Relative paths resolve against the directory you ran the command from, even
 * through `pnpm --dir <engine> flows …` (pnpm sets INIT_CWD to that directory).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPlanningRows, loadRows, reportText, taskText } from "./report";
import { parseArgs } from "node:util";
import {
  allAdrs,
  categoryWarnings,
  checkAdrs,
  describeRelation,
  createDeps,
  ENGINE_ROOT,
  findTask,
  loadConfig,
  loadDiff,
  loadJournal,
  loadTasks,
  newRunId,
  planPathGaps,
  setTaskStatusText,
  tasksPath,
  readyTasks,
  repoFiles,
  runDir,
  setUsageLog,
  totalCost,
  writeRunFile,
  type DiffSource,
} from "@flows/core";
import {
  buildDeliveryGraph,
  describeOverlap,
  inFlight,
  overlappingPairs,
  overlapsWith,
  plannedFiles,
  registerDeliveryMocks,
  unmetDependencies,
  worktreeDiff,
  worktreePath,
  writeWalkthrough,
  type DeliveryState,
} from "@flows/delivery";
import { buildAmendGraph, buildPlanningGraph, registerPlanningMocks, type AmendState, type PlanningState } from "@flows/planning";
import { buildReviewGraph, registerReviewMocks, type ReviewState } from "@flows/review";
import { drive, runWithProgress, type DriveResult } from "./drive";
import { checkpointer, findRun, openRuns, saveRun, type RunRecord } from "./runs";

// Load .env from the engine root if present (Node ≥ 20.12).
const envFile = resolve(ENGINE_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile?.(envFile);

const { positionals, values: args } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    artifacts: { type: "string" },
    "diff-file": { type: "string" },
    base: { type: "string", default: "main" },
    head: { type: "string", default: "HEAD" },
    task: { type: "string" },
    brief: { type: "string" },
    done: { type: "string" },
    since: { type: "string" },
    json: { type: "boolean", default: false },
    amend: { type: "string" },
    "include-follow-ups": { type: "boolean", default: false },
    sync: { type: "boolean", default: false },
    write: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    "claude-code": { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  },
});

let command = positionals[0];
let here = process.env.INIT_CWD ?? process.cwd();
let resumed: RunRecord | undefined;

if (command === "runs") {
  const project = args.repo ? loadConfig(resolve(here, args.repo), args.artifacts && resolve(here, args.artifacts)).project : undefined;
  const runs = openRuns(project);
  if (!runs.length) console.log("No paused runs.");
  for (const r of runs) console.log(`${r.runId}  ${r.project}  ${r.status}${r.gate ? ` at ${r.gate}` : ""}`);
  process.exit(0);
}

if (command === "resume") {
  resumed = positionals[1] ? findRun(positionals[1]) : undefined;
  if (!resumed) {
    console.error(`usage: flows resume <run id>. ${positionals[1] ? `No run ${positionals[1]} under runs/.` : "flows runs lists paused runs."}`);
    process.exit(1);
  }
  Object.assign(args, resumed.args);
  command = resumed.command;
  here = resumed.here;
}

if (!command || !args.repo) {
  console.error("usage: flows <review|deliver|plan|tasks|adrs|explain|report|runs|resume> --repo <dir> [options]  (see packages/cli/src/index.ts)");
  process.exit(1);
}

const abs = (p: string | undefined) => (p === undefined ? undefined : resolve(here, p));
const config = loadConfig(abs(args.repo)!, abs(args.artifacts));

if (command === "report") {
  // No models needed: one row per delivery run, from the run folders.
  const rows = loadRows(join(ENGINE_ROOT, "runs", config.project), { since: args.since, task: args.task });
  const text = args.json
    ? JSON.stringify({ deliveries: rows, planning: args.task ? [] : loadPlanningRows(join(ENGINE_ROOT, "runs", config.project), args.since) }, null, 2)
    : args.task
      ? rows.length
        ? rows.map(taskText).join("\n\n")
        : `No delivery run for ${args.task}.`
      : reportText(rows);
  // Exit only once stdout has taken it all: into a pipe, an early exit cuts the JSON at 64 KB.
  await new Promise<void>((done) => process.stdout.write(`${text}\n`, () => done()));
  process.exit(0);
}

if (command === "adrs") {
  // No models needed: list the ADRs, check each against the template and
  // check that every link is recorded on both sides with the same clauses.
  const adrs = allAdrs(config);
  for (const a of adrs) {
    const links = a.relations.map((r) => describeRelation(r).replace(/^\w/, (c) => c.toLowerCase())).join(", ");
    console.log(`${a.id} [${a.status}${a.date ? `, ${a.date}` : ""}] ${a.title} (${a.clauses.length} clause${a.clauses.length === 1 ? "" : "s"})${links ? `  · ${links}` : ""}`);
  }
  const problems = checkAdrs(adrs);
  if (problems.length) {
    console.log(`\n${problems.length} problem(s):`);
    for (const p of problems) console.log(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`\n${adrs.length} ADRs, all in the template's format, links consistent.`);
  process.exit(0);
}

if (command === "tasks") {
  // No models needed: just show the task DAG and what's ready to pick up.
  if (args.sync) {
    // Marks done every task the journal shows as merged, for plans written before tasks had a status.
    const file = tasksPath(config);
    const marked = new Set(loadTasks(config).filter((t) => t.status === "done").map((t) => t.id));
    const missing = loadJournal(config).map((j) => j.taskId).filter((id, i, all) => all.indexOf(id) === i && !marked.has(id));
    let text = readFileSync(file, "utf8");
    for (const id of missing) text = setTaskStatusText(text, id, "done");
    writeFileSync(file, text);
    console.log(missing.length ? `Marked done from the journal: ${missing.join(", ")}\n` : "Every merged task is already marked done.\n");
  }
  const done = new Set((args.done ?? "").split(",").filter(Boolean));
  const all = loadTasks(config);
  const ready = new Set(readyTasks(all, done).map((t) => t.id));
  const mark = (t: (typeof all)[number]) => (t.status === "done" || done.has(t.id) ? "✔" : t.status === "dropped" ? "✗" : ready.has(t.id) ? "▶" : "·");
  for (const t of all) console.log(`${mark(t)} ${t.id} [${t.risk}] ${t.title}  ← ${t.dependsOn.join(", ") || "—"}`);
  // Tasks in flight or ready that change the same files conflict at the second merge.
  const running = inFlight(config.project, all, args.base!);
  const runningIds = new Set(running.map((r) => r.id));
  const candidates = [...running, ...all.filter((t) => ready.has(t.id) && !runningIds.has(t.id) && !done.has(t.id)).map((t) => ({ id: t.id, files: plannedFiles(t) }))];
  const pairs = overlappingPairs(candidates);
  if (pairs.length) {
    const label = (id: string) => (runningIds.has(id) ? `${id} (in flight)` : id);
    console.log(
      `\n⚠ Tasks in flight or ready that change the same files (${pairs.length}); deliver each pair one after the other, or the second merge conflicts:\n` +
        pairs.map((o) => `  ${describeOverlap({ ...o, id: label(o.id), other: label(o.other) })}`).join("\n"),
    );
  }
  // A task that names a wrong path can't pass review; deliver stops at the plan gate for it.
  const gaps = planPathGaps(all, repoFiles(config.repoDir));
  if (gaps.length) console.log(`\n⚠ Paths that don't fit the repo (${gaps.length}); correct them before you deliver:\n${gaps.map((g) => `  ${g}`).join("\n")}`);
  process.exit(gaps.length ? 1 : 0);
}

const deps = createDeps(config, { offline: args.offline, claudeCode: args["claude-code"] });
registerReviewMocks(deps);
registerDeliveryMocks(deps);
registerPlanningMocks(deps);

const diffSource: DiffSource = args["diff-file"] ? { diffFile: abs(args["diff-file"])! } : { base: args.base!, head: args.head! };
const task = args.task ? findTask(config, args.task) : undefined;
if (args.task && !task) {
  console.error(`Task ${args.task} not found in ${config.artifactsDir}/plan/tasks.yaml`);
  process.exit(1);
}
if (command === "deliver" && !resumed && task && task.status !== "todo") {
  console.error(`${task.id} is ${task.status} in plan/tasks.yaml, so there is nothing to deliver.`);
  process.exit(1);
}

const models = deps.offline ? " · OFFLINE (mocks)" : ` · models ${deps.backends.join("+") || "none"}`;
console.log(`▶ ${resumed ? "resume " : ""}${command} · project ${config.project} · judge ${deps.judge.name}${models}\n`);
for (const warning of categoryWarnings(config.review.categories)) console.log(`⚠ ${warning}\n`);

/** Runs the review flow with the same progress lines as the gated flows, and returns its final state. */
function streamReview(input: unknown): Promise<unknown> {
  const graph = buildReviewGraph(deps);
  return runWithProgress({ stream: (i, c) => graph.stream(i, c) }, input, {}, (line) => console.log(line));
}

/**
 * Runs a gated graph with saved checkpoints. Returns the final state, or
 * undefined when you paused, after recording how to resume.
 */
async function runGated<S>(graph: Parameters<typeof drive>[0], input: unknown, runId: string): Promise<S | undefined> {
  const dir = runDir(config, runId);
  const record = { runId, project: config.project, command: command!, args, here };
  saveRun(dir, { ...record, status: "running" });
  const result: DriveResult<S> = await drive<S>(graph, resumed ? undefined : input, runId, {
    yes: args.yes!,
    gateStack: resumed?.gateStack,
  });
  if (result.status === "paused") {
    saveRun(dir, { ...record, status: "paused", gate: result.gate.gate, gateStack: result.gateStack });
    console.log(`\n⏸ paused at ${result.gate.gate}. Resume with: flows resume ${runId}`);
    return undefined;
  }
  saveRun(dir, { ...record, status: "done" });
  return result.values;
}

switch (command) {
  case "review": {
    const runId = newRunId("review");
    setUsageLog(join(runDir(config, runId), "usage.jsonl"));
    const label = task ? `${task.id} ${task.title}` : args["diff-file"] ?? `${args.base}...${args.head}`;
    const state = (await streamReview({ input: { diff: loadDiff(config, diffSource), task, label } })) as ReviewState;
    const path = writeRunFile(runDir(config, runId), "review.md", state.report ?? "");
    console.log(state.report);
    console.log(`\n📄 ${path}`);
    process.exitCode = state.verdict === "pass" ? 0 : 2;
    break;
  }

  case "deliver": {
    if (!task) throw new Error("deliver needs --task");
    // An agent working without its dependencies' code has nothing to build on.
    const done = new Set([...loadTasks(config).filter((t) => t.status === "done").map((t) => t.id), ...loadJournal(config).map((j) => j.taskId)]);
    const unmet = resumed || deps.offline ? [] : unmetDependencies(config.repoDir, config.project, task.dependsOn, args.base!, done);
    if (unmet.length) throw new Error(`${task.id} depends on work that isn't in ${args.base} yet:\n${unmet.map((u) => `  - ${u}`).join("\n")}`);
    if (!resumed && !deps.offline) {
      // Not a stop: the tasks may still be worth running together, but each shared file is a likely conflict at the second merge.
      const shared = overlapsWith({ id: task.id, files: plannedFiles(task) }, inFlight(config.project, loadTasks(config), args.base!));
      for (const o of shared) console.log(`⚠ ${describeOverlap(o)}, and ${o.other} is in flight: whichever merges second will conflict. Waiting for ${o.other} to merge avoids it.\n`);
    }
    const runId = resumed?.runId ?? newRunId(`deliver-${task.id}`);
    setUsageLog(join(runDir(config, runId), "usage.jsonl"));
    const graph = buildDeliveryGraph(deps, { checkpointer: checkpointer() });
    const final = await runGated<DeliveryState>(graph, { task, diffSource, base: args.base!, runId }, runId);
    if (!final) break;
    writeRunFile(runDir(config, runId), "state.json", JSON.stringify(final, null, 2));
    if (final.review?.report) writeRunFile(runDir(config, runId), "review.md", final.review.report);
    console.log(`\n■ outcome: ${final.outcome} after ${final.attempts} attempt(s) · cost $${totalCost(final.log).toFixed(4)}`);
    if (final.workdir && existsSync(final.workdir)) console.log(`🌿 branch flows/${task.id} in ${final.workdir}`);
    console.log(`📁 ${runDir(config, runId)}`);
    break;
  }

  case "plan": {
    if (args.amend && args.brief) throw new Error("plan takes --brief or --amend, not both");
    if (args.amend) {
      const runId = resumed?.runId ?? newRunId("amend");
      setUsageLog(join(runDir(config, runId), "usage.jsonl"));
      const graph = buildAmendGraph(deps, {
        outDir: args.write ? config.artifactsDir : resolve(runDir(config, runId), "proposed"),
        detailDir: runDir(config, runId),
        checkpointer: checkpointer(),
      });
      const final = await runGated<AmendState>(graph, { feedbackPath: abs(args.amend)!, includeFollowUps: args["include-follow-ups"]! }, runId);
      if (!final) break;
      const { plan: _plan, ...kept } = final;
      writeRunFile(runDir(config, runId), "state.json", JSON.stringify(kept, null, 2));
      console.log(`\n■ amend ${final.emitted?.length ? "emitted" : "stopped"} · cost $${totalCost(final.log).toFixed(4)}`);
      for (const p of final.emitted ?? []) console.log(`  📄 ${p}`);
      break;
    }
    if (!args.brief) throw new Error("plan needs --brief <file> or --amend <file>");
    const runId = resumed?.runId ?? newRunId("plan");
    setUsageLog(join(runDir(config, runId), "usage.jsonl"));
    const graph = buildPlanningGraph(deps, {
      outDir: args.write ? config.artifactsDir : resolve(runDir(config, runId), "proposed"),
      detailDir: runDir(config, runId),
      checkpointer: checkpointer(),
    });
    const final = await runGated<PlanningState>(graph, { briefPath: abs(args.brief)! }, runId);
    if (!final) break;
    writeRunFile(runDir(config, runId), "state.json", JSON.stringify(final, null, 2));
    console.log(`\n■ planning ${final.emitted?.length ? "emitted" : "stopped"} · cost $${totalCost(final.log).toFixed(4)}`);
    for (const p of final.emitted ?? []) console.log(`  📄 ${p}`);
    break;
  }

  case "explain": {
    if (!task) throw new Error("explain needs --task");
    // Same diff delivery would review: the task's worktree if it has one, otherwise --diff-file or --base...--head.
    const worktree = worktreePath(config.project, task.id);
    const diff =
      !args["diff-file"] && existsSync(worktree) ? worktreeDiff(worktree, args.base!) : loadDiff(config, diffSource);
    const last = lastDelivery(task.id);
    const runId = newRunId(`explain-${task.id}`);
    setUsageLog(join(runDir(config, runId), "usage.jsonl"));
    const { walkthrough, log } = await writeWalkthrough(deps, { task, diff, runId, plan: last?.plan, review: last?.review, checks: last?.checks?.results });
    console.log(readFileSync(walkthrough.path, "utf8"));
    console.log(`\n📄 ${walkthrough.path} · cost $${(log.costUsd ?? 0).toFixed(4)}`);
    break;
  }

  default:
    console.error(`unknown command: ${command}`);
    process.exit(1);
}

/** Plan and review from the task's latest delivery run, skipping offline runs, so a walkthrough can use them. */
function lastDelivery(taskId: string): Pick<DeliveryState, "plan" | "review" | "checks"> | undefined {
  const root = resolve(ENGINE_ROOT, "runs", config.project);
  if (!existsSync(root)) return undefined;
  const states = readdirSync(root)
    .filter((d) => d.endsWith(`-deliver-${taskId}`) && existsSync(resolve(root, d, "state.json")))
    .sort()
    .reverse()
    .map((d) => JSON.parse(readFileSync(resolve(root, d, "state.json"), "utf8")) as DeliveryState);
  return states.find((s) => !s.log.some((e) => e.model?.startsWith("mock:")));
}
