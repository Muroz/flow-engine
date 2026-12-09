#!/usr/bin/env -S npx tsx
/**
 * flows — run a flow against a project.
 *
 *   flows review  --repo <dir> [--diff-file f | --base main --head HEAD] [--task T-002]
 *   flows deliver --repo <dir> --task T-002 [--diff-file f] [--base main] [--shape] [--finish merge|pr] [--run-id <id>]
 *   flows deliver --repo <dir> --describe "text" | --issue 123 [--id WEB-12] [--shape] [--finish merge|pr]   ad hoc work, shaped first
 *   flows plan    --repo <dir> --brief brief.md [--write]
 *   flows plan    --repo <dir> --amend feedback.md [--include-follow-ups] [--write]
 *   flows doctor  --repo <dir> [--quiet] [--json] [--run-checks] [--fix config|standards|adrs|layout] [--dry-run]   what the repo needs, read-only unless --fix
 *   flows tasks   --repo <dir> [--done T-001,T-002] [--sync] [--publish tasks.yaml] [--json]     task DAG, with paths that don't fit the repo
 *   flows explain --repo <dir> --task T-002 [--diff-file f | --base main --head HEAD]
 *   flows adrs    --repo <dir>            ADR statuses and links, with broken links
 *   flows runs    [--repo <dir>] [--json]   paused runs, with what each gate asks
 *   flows resume  <run id> [--finish merge|pr] [--answer <choice> [--notes <text>]]   pick a paused run up at its gate
 *   flows experiment --repo <dir> --task T-002 [--styles current,ste] [--base <commit>] [--force] [--diff-file f]   shadow deliveries in each writing style (needs experiments.enabled)
 *   flows report  --repo <dir> --experiment [--json]   compare the styles
 *
 * Common: [--artifacts <dir>] (shadow workspace) [--offline] [--claude-code] (every model on local Claude Code)
 *         [--yes] (auto-approve gates)
 *
 * Relative paths resolve against the directory you ran the command from, even
 * through `pnpm --dir <engine> flows …` (pnpm sets INIT_CWD to that directory).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { loadPlanningRows, loadRows, reportText, taskText } from "./report";
import { experimentText, liveRun, loadExperiments, registerExperimentMocks, runExperiment, sampled, summarizeExperiments } from "./experiment";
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
  refreshTasks,
  saveTasks,
  setTaskStatusText,
  tasksPath,
  readyTasks,
  repoFiles,
  runDir,
  setUsageLog,
  totalCost,
  writeRunFile,
  type DiffSource,
  docPaths,
  experimentsOf,
  TASK_STYLES,
  type TaskStyle,
  generateTaskId,
  taskIdProblem,
} from "@flows/core";
import {
  adHocTask,
  CONVENTION_REVIEWERS,
  CONVENTIONS_PATH,
  conventionsText,
  convertAdrs,
  draftConventions,
  readIssue,
  buildDeliveryGraph,
  diagnose,
  moveLayout,
  boardText,
  openReviews,
  taskBoard,
  pullRequestState,
  draftConfig,
  runBaseChecks,
  formatReport,
  describeOverlap,
  inFlight,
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
import { drive, onceThenPause, runWithProgress, type DriveResult } from "./drive";
import { eventLog } from "./events";
import { checkpointer, findRun, openRuns, runSummary, saveRun, type RunRecord } from "./runs";

// Load .env from the engine root if present (Node ≥ 20.12).
const envFile = resolve(ENGINE_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile?.(envFile);

const { positionals, values: args } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    artifacts: { type: "string" },
    "diff-file": { type: "string" },
    base: { type: "string" },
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
    fix: { type: "string" },
    quiet: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "run-checks": { type: "boolean", default: false },
    describe: { type: "string" },
    issue: { type: "string" },
    id: { type: "string" },
    shape: { type: "boolean", default: false },
    finish: { type: "string" },
    publish: { type: "string" },
    answer: { type: "string" },
    notes: { type: "string" },
    "run-id": { type: "string" },
    experiment: { type: "boolean", default: false },
    styles: { type: "string" },
    force: { type: "boolean", default: false },
  },
});

if (args.finish && args.finish !== "merge" && args.finish !== "pr") {
  console.error(`--finish takes merge or pr, not ${args.finish}.`);
  process.exit(1);
}
const finish = args.finish as "merge" | "pr" | undefined;

let command = positionals[0];
let here = process.env.INIT_CWD ?? process.cwd();
let resumed: RunRecord | undefined;

if (command === "runs") {
  const project = args.repo ? loadConfig(resolve(here, args.repo), args.artifacts && resolve(here, args.artifacts)).project : undefined;
  const runs = openRuns(project);
  if (args.json) {
    // For the repo dashboard's plugin: each open run with the task, what its gate asks and whether its process still runs.
    console.log(JSON.stringify(runs.map(runSummary), null, 2));
    process.exit(0);
  }
  if (!runs.length) console.log("No paused runs.");
  for (const r of runs) console.log(`${r.runId}  ${r.project}  ${r.status}${r.gate ? ` at ${r.gate}` : ""}`);
  process.exit(0);
}

/** `--answer` and `--notes` as typed at resume, before the saved run's options replace the rest. */
const given = { answer: args.answer, notes: args.notes };
if (given.notes !== undefined && given.answer === undefined) {
  console.error("--notes goes with --answer.");
  process.exit(1);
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
  console.error("usage: flows <review|deliver|plan|doctor|tasks|adrs|explain|report|runs|resume> --repo <dir> [options]  (see packages/cli/src/index.ts)");
  process.exit(1);
}

const abs = (p: string | undefined) => (p === undefined ? undefined : resolve(here, p));
const config = loadConfig(abs(args.repo)!, abs(args.artifacts));
/** --base as typed, before the default fills it in. */
const givenBase = args.base;
// --base wins; then the repo's delivery.base; then main.
args.base ??= config.delivery.base ?? "main";

// With task issues, each command starts from what GitHub holds now.
if (config.tasks.store === "github" && !args.offline && ["deliver", "tasks", "plan", "review", "explain", "experiment"].includes(command)) {
  try {
    refreshTasks(config);
  } catch (e: any) {
    console.error(`Can't read the task issues with gh: ${String(e?.stderr ?? e?.message).trim().split("\n")[0]}. Log in with gh auth login, or set tasks.store: file.`);
    process.exit(1);
  }
}

/** With task issues, a plan or amend written with --write goes to the issues, and its task list leaves the repo. */
function publishWritten(): void {
  if (config.tasks.store !== "github") return;
  const file = join(config.artifactsDir, docPaths(config).tasks);
  if (!existsSync(file)) return;
  const changes = saveTasks(config, readFileSync(file, "utf8"));
  rmSync(file);
  console.log(changes.length ? `Task issues:\n${changes.map((c) => `  ${c}`).join("\n")}` : "Task issues already match the plan.");
}

if (command === "report" && args.experiment) {
  // No models needed: the metrics files the shadow deliveries left.
  const exp = experimentsOf(config);
  const summary = summarizeExperiments(loadExperiments(join(ENGINE_ROOT, "runs", config.project)), exp.styles, exp.minTasks);
  const text = args.json ? JSON.stringify(summary, null, 2) : experimentText(summary);
  await new Promise<void>((done) => process.stdout.write(`${text}\n`, () => done()));
  process.exit(0);
}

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

if (command === "doctor") {
  // No models needed: reads the repo and its config, and writes only with --fix.
  const report = diagnose(config, args.base!);
  // Runs the repo's own code, so only when asked, and only when there is a base to run it on.
  if (args["run-checks"] && !report.findings.some((f) => f.id === "git.empty" || f.id === "git.base" || f.id === "git.none")) {
    console.log(`Running ${config.delivery.checks.length} check(s) on ${args.base} in a scratch worktree...`);
    report.findings.push(...(await runBaseChecks(config, args.base!)).findings);
  }
  if (args.fix === "layout") {
    const r = moveLayout(config.artifactsDir, config, !!args["dry-run"]);
    if (!r.moves.length) console.log("Every engine document is already under docs/flow/.");
    else {
      const verb = args["dry-run"] ? "Would move" : "Moved";
      console.log(`${verb} ${r.moves.length} path(s):\n${r.moves.map((m) => `  ${m.from} -> ${m.to}`).join("\n")}`);
      if (r.rewritten.length) console.log(`${args["dry-run"] ? "Would rewrite" : "Rewrote"} references in ${r.rewritten.length} file(s):\n${r.rewritten.map((f) => `  ${f}`).join("\n")}`);
      if (r.config.length) console.log(`.flows.yaml:\n${r.config.map((c) => `  ${c}`).join("\n")}`);
      if (!args["dry-run"]) console.log("Nothing is committed. Run the repo's checks, review with git status and git diff, then commit.");
    }
    process.exit(0);
  }
  if (args.fix === "standards" || args.fix === "adrs") {
    const fixDeps = createDeps(config, { offline: args.offline, claudeCode: args["claude-code"] });
    registerDeliveryMocks(fixDeps);
    const today = new Date().toLocaleDateString("en-CA");
    if (args.fix === "standards") {
      const target = resolve(config.artifactsDir, CONVENTIONS_PATH);
      if (existsSync(target)) {
        console.error(`${target} already exists. Accept, edit or delete its conventions there; delete the file to draft them again.`);
        process.exit(1);
      }
      console.log("Reading the repo for conventions it already keeps...");
      const { conventions, costUsd } = await draftConventions(fixDeps);
      const text = conventionsText(conventions, today);
      if (!conventions.length) console.log("No convention held in two places or more; nothing drafted.");
      else if (args["dry-run"]) console.log(`Would write ${target}:\n\n${text}`);
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
        const file = resolve(config.artifactsDir, ".flows.yaml");
        const doc = YAML.parseDocument(existsSync(file) ? readFileSync(file, "utf8") : "");
        if (!doc.contents) doc.contents = doc.createNode({}) as never;
        if (!doc.hasIn(["standards"])) doc.setIn(["standards"], doc.createNode([]));
        (doc.getIn(["standards"]) as YAML.YAMLSeq).add(doc.createNode({ path: CONVENTIONS_PATH, reviewers: CONVENTION_REVIEWERS }));
        writeFileSync(file, doc.toString());
        console.log(`Drafted ${conventions.length} convention(s) in ${target}, each Status: Proposed, and listed the file under standards in .flows.yaml.`);
        console.log("Reviewers enforce a convention once you change its status to Accepted.");
      }
      console.log(`cost $${(costUsd ?? 0).toFixed(2)}`);
    } else {
      console.log("Rewriting ADRs that aren't in the engine's template...");
      const { converted, costUsd } = await convertAdrs(fixDeps, today);
      if (!converted.length) console.log("No ADR needs converting.");
      const out = args.write ? config.artifactsDir : resolve(ENGINE_ROOT, "runs", config.project, `${newRunId("doctor")}`, "proposed");
      for (const c of converted) writeRunFile(out, c.path, c.text);
      if (converted.length) {
        console.log(
          args.write
            ? `Rewrote ${converted.length} ADR(s) in place: ${converted.map((c) => c.id).join(", ")}. Review them with git diff.`
            : `Wrote ${converted.length} converted ADR(s) to ${out}. Compare with: diff -ru ${config.artifactsDir}/${docPaths(config).adrs} ${out}/${docPaths(config).adrs}\nApply them with --write.`,
        );
      }
      console.log(`cost $${costUsd.toFixed(2)}`);
    }
    process.exit(0);
  }
  if (args.fix) {
    if (args.fix !== "config") {
      console.error(`flows doctor --fix takes config, standards, adrs or layout, not ${args.fix}.`);
      process.exit(1);
    }
    const file = resolve(config.artifactsDir, ".flows.yaml");
    const draft = draftConfig(existsSync(file) ? readFileSync(file, "utf8") : undefined, config, report.detected, report.suggestedBase);
    if (!draft.added.length) console.log(`${file} already has every key the doctor would add.`);
    else if (args["dry-run"]) console.log(`Would add ${draft.added.join(", ")} to ${file}:\n\n${draft.text}`);
    else {
      writeFileSync(file, draft.text);
      console.log(`Added ${draft.added.join(", ")} to ${file}. Review the checks, then run flows doctor again.`);
    }
    process.exit(0);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report, args.quiet));
  process.exit(report.findings.some((f) => f.cost === "blocks") ? 1 : 0);
}

if (command === "tasks" && args.publish) {
  // A proposed task list, such as one from plan or amend without --write, goes to the issues.
  if (config.tasks.store !== "github") {
    console.error("--publish needs tasks.store: github in .flows.yaml.");
    process.exit(1);
  }
  const changes = saveTasks(config, readFileSync(abs(args.publish)!, "utf8"));
  console.log(changes.length ? changes.join("\n") : "Task issues already match the list.");
  process.exit(0);
}

if (command === "tasks") {
  // No models needed: just show the task DAG and what's ready to pick up.
  const synced: string[] = [];
  if (args.sync) {
    // Marks done every task the journal shows as merged, for plans written before tasks had a status.
    const file = tasksPath(config);
    const marked = new Set(loadTasks(config).filter((t) => t.status === "done").map((t) => t.id));
    const missing = loadJournal(config).map((j) => j.taskId).filter((id, i, all) => all.indexOf(id) === i && !marked.has(id));
    let text = existsSync(file) ? readFileSync(file, "utf8") : "tasks:\n";
    for (const id of missing) text = setTaskStatusText(text, id, "done");
    if (missing.length) saveTasks(config, text);
    synced.push(missing.length ? `Marked done from the journal: ${missing.join(", ")}` : "Every merged task is already marked done.");
    // Pull requests the merge gate opened: a merged one marks its task done.
    for (const r of openReviews(config.project, loadTasks(config))) {
      const state = pullRequestState(r.url, config.repoDir);
      if (state === "MERGED") {
        if (existsSync(file)) saveTasks(config, setTaskStatusText(readFileSync(file, "utf8"), r.taskId, "done"));
        synced.push(`${r.taskId}: ${r.url} merged, so marked done`);
      } else if (state === "CLOSED") synced.push(`${r.taskId}: ${r.url} closed without merging; the task stays todo`);
      else if (!state) synced.push(`${r.taskId}: couldn't read ${r.url} with gh`);
    }
  }
  const done = new Set((args.done ?? "").split(",").filter(Boolean));
  const all = loadTasks(config);
  const inReview = new Map(openReviews(config.project, all).map((r) => [r.taskId, r.url]));
  const board = taskBoard({
    tasks: all,
    store: config.tasks.store ?? "file",
    done,
    inReview,
    ready: new Set(readyTasks(all, done).map((t) => t.id)),
    // Tasks in flight or ready that change the same files conflict at the second merge.
    running: inFlight(config.project, all, args.base!),
    // A task that names a wrong path can't pass review; deliver stops at the plan gate for it.
    pathGaps: planPathGaps(all, repoFiles(config.repoDir)),
    synced,
  });
  if (args.json) {
    // For the repo dashboard's plugin: path gaps are data here, not a failure.
    console.log(JSON.stringify(board, null, 2));
    process.exit(0);
  }
  if (synced.length) console.log(`${synced.join("\n")}\n`);
  console.log(boardText(board, describeOverlap));
  process.exit(board.pathGaps.length ? 1 : 0);
}

const deps = createDeps(config, { offline: args.offline, claudeCode: args["claude-code"] });
registerReviewMocks(deps);
registerDeliveryMocks(deps);
registerPlanningMocks(deps);
registerExperimentMocks(deps);

const diffSource: DiffSource = args["diff-file"] ? { diffFile: abs(args["diff-file"])! } : { base: args.base!, head: args.head! };
let task = args.task ? findTask(config, args.task) : undefined;
if (command === "deliver" && (args.describe || args.issue)) {
  if (args.task) {
    console.error("deliver takes --task for a planned task, or --describe / --issue for an ad hoc one, not both. --id names an ad hoc task.");
    process.exit(1);
  }
  // A resumed run already holds its task; only its id is needed here, and it was saved with the run.
  const issue = args.issue && !resumed ? readIssue(args.issue, config.repoDir) : undefined;
  const taken = [...loadTasks(config).map((t) => t.id), ...runTaskIds(config.project)];
  const pattern = config.tasks.idPattern;
  if (args.id && !resumed) {
    const problem = taskIdProblem(args.id, pattern, taken);
    if (problem) {
      console.error(`${problem}. Pass another --id, or leave it out for a generated one.`);
      process.exit(1);
    }
  }
  const id = args.id ?? generateTaskId(pattern, taken);
  if (!args.id) console.log(`No --id given, so this task is ${id}, from tasks.idPattern ${pattern}.`);
  // Saved with the run, so a resume knows the task by the same id.
  args.id = id;
  task = adHocTask(id, args.describe ?? (issue ? "" : `issue ${args.issue}`), issue);
}
if (args.task && !task) {
  console.error(`Task ${args.task} not found in ${tasksPath(config)}`);
  process.exit(1);
}
if (command === "experiment" && !experimentsOf(config).enabled) {
  console.error("Style experiments are off. Set experiments.enabled: true in .flows.yaml to run them; see docs/configuration.md.");
  process.exit(1);
}
if (command === "deliver" && !resumed && task && task.status !== "todo") {
  console.error(`${task.id} is ${task.status} in ${docPaths(config).tasks}, so there is nothing to deliver.`);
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
 * The run id `--run-id` names for a new run, such as the job id the repo
 * dashboard's plugin printed before the run started. It must be a new id that
 * is safe as a folder name.
 */
function givenRunId(): string | undefined {
  const id = args["run-id"];
  if (id === undefined) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new Error(`--run-id takes letters, digits, ".", "_" and "-", at most 64, starting with a letter or digit, not ${id}`);
  if (findRun(id)) throw new Error(`A run ${id} already exists. flows resume ${id} picks it up.`);
  return id;
}

/**
 * Runs a gated graph with saved checkpoints. Returns the final state, or
 * undefined when you paused, after recording how to resume.
 */
async function runGated<S>(graph: Parameters<typeof drive>[0], input: unknown, runId: string): Promise<S | undefined> {
  const dir = runDir(config, runId);
  const { answer: _a, notes: _n, ...kept } = args;
  const record = { runId, project: config.project, command: command!, args: kept, here };
  saveRun(dir, { ...record, status: "running", pid: process.pid });
  const events = eventLog(dir);
  // With --answer, the waiting gate gets that answer and the run pauses at the next one.
  const once = given.answer !== undefined ? onceThenPause({ decision: given.answer, notes: given.notes }) : undefined;
  let result: DriveResult<S>;
  try {
    result = await drive<S>(graph, resumed ? undefined : input, runId, {
      yes: args.yes!,
      gateStack: resumed?.gateStack,
      ...(once ? { answer: once.answer } : {}),
      print: (line) => {
        console.log(line);
        events.log(line);
      },
    });
  } catch (e: any) {
    events.failed(String(e?.message ?? e).split("\n")[0]!);
    throw e;
  }
  if (result.status === "paused") {
    saveRun(dir, { ...record, status: "paused", gate: result.gate.gate, request: result.gate, spentUsd: result.spentUsd, gateStack: result.gateStack });
    events.decision(result.gate, result.spentUsd);
    if (once?.rejected()) {
      console.error(`\n${once.rejected()}. The run still waits there.`);
      process.exitCode = 1;
    }
    console.log(`\n⏸ paused at ${result.gate.gate}. Resume with: flows resume ${runId}`);
    return undefined;
  }
  saveRun(dir, { ...record, status: "done" });
  const values = result.values as { outcome?: string; emitted?: string[]; log?: { costUsd?: number }[] };
  events.done(values.outcome ?? (values.emitted?.length ? "emitted" : "done"), `cost $${totalCost((values.log ?? []) as never).toFixed(2)}`);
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
    if (!task) throw new Error("deliver needs --task, or --describe or --issue for ad hoc work");
    // An agent working without its dependencies' code has nothing to build on.
    const done = new Set([...loadTasks(config).filter((t) => t.status === "done").map((t) => t.id), ...loadJournal(config).map((j) => j.taskId)]);
    const unmet = resumed || deps.offline ? [] : unmetDependencies(config.repoDir, config.project, task.dependsOn, args.base!, done);
    if (unmet.length) throw new Error(`${task.id} depends on work that isn't in ${args.base} yet:\n${unmet.map((u) => `  - ${u}`).join("\n")}`);
    if (!resumed && !deps.offline) {
      // Not a stop: the tasks may still be worth running together, but each shared file is a likely conflict at the second merge.
      const shared = overlapsWith({ id: task.id, files: plannedFiles(task) }, inFlight(config.project, loadTasks(config), args.base!));
      for (const o of shared) console.log(`⚠ ${describeOverlap(o)}, and ${o.other} is in flight: whichever merges second will conflict. Waiting for ${o.other} to merge avoids it.\n`);
    }
    const runId = resumed?.runId ?? givenRunId() ?? newRunId(`deliver-${task.id}`);
    setUsageLog(join(runDir(config, runId), "usage.jsonl"));
    const graph = buildDeliveryGraph(deps, { checkpointer: checkpointer() });
    // On a resumed run, --finish changes how its merge gate ends.
    if (resumed && finish) await graph.updateState({ configurable: { thread_id: runId } }, { finish });
    const final = await runGated<DeliveryState>(graph, { task, diffSource, base: args.base!, runId, ...(args.shape ? { forceShape: true } : {}), ...(finish ? { finish } : {}) }, runId);
    if (!final) break;
    writeRunFile(runDir(config, runId), "state.json", JSON.stringify(final, null, 2));
    if (final.review?.report) writeRunFile(runDir(config, runId), "review.md", final.review.report);
    console.log(`\n■ outcome: ${final.outcome} after ${final.attempts} attempt(s) · cost $${totalCost(final.log).toFixed(4)}`);
    if (final.pullRequest) console.log(`🔀 ${final.pullRequest}`);
    if (final.workdir && existsSync(final.workdir)) console.log(`🌿 branch flows/${task.id} in ${final.workdir}`);
    console.log(`📁 ${runDir(config, runId)}`);
    const exp = experimentsOf(config);
    if (exp.enabled && final.baseCommit && (final.outcome === "merged" || final.outcome === "pr-opened")) {
      if (exp.auto && sampled(task.id, exp.sample)) {
        console.log(`\n▶ style experiment: ${exp.styles.join(", ")} from ${final.baseCommit.slice(0, 10)}`);
        await runExperiment(deps, task, { styles: exp.styles, base: final.baseCommit });
      } else if (!exp.auto) console.log(`\nStyle experiment: flows experiment --repo ${args.repo} --task ${task.id}`);
    }
    break;
  }

  case "experiment": {
    if (!task) throw new Error("experiment needs --task");
    const exp = experimentsOf(config);
    const styles = args.styles ? args.styles.split(",").map((x) => x.trim()).filter(Boolean) : exp.styles;
    const unknown = styles.filter((x) => !(TASK_STYLES as readonly string[]).includes(x));
    if (unknown.length) throw new Error(`Unknown style(s) ${unknown.join(", ")}. Styles: ${TASK_STYLES.join(", ")}.`);
    // Every style starts from the code the live delivery started from, so the merged work isn't already there.
    const base = givenBase ?? liveRun(config, task.id)?.state.baseCommit;
    if (!base) throw new Error(`No start commit for ${task.id}: its live delivery ran before experiments.enabled, or hasn't run. Pass --base <commit>, the commit the task should start from.`);
    const metrics = await runExperiment(deps, task, { styles: styles as TaskStyle[], base, force: args.force, diffFile: abs(args["diff-file"]) });
    console.log(`\n■ ${metrics.length} style(s) measured for ${task.id}. Compare with: flows report --repo ${args.repo} --experiment`);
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
      if (final.emitted?.length && args.write) publishWritten();
      else if (final.emitted?.length && config.tasks.store === "github") console.log(`Publish the task list to the issues with: flows tasks --repo ${args.repo} --publish ${join(runDir(config, runId), "proposed", docPaths(config).tasks)}`);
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
    if (final.emitted?.length && args.write) publishWritten();
    else if (final.emitted?.length && config.tasks.store === "github") console.log(`Publish the task list to the issues with: flows tasks --repo ${args.repo} --publish ${join(runDir(config, runId), "proposed", docPaths(config).tasks)}`);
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

/** The task ids of every delivery run of the project, so a generated id doesn't reuse one an ad hoc run already took. */
function runTaskIds(project: string): string[] {
  const dir = resolve(ENGINE_ROOT, "runs", project);
  return existsSync(dir) ? readdirSync(dir).flatMap((d) => d.match(/-deliver-(.+)$/)?.[1] ?? []) : [];
}
