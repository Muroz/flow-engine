/**
 * Style experiments: which way of writing a task gets the best delivery?
 *
 * A live delivery runs the task as written. With `experiments.enabled`, it
 * records the commit it started from. `flows experiment` then delivers the
 * same task again in each style of `experiments.styles`, from that commit,
 * as shadow deliveries: the same plan, agent, checks and review loop, with
 * fixed answers at the gates, and no merge, pull request, issue comment or
 * walkthrough. Every style meets the same task on the same code, so the
 * task's own difficulty cancels out of the comparison.
 *
 * Each delivery leaves `runs/<project>/experiments/<task>/<style>/` with
 * its state, diff, usage log and a `metrics.json` that covers loops, cost,
 * results, code quality and time. `flows report --experiment` compares them.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  experimentsOf,
  loadPrompt,
  logEntry,
  MockModelClient,
  modelFor,
  parseJsonReply,
  render,
  runDir,
  setUsageLabels,
  setUsageLog,
  writeRunFile,
  ENGINE_ROOT,
  type FlowDeps,
  type GateDecision,
  type GateRequest,
  type LogEntry,
  type PlannedTask,
  type ProjectConfig,
  type TaskStyle,
} from "@flows/core";
import { buildDeliveryGraph, worktreePath, type DeliveryState } from "@flows/delivery";
import { MemorySaver } from "@langchain/langgraph";
import { drive } from "./drive";
import { summarize, type Stages } from "./report";

/** The name each style goes by in reports, and the prompt file with its rules. */
export const STYLE_NAMES: Record<TaskStyle, string> = { current: "As written", ste: "ASD-STE100", ears: "EARS", gwt: "Given/When/Then" };

/** Where a task's experiment lives, under the project's runs. */
export const experimentRunId = (taskId: string, style: string) => `experiments/${taskId}/${style}`;
/** The shadow delivery's own task id, so its worktree and branch never touch the live task's. */
export const shadowId = (taskId: string, style: string) => `${taskId}--${style}`;

/** True when `auto` should shadow this task: its id hashes below `sample`, so a rerun picks the same tasks. */
export function sampled(taskId: string, sample: number): boolean {
  if (sample >= 1) return true;
  if (sample <= 0) return false;
  return createHash("sha256").update(taskId).digest().readUInt32BE(0) / 0x1_0000_0000 < sample;
}

/** A shadow delivery's fixed answers: approve the plan, go on unshaped, and stop at an escalation, which counts as its result. */
export function shadowAnswer(req: GateRequest): GateDecision {
  if (req.gate === "approve-plan") return { decision: "approve" };
  if (req.gate === "clarify-task") return { decision: "proceed anyway" };
  if (req.gate === "escalate") return { decision: "abort", notes: "shadow delivery: an escalation ends it" };
  // The merge gate never opens for a shadow delivery; anything else ends the run.
  return { decision: req.options.includes("reject") ? "reject" : req.options[0]! };
}

// ── Restyling ───────────────────────────────────────────────────────────────

type TaskText = Pick<PlannedTask, "title" | "description" | "acceptanceCriteria" | "outOfScope">;
const textOf = (t: TaskText): TaskText => ({ title: t.title, description: t.description ?? "", acceptanceCriteria: t.acceptanceCriteria, outOfScope: t.outOfScope ?? [] });

/** Backticked spans and ids, which a faithful rewrite keeps letter for letter. */
export function fixedTerms(text: string): string[] {
  const ticked = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  const ids = [...text.matchAll(/\b(?:T|A|R|ADR)-\d+\b/g)].map((m) => m[0]);
  return [...new Set([...ticked, ...ids])];
}

/** What a rewrite lost that a program can see: criteria or scope lines added or dropped, and code terms or ids missing. */
export function fidelityProblems(original: TaskText, rewrite: TaskText): string[] {
  const problems: string[] = [];
  const o = textOf(original);
  const r = textOf(rewrite);
  if (o.acceptanceCriteria.length !== r.acceptanceCriteria.length) problems.push(`${o.acceptanceCriteria.length} criteria became ${r.acceptanceCriteria.length}`);
  if (o.outOfScope!.length !== r.outOfScope!.length) problems.push(`${o.outOfScope!.length} out-of-scope lines became ${r.outOfScope!.length}`);
  const all = (t: TaskText) => [t.title, t.description ?? "", ...t.acceptanceCriteria, ...(t.outOfScope ?? [])].join("\n");
  const kept = all(r);
  for (const term of fixedTerms(all(o))) if (!kept.includes(term)) problems.push(`\`${term}\` is missing`);
  return problems;
}

export type Restyled = { task: PlannedTask; problems: string[]; costUsd: number; log: LogEntry[] };

/**
 * The task in `style`, under its shadow id, with no issue to comment on. A
 * rewrite comes with its fidelity problems, from `fidelityProblems` and from
 * a model that compares it with the original; one with problems isn't run.
 */
export async function restyle(deps: FlowDeps, task: PlannedTask, style: TaskStyle): Promise<Restyled> {
  const base: PlannedTask = { ...task, id: shadowId(task.id, style), style, issue: undefined, status: "todo" };
  if (style === "current") return { task: base, problems: [], costUsd: 0, log: [] };
  const original = JSON.stringify(textOf(task), null, 2);
  const res = await deps.model.complete({
    tag: "experiment.restyle",
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You rewrite software tasks into a set writing style without changing what they ask.",
    user: render(loadPrompt("experiments/restyle"), { style_name: STYLE_NAMES[style], style_rules: loadPrompt(`experiments/style-${style}`).trim(), task: original }),
  });
  const p = parseJsonReply<Partial<TaskText>>(res.text, {});
  const rewrite: TaskText = {
    title: typeof p.title === "string" && p.title.trim() ? p.title : task.title,
    description: typeof p.description === "string" ? p.description : task.description,
    acceptanceCriteria: Array.isArray(p.acceptanceCriteria) ? p.acceptanceCriteria.map(String) : [],
    outOfScope: Array.isArray(p.outOfScope) ? p.outOfScope.map(String) : [],
  };
  const check = await deps.model.complete({
    tag: "experiment.fidelity",
    model: modelFor(deps.config, "verifier"),
    json: true,
    system: "You check that a rewritten task means exactly what the original means.",
    user: render(loadPrompt("experiments/fidelity"), { original, rewrite: JSON.stringify(rewrite, null, 2) }),
  });
  const judged = parseJsonReply<{ problems?: unknown }>(check.text, {});
  const problems = [...fidelityProblems(task, rewrite), ...(Array.isArray(judged.problems) ? judged.problems.map(String).filter((x) => x.trim()) : [])];
  const costUsd = (res.costUsd ?? 0) + (check.costUsd ?? 0);
  return {
    task: { ...base, ...rewrite },
    problems,
    costUsd,
    log: [logEntry("experiment.restyle", { model: res.model, costUsd, note: problems.length ? `${problems.length} fidelity problem(s)` : "faithful" })],
  };
}

// ── Measuring ───────────────────────────────────────────────────────────────

export type QualityScores = { correctness: number; tests: number; simplicity: number; scope: number; conventions: number };
export type JudgeRun = { scores: QualityScores; total: number; criteria: { met: "yes" | "partial" | "no" }[]; problems: string[] };

/**
 * One delivery's numbers. `live` is the real delivery, measured for
 * reference: its loop answers came from a person, so the comparison uses
 * the shadow deliveries, and the live run against the `current` shadow shows
 * how much two deliveries of the same text differ by chance.
 */
export type ExperimentMetrics = {
  task: string;
  style: string;
  live: boolean;
  runId: string;
  baseCommit?: string;
  at: string;
  /** passed: reached the merge gate. escalated: stopped for a person. skipped: the rewrite wasn't faithful. invalid: a usage limit, a crash or a reshaped task, not the style. */
  outcome: "passed" | "escalated" | "skipped" | "invalid";
  reason?: string;
  loops: { rounds: number; fixRounds: number; escalations: number; repeatedFindings: number };
  cost: { totalUsd: number; afterRound1Usd: number; stages: Stages };
  time: { wallSeconds?: number; agentSeconds: number; modelSeconds: number; checkSeconds: number };
  results: { passed: boolean; checksPassed?: boolean; criteriaTotal: number; criteriaMet: number; criteriaPartial: number };
  quality: {
    /** The judge's mean total, out of 25. */
    score?: number;
    /** The largest gap between two of the judge's totals for this diff: its noise. */
    spread?: number;
    runs: JudgeRun[];
    /** Findings the review sent the agent, over all rounds, by severity. */
    findings: Record<"blocker" | "major" | "minor" | "nit", number>;
    firstRoundBlocking: number;
    /** Minor findings the last review left open. */
    openMinors: number;
    diff: { files: number; added: number; removed: number };
  };
  /** What the experiment itself cost on top of the delivery: the rewrite and the quality judge. */
  overheadUsd: number;
  problems?: string[];
};

/** Files, added and removed lines in a unified diff. */
export function diffStats(diff: string): { files: number; added: number; removed: number } {
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) files++;
    else if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { files, added, removed };
}

const SCORE_KEYS: (keyof QualityScores)[] = ["correctness", "tests", "simplicity", "scope", "conventions"];
const clampScore = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v) || 1)));

/** Parses one quality-judge reply. A reply with no scores counts as no run. */
export function parseJudge(text: string): JudgeRun | undefined {
  const p = parseJsonReply<{ criteria?: { met?: string }[]; scores?: Record<string, unknown>; problems?: unknown }>(text, {});
  if (!p.scores || typeof p.scores !== "object") return undefined;
  const scores = Object.fromEntries(SCORE_KEYS.map((k) => [k, clampScore(p.scores![k])])) as QualityScores;
  const met = (m: unknown): "yes" | "partial" | "no" => (m === "yes" || m === "partial" ? m : "no");
  return {
    scores,
    total: SCORE_KEYS.reduce((sum, k) => sum + scores[k], 0),
    criteria: Array.isArray(p.criteria) ? p.criteria.map((c) => ({ met: met(c?.met) })) : [],
    problems: Array.isArray(p.problems) ? p.problems.map(String) : [],
  };
}

/** Scores a final diff against the task as written, `runs` times. Every style is judged against the same text, blind to which wrote it. */
export async function judgeQuality(deps: FlowDeps, task: PlannedTask, diff: string, runs: number): Promise<{ runs: JudgeRun[]; costUsd: number }> {
  if (!diff.trim()) return { runs: [], costUsd: 0 };
  try {
    return await judgeRuns(deps, task, diff, runs);
  } catch {
    // A judge that fails, such as on a usage limit, leaves the delivery measured without a score, not unmeasured.
    // T-121's Given/When/Then shadow hit the limit and wrote no metrics at all.
    return { runs: [], costUsd: 0 };
  }
}

async function judgeRuns(deps: FlowDeps, task: PlannedTask, diff: string, runs: number): Promise<{ runs: JudgeRun[]; costUsd: number }> {
  const text = [`${task.title}`, task.description ?? "", "", "Acceptance criteria:", ...task.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`), "", "Out of scope:", ...(task.outOfScope ?? ["(none listed)"]).map((c) => `- ${c}`)].join("\n");
  const out: JudgeRun[] = [];
  let costUsd = 0;
  for (let i = 0; i < runs; i++) {
    const res = await deps.model.complete({
      tag: "experiment.quality",
      model: modelFor(deps.config, "reviewer"),
      json: true,
      system: "You judge the quality of a finished code change against its task, strictly and consistently.",
      user: render(loadPrompt("experiments/quality"), { task: text, diff: diff.length > 80_000 ? `${diff.slice(0, 80_000)}\n… (diff cut at 80,000 characters)` : diff }),
      labels: { judgeRun: String(i + 1) },
    });
    costUsd += res.costUsd ?? 0;
    const run = parseJudge(res.text);
    if (run) out.push(run);
  }
  return { runs: out, costUsd };
}

type RunFiles = { agentSeconds: number; modelSeconds: number; checkSeconds: number };

/** Time spent working, from the run folder: the agent's runs, every model call and the checks. Waits at gates aren't in it. */
export function workTime(dir: string, log: LogEntry[]): RunFiles {
  let agentSeconds = 0;
  let modelSeconds = 0;
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((f) => /^agent-\d+\.json$/.test(f))) {
      try {
        agentSeconds += (Number(JSON.parse(readFileSync(join(dir, f), "utf8")).duration_ms) || 0) / 1000;
      } catch {
        // An agent run that crashed leaves no result; its time is lost.
      }
    }
    const usage = join(dir, "usage.jsonl");
    if (existsSync(usage)) {
      for (const line of readFileSync(usage, "utf8").split("\n").filter(Boolean)) {
        try {
          const u = JSON.parse(line);
          // The experiment's own calls aren't part of the delivery.
          if (!String(u.tag).startsWith("experiment.")) modelSeconds += (Number(u.ms) || 0) / 1000;
        } catch {
          // A torn last line is skipped.
        }
      }
    }
  }
  // Each check's time is in its runChecks details, such as "✓ pnpm test (41.2s)".
  const checkSeconds = log
    .filter((e) => e.node === "delivery.runChecks")
    .flatMap((e) => e.details ?? [])
    .reduce((sum, d) => sum + Number(d.match(/\(([\d.]+)s[,)]/)?.[1] ?? 0), 0);
  return { agentSeconds: round1(agentSeconds), modelSeconds: round1(modelSeconds), checkSeconds: round1(checkSeconds) };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The metrics of one finished delivery, live or shadow, from its final state and run folder. */
export function measure(
  input: { task: string; style: string; live: boolean; runId: string; dir: string; state: Partial<DeliveryState>; wallSeconds?: number; judge: JudgeRun[]; overheadUsd: number; criteriaTotal: number },
): ExperimentMetrics {
  const { state } = input;
  const log = state.log ?? [];
  const row = summarize(input.runId, { outcome: state.outcome, log, ledger: state.ledger, task: state.task });
  const limited = log.some((e) => e.node === "delivery.implement" && /usage limit|agent failed/.test(e.note ?? ""));
  // A shadow whose task was reshaped delivered other text than the style's rewrite, so it says nothing about the style.
  const shaped = !input.live && log.some((e) => e.node === "delivery.applyShape");
  const passed = state.outcome === "shadow" || state.outcome === "merged" || state.outcome === "pr-opened";
  const lastEscalation = [...log].reverse().find((e) => e.node === "delivery.escalate" || e.node === "delivery.afterReview");
  const severity = { blocker: 0, major: 0, minor: 0, nit: 0 };
  for (const p of (state.ledger ?? []).filter((p) => p.status === "sent")) severity[p.severity] += 1;
  const totals = input.judge.map((j) => j.total);
  const met = (kind: "yes" | "partial") => (input.judge.length ? round1(input.judge.reduce((s, j) => s + j.criteria.filter((c) => c.met === kind).length, 0) / input.judge.length) : 0);
  return {
    task: input.task,
    style: input.style,
    live: input.live,
    runId: input.runId,
    ...(state.baseCommit ? { baseCommit: state.baseCommit } : {}),
    at: new Date().toISOString(),
    outcome: shaped || limited ? "invalid" : passed ? "passed" : "escalated",
    ...(shaped ? { reason: "the task was reshaped, so the style's text wasn't what got delivered" } : passed ? {} : { reason: limited ? "the agent hit a usage limit or crashed" : (state.review?.reason ?? lastEscalation?.note ?? state.outcome ?? "unknown") }),
    loops: { rounds: row.rounds, fixRounds: Math.max(0, row.rounds - 1), escalations: row.escalations, repeatedFindings: row.repeated.length },
    cost: { totalUsd: round2(row.costUsd), afterRound1Usd: round2(row.extraUsd), stages: row.stages },
    time: { ...(input.wallSeconds !== undefined ? { wallSeconds: round1(input.wallSeconds) } : {}), ...workTime(input.dir, log) },
    results: { passed, ...(state.checks ? { checksPassed: state.checks.passed } : {}), criteriaTotal: input.criteriaTotal, criteriaMet: met("yes"), criteriaPartial: met("partial") },
    quality: {
      ...(totals.length ? { score: round1(totals.reduce((a, b) => a + b, 0) / totals.length), spread: Math.max(...totals) - Math.min(...totals) } : {}),
      runs: input.judge,
      findings: severity,
      firstRoundBlocking: row.blockingPerRound[0]?.length ?? 0,
      openMinors: (state.review?.findings ?? []).filter((f) => f.kept && (f.judgedSeverity === "minor" || f.judgedSeverity === "nit")).length,
      diff: diffStats(state.diff ?? ""),
    },
    overheadUsd: round2(input.overheadUsd),
  };
}

// ── Running ─────────────────────────────────────────────────────────────────

/** The newest finished live delivery of a task, with its run id. */
export function liveRun(config: ProjectConfig, taskId: string): { runId: string; dir: string; state: DeliveryState } | undefined {
  const root = join(ENGINE_ROOT, "runs", config.project);
  if (!existsSync(root)) return undefined;
  const id = readdirSync(root)
    .filter((d) => d.endsWith(`-deliver-${taskId}`) && existsSync(join(root, d, "state.json")))
    .sort()
    .at(-1);
  if (!id) return undefined;
  return { runId: id, dir: join(root, id), state: JSON.parse(readFileSync(join(root, id, "state.json"), "utf8")) };
}

/** Removes a shadow delivery's worktree and branch. Its diff is already in the run folder. */
export function dropShadowWorktree(config: ProjectConfig, id: string): void {
  const git = (...args: string[]) => {
    try {
      execFileSync("git", ["-C", config.repoDir, ...args], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
  };
  const dir = worktreePath(config.project, id);
  if (existsSync(dir)) git("worktree", "remove", "--force", dir);
  git("worktree", "prune");
  git("branch", "-D", `flows/${id}`);
}

export type ExperimentOptions = {
  styles: TaskStyle[];
  /** The commit every shadow delivery starts from. */
  base: string;
  /** Run a style again even when it has metrics already. */
  force?: boolean;
  /** Where the diff-file agent gets its diff, for demos and offline runs. Claude Code ignores it. */
  diffFile?: string;
  print?: (line: string) => void;
};

/**
 * Measures the live delivery of `task`, then runs one shadow delivery per
 * style that has no metrics yet. Returns every style's metrics.
 */
export async function runExperiment(deps: FlowDeps, task: PlannedTask, opts: ExperimentOptions): Promise<ExperimentMetrics[]> {
  const config = deps.config;
  const print = opts.print ?? ((l: string) => console.log(l));
  const judgeRuns = experimentsOf(config).judgeRuns;
  const out: ExperimentMetrics[] = [];
  const saved = (style: string): ExperimentMetrics | undefined => {
    const path = join(runDir(config, experimentRunId(task.id, style)), "metrics.json");
    return existsSync(path) && !opts.force ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };

  // The live delivery, for reference and for the run-to-run noise.
  const live = liveRun(config, task.id);
  if (live && !saved("live")) {
    setUsageLog(join(runDir(config, experimentRunId(task.id, "live")), "usage.jsonl"));
    setUsageLabels({ experiment: task.id, style: "live" });
    const judged = await judgeQuality(deps, task, live.state.diff ?? "", judgeRuns);
    const m = measure({ task: task.id, style: "live", live: true, runId: live.runId, dir: live.dir, state: live.state, judge: judged.runs, overheadUsd: judged.costUsd, criteriaTotal: task.acceptanceCriteria.length });
    writeRunFile(runDir(config, experimentRunId(task.id, "live")), "metrics.json", JSON.stringify(m, null, 2));
    print(`  live ${live.runId}: ${m.outcome}, ${m.loops.rounds} round(s), $${m.cost.totalUsd.toFixed(2)}, quality ${m.quality.score ?? "-"}/25`);
  }

  for (const style of opts.styles) {
    const done = saved(style);
    if (done) {
      print(`  ${style}: measured already (${done.outcome}); --force runs it again`);
      out.push(done);
      continue;
    }
    const runId = experimentRunId(task.id, style);
    const dir = join(ENGINE_ROOT, "runs", config.project, runId);
    // A crashed or forced earlier attempt leaves files that would mix with this one.
    rmSync(dir, { recursive: true, force: true });
    runDir(config, runId);
    setUsageLog(join(dir, "usage.jsonl"));
    setUsageLabels({ experiment: task.id, style });
    print(`\n▶ ${task.id} in ${STYLE_NAMES[style]} (shadow delivery from ${opts.base.slice(0, 10)})`);

    const styled = await restyle(deps, task, style);
    writeRunFile(dir, "task.json", JSON.stringify({ task: styled.task, problems: styled.problems }, null, 2));
    if (styled.problems.length) {
      const m: ExperimentMetrics = {
        ...measure({ task: task.id, style, live: false, runId, dir, state: {}, judge: [], overheadUsd: styled.costUsd, criteriaTotal: task.acceptanceCriteria.length }),
        outcome: "skipped",
        reason: "the rewrite changed what the task asks",
        problems: styled.problems,
      };
      writeRunFile(dir, "metrics.json", JSON.stringify(m, null, 2));
      print(`  skipped: the rewrite isn't faithful:\n${styled.problems.map((p) => `    - ${p}`).join("\n")}`);
      out.push(m);
      continue;
    }

    dropShadowWorktree(config, styled.task.id);
    const started = Date.now();
    const graph = buildDeliveryGraph(deps, { checkpointer: new MemorySaver() });
    let state: Partial<DeliveryState> = {};
    try {
      const result = await drive<DeliveryState>(graph, { task: styled.task, diffSource: opts.diffFile ? { diffFile: opts.diffFile } : { base: opts.base, head: "HEAD" }, base: opts.base, runId, shadow: true }, `${runId}-${started}`, { yes: false, answer: shadowAnswer, print });
      if (result.status === "done") state = result.values;
    } catch (e: any) {
      state = { log: [logEntry("delivery.implement", { note: `agent failed (${String(e?.message ?? e).split("\n")[0]})` })] };
    }
    const wallSeconds = (Date.now() - started) / 1000;
    writeRunFile(dir, "state.json", JSON.stringify(state, null, 2));
    if (state.diff) writeRunFile(dir, "diff.patch", state.diff);
    if (state.review?.report) writeRunFile(dir, "review.md", state.review.report);
    dropShadowWorktree(config, styled.task.id);

    const judged = await judgeQuality(deps, task, state.diff ?? "", judgeRuns);
    const m = measure({ task: task.id, style, live: false, runId, dir, state, wallSeconds, judge: judged.runs, overheadUsd: styled.costUsd + judged.costUsd, criteriaTotal: task.acceptanceCriteria.length });
    writeRunFile(dir, "metrics.json", JSON.stringify(m, null, 2));
    print(`  ${style}: ${m.outcome}, ${m.loops.rounds} round(s), $${m.cost.totalUsd.toFixed(2)}, ${Math.round((m.time.wallSeconds ?? 0) / 60)} min, quality ${m.quality.score ?? "-"}/25`);
    out.push(m);
  }
  setUsageLabels(undefined);
  return out;
}

// ── Reporting ───────────────────────────────────────────────────────────────

/** Every metrics.json under the project's experiments folder. */
export function loadExperiments(projectRuns: string): ExperimentMetrics[] {
  const root = join(projectRuns, "experiments");
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((task) =>
    readdirSync(join(root, task)).flatMap((style) => {
      const path = join(root, task, style, "metrics.json");
      if (!existsSync(path)) return [];
      try {
        return [JSON.parse(readFileSync(path, "utf8")) as ExperimentMetrics];
      } catch {
        return [];
      }
    }),
  );
}

export type StyleSummary = {
  style: string;
  tasks: number;
  passRate: number;
  rounds: number;
  costUsd: number;
  afterRound1Usd: number;
  minutes: number;
  quality?: number;
  criteriaMet: number;
  firstRoundBlocking: number;
  findings: number;
};

/** One style against the reference style on the tasks both finished: the mean gap, and on how many tasks it did better, the same or worse. */
export type Paired = { style: string; against: string; tasks: number; measure: string; meanGap: number; better: number; same: number; worse: number };

export type ExperimentSummary = {
  /** Tasks where every style has a valid result. Only these are compared. */
  complete: string[];
  minTasks: number;
  styles: StyleSummary[];
  paired: Paired[];
  /** The quality judge's mean spread on one diff, out of 25: a quality gap below it is noise. */
  judgeNoise?: number;
  /** The live delivery against the `current` shadow of the same text: what chance alone moves. */
  runNoise?: { tasks: number; rounds: number; costUsd: number; quality?: number };
  skipped: { task: string; style: string; reason: string }[];
  /** Set once `complete` reaches `minTasks`. */
  leader?: { style: string; why: string };
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const valid = (m: ExperimentMetrics) => m.outcome === "passed" || m.outcome === "escalated";
/** Shadow time when there is one; a live run's wait at gates would swamp it. */
const minutesOf = (m: ExperimentMetrics) => (m.time.wallSeconds ?? m.time.agentSeconds + m.time.modelSeconds + m.time.checkSeconds) / 60;
const findingsOf = (m: ExperimentMetrics) => m.quality.findings.blocker + m.quality.findings.major + m.quality.findings.minor;

/**
 * The comparison `flows report --experiment` prints. Lower is better for
 * rounds, cost and time; higher for passing, quality and criteria met. A
 * quality gap within the judge's noise counts as the same.
 */
export function summarizeExperiments(all: ExperimentMetrics[], styles: string[], minTasks: number, reference = "current"): ExperimentSummary {
  const shadows = all.filter((m) => !m.live);
  const byTask = new Map<string, Map<string, ExperimentMetrics>>();
  for (const m of shadows) (byTask.get(m.task) ?? byTask.set(m.task, new Map()).get(m.task)!).set(m.style, m);
  const complete = [...byTask].filter(([, s]) => styles.every((st) => s.get(st) && valid(s.get(st)!))).map(([t]) => t).sort();
  const spreads = all.filter((m) => m.quality.spread !== undefined && m.quality.runs.length > 1).map((m) => m.quality.spread!);
  const judgeNoise = spreads.length ? Math.round(mean(spreads) * 10) / 10 : undefined;

  const pick = (style: string) => complete.map((t) => byTask.get(t)!.get(style)!);
  const summaries: StyleSummary[] = styles.map((style) => {
    const ms = pick(style);
    const q = ms.filter((m) => m.quality.score !== undefined).map((m) => m.quality.score!);
    return {
      style,
      tasks: ms.length,
      passRate: ms.length ? ms.filter((m) => m.results.passed).length / ms.length : 0,
      rounds: mean(ms.map((m) => m.loops.rounds)),
      costUsd: mean(ms.map((m) => m.cost.totalUsd)),
      afterRound1Usd: mean(ms.map((m) => m.cost.afterRound1Usd)),
      minutes: median(ms.map(minutesOf)),
      ...(q.length ? { quality: mean(q) } : {}),
      criteriaMet: mean(ms.map((m) => (m.results.criteriaTotal ? m.results.criteriaMet / m.results.criteriaTotal : 0))),
      firstRoundBlocking: mean(ms.map((m) => m.quality.firstRoundBlocking)),
      findings: mean(ms.map(findingsOf)),
    };
  });

  // Each measure, as a number where higher is better, and the gap that counts as the same.
  const measures: { name: string; value: (m: ExperimentMetrics) => number | undefined; tie: number }[] = [
    { name: "passed", value: (m) => (m.results.passed ? 1 : 0), tie: 0 },
    { name: "rounds", value: (m) => -m.loops.rounds, tie: 0 },
    { name: "cost", value: (m) => -m.cost.totalUsd, tie: 0.25 },
    { name: "minutes", value: (m) => -minutesOf(m), tie: 2 },
    { name: "quality", value: (m) => m.quality.score, tie: judgeNoise ?? 1 },
    { name: "findings", value: (m) => -findingsOf(m), tie: 0 },
  ];
  const paired: Paired[] = [];
  if (styles.includes(reference)) {
    for (const style of styles.filter((s) => s !== reference)) {
      for (const ms of measures) {
        const gaps = complete.flatMap((t) => {
          const a = ms.value(byTask.get(t)!.get(style)!);
          const b = ms.value(byTask.get(t)!.get(reference)!);
          return a === undefined || b === undefined ? [] : [a - b];
        });
        paired.push({
          style,
          against: reference,
          tasks: gaps.length,
          measure: ms.name,
          // Shown the natural way round: fewer rounds is a negative gap.
          meanGap: Math.round(mean(gaps) * (ms.name === "passed" || ms.name === "quality" ? 1 : -1) * 100) / 100,
          better: gaps.filter((g) => g > ms.tie).length,
          same: gaps.filter((g) => Math.abs(g) <= ms.tie).length,
          worse: gaps.filter((g) => g < -ms.tie).length,
        });
      }
    }
  }

  const liveVsCurrent = all.filter((m) => m.live && valid(m)).flatMap((l) => {
    const c = byTask.get(l.task)?.get("current");
    return c && valid(c) ? [{ l, c }] : [];
  });
  const lq = liveVsCurrent.filter(({ l, c }) => l.quality.score !== undefined && c.quality.score !== undefined);
  const runNoise = liveVsCurrent.length
    ? {
        tasks: liveVsCurrent.length,
        rounds: Math.round(mean(liveVsCurrent.map(({ l, c }) => Math.abs(l.loops.rounds - c.loops.rounds))) * 10) / 10,
        costUsd: Math.round(mean(liveVsCurrent.map(({ l, c }) => Math.abs(l.cost.totalUsd - c.cost.totalUsd))) * 100) / 100,
        ...(lq.length ? { quality: Math.round(mean(lq.map(({ l, c }) => Math.abs(l.quality.score! - c.quality.score!))) * 10) / 10 } : {}),
      }
    : undefined;

  const skipped = shadows.filter((m) => !valid(m)).map((m) => ({ task: m.task, style: m.style, reason: m.reason ?? m.outcome }));
  let leader: ExperimentSummary["leader"];
  if (complete.length >= minTasks && summaries.length) {
    // Results first, then quality, then loops, then cost.
    const ranked = [...summaries].sort((a, b) => b.passRate - a.passRate || (b.quality ?? 0) - (a.quality ?? 0) || a.rounds - b.rounds || a.costUsd - b.costUsd);
    const [top, next] = ranked;
    const close = next && Math.abs(top!.passRate - next.passRate) < 0.05 && Math.abs((top!.quality ?? 0) - (next.quality ?? 0)) <= (judgeNoise ?? 1);
    leader = { style: top!.style, why: close ? `ahead of ${next!.style} by less than the noise: treat them as tied and pick on cost and time` : `best pass rate and quality over ${complete.length} tasks` };
  }
  return { complete, minTasks, styles: summaries, paired, ...(judgeNoise !== undefined ? { judgeNoise } : {}), ...(runNoise ? { runNoise } : {}), skipped, ...(leader ? { leader } : {}) };
}

/** `summarizeExperiments` as text. */
export function experimentText(s: ExperimentSummary): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const lines = [
    `Style experiment: ${s.complete.length} of ${s.minTasks} tasks finished in every style.`,
    s.leader ? `Leader: ${STYLE_NAMES[s.leader.style as TaskStyle] ?? s.leader.style}, ${s.leader.why}.` : `No leader yet: the comparison waits for ${s.minTasks} tasks, so an early lucky run can't decide it.`,
    "",
    "Style             Tasks  Passed  Rounds  Cost    After r1  Minutes  Quality  Criteria  Blocking r1  Findings",
    ...s.styles.map((x) =>
      [
        (STYLE_NAMES[x.style as TaskStyle] ?? x.style).padEnd(17),
        String(x.tasks).padStart(5),
        pct(x.passRate).padStart(7),
        x.rounds.toFixed(1).padStart(7),
        `$${x.costUsd.toFixed(2)}`.padStart(7),
        `$${x.afterRound1Usd.toFixed(2)}`.padStart(9),
        x.minutes.toFixed(0).padStart(8),
        (x.quality !== undefined ? `${x.quality.toFixed(1)}/25` : "-").padStart(8),
        pct(x.criteriaMet).padStart(9),
        x.firstRoundBlocking.toFixed(1).padStart(12),
        x.findings.toFixed(1).padStart(9),
      ].join(" "),
    ),
  ];
  if (s.paired.length) {
    lines.push("", "Task by task against the task as written (better / same / worse):");
    for (const style of [...new Set(s.paired.map((p) => p.style))]) {
      const ps = s.paired.filter((p) => p.style === style);
      lines.push(`  ${STYLE_NAMES[style as TaskStyle] ?? style}: ${ps.map((p) => `${p.measure} ${p.better}/${p.same}/${p.worse}`).join(", ")}`);
    }
  }
  lines.push(
    "",
    `Judge noise: ${s.judgeNoise !== undefined ? `the quality judge's scores for one diff differ by ${s.judgeNoise} on average, so smaller quality gaps count as the same` : "not measured yet (needs judgeRuns of 2 or more)"}.`,
    s.runNoise
      ? `Run noise: the live delivery and its as-written shadow differ by ${s.runNoise.rounds} round(s) and $${s.runNoise.costUsd.toFixed(2)}${s.runNoise.quality !== undefined ? ` and ${s.runNoise.quality} quality points` : ""} on average, over ${s.runNoise.tasks} task(s). Style gaps smaller than this are chance.`
      : "Run noise: not measured yet (needs a live delivery and its as-written shadow).",
  );
  if (s.skipped.length) lines.push("", "Left out of the comparison:", ...s.skipped.map((k) => `  ${k.task} ${k.style}: ${k.reason}`));
  return lines.join("\n");
}

/** Offline answers for the experiment's own model calls, so `--offline` runs end to end. */
export function registerExperimentMocks(deps: FlowDeps): void {
  if (!(deps.model instanceof MockModelClient)) return;
  deps.model.register((req) => {
    if (req.tag === "experiment.restyle") {
      const task = req.user.slice(req.user.indexOf("THE TASK AS WRITTEN:") + "THE TASK AS WRITTEN:".length, req.user.lastIndexOf("Reply with"));
      return JSON.stringify(parseJsonReply(task, {}));
    }
    if (req.tag === "experiment.fidelity") return JSON.stringify({ problems: [] });
    if (req.tag === "experiment.quality") return JSON.stringify({ criteria: [{ index: 1, met: "yes", evidence: "mock" }], scores: { correctness: 4, tests: 4, simplicity: 4, scope: 5, conventions: 4 }, problems: [] });
    return undefined;
  });
}
