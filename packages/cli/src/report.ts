/**
 * `flows report`: how a batch of deliveries went, one row per run. It
 * reads only the run folders, so it costs nothing. The loops in
 * repo-dashboard (T-032, T-035, T-050, T-051) showed up only when someone
 * noticed a slow task; these columns show them after every batch.
 *
 * Sources in each run folder: `state.json` (the log and the ledger),
 * `agent-<n>.json` (the coding agent's tokens), `usage.jsonl` (every model
 * call's tokens, from runs after usage logging began) and `verify.jsonl`
 * (each finding's verifier model and verdict).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addTokens, claudeTokens, type LogEntry, type PriorFinding, type TokenUsage } from "@flows/core";

/** Where a run's money went. */
export type Stages = { shape: number; plan: number; agent: number; reviewers: number; verifier: number; walkthrough: number; other: number };

export type VerifyLine = {
  round: number;
  title: string;
  severity: string;
  tier?: string;
  model?: string;
  verdict: string;
  shadow?: { model: string; verdict: string; agrees: boolean };
  kept: boolean;
};

export type RunRow = {
  runId: string;
  task: string;
  /** merged, rejected, abandoned, or "paused at <gate>" for a run still open. */
  outcome: string;
  rounds: number;
  costUsd: number;
  /** What the rounds after the first cost: the price of the loops. */
  extraUsd: number;
  stages: Stages;
  /** All tokens: the agent's, plus every other model call when `usage.jsonl` exists. */
  tokens?: TokenUsage;
  /** True when `usage.jsonl` covered the run's model calls, so `tokens` is complete. */
  tokensComplete: boolean;
  /** Blocking findings the review sent in more than one round. */
  repeated: string[];
  /** Blocking findings sent, per round from 1. */
  blockingPerRound: string[][];
  /** Findings the verifier couldn't check, over all rounds. */
  unchecked: number;
  escalations: number;
  verify: VerifyLine[];
};

const stageOf = (node: string): keyof Stages =>
  node === "delivery.implement"
    ? "agent"
    : node === "review.verify"
      ? "verifier"
      : node === "delivery.walkthrough"
        ? "walkthrough"
        : node === "delivery.researchTask" || node === "delivery.assessContext"
          ? "shape"
        : node === "delivery.plan" || node === "delivery.assessRisk"
          ? "plan"
          : node.startsWith("review.") && !["review.triage", "review.aggregate", "review.decide", "review.loadContext"].includes(node)
            ? "reviewers"
            : "other";

const key = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** One delivery run's row, from its final state and whatever else its folder holds. */
export function summarize(
  runId: string,
  state: { outcome?: string; log?: LogEntry[]; ledger?: PriorFinding[]; task?: { id: string } },
  extra: { agentTokens?: TokenUsage; usageTokens?: TokenUsage; verify?: VerifyLine[] } = {},
): RunRow {
  const log = state.log ?? [];
  const stages: Stages = { shape: 0, plan: 0, agent: 0, reviewers: 0, verifier: 0, walkthrough: 0, other: 0 };
  let round = 0;
  let costUsd = 0;
  let extraUsd = 0;
  let unchecked = 0;
  for (const e of log) {
    if (e.node === "delivery.implement") round++;
    const cost = e.costUsd ?? 0;
    costUsd += cost;
    stages[stageOf(e.node)] += cost;
    if (round > 1) extraUsd += cost;
    if (e.node === "review.verify") unchecked += Number(String(e.note ?? "").match(/(\d+) unchecked/)?.[1] ?? 0);
  }
  const blocking = (state.ledger ?? []).filter((p) => p.status === "sent" && (p.severity === "major" || p.severity === "blocker"));
  const rounds = new Map<string, Set<number>>();
  for (const p of blocking) rounds.set(key(p.title), (rounds.get(key(p.title)) ?? new Set()).add(p.round));
  const titles = new Map(blocking.map((p) => [key(p.title), p.title]));
  const blockingPerRound = Array.from({ length: round }, (_, i) => blocking.filter((p) => p.round === i + 1).map((p) => `[${p.severity}] ${p.title}${p.file ? ` (${p.file})` : ""}`));
  return {
    runId,
    task: state.task?.id ?? runId.replace(/^.*-deliver-/, ""),
    outcome: state.outcome ?? "unknown",
    rounds: round,
    costUsd,
    extraUsd,
    stages,
    tokens: addTokens(extra.agentTokens, extra.usageTokens),
    tokensComplete: extra.usageTokens !== undefined,
    repeated: [...rounds].filter(([, r]) => r.size > 1).map(([k]) => titles.get(k) ?? k),
    blockingPerRound,
    unchecked,
    escalations: log.filter((e) => e.node === "delivery.escalate").length,
    verify: extra.verify ?? [],
  };
}

const jsonLines = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as T];
          } catch {
            return [];
          }
        })
    : [];

/** The delivery runs under `projectRuns`, oldest first: from `since` (a date or run id prefix), one `task`, or the last `last`. */
export function loadRows(projectRuns: string, opts: { since?: string; task?: string; last?: number } = {}): RunRow[] {
  if (!existsSync(projectRuns)) return [];
  const ids = readdirSync(projectRuns).filter((d) => /-deliver-/.test(d)).sort();
  const picked = opts.task ? ids.filter((id) => id.endsWith(`-deliver-${opts.task}`)) : opts.since ? ids.filter((id) => id >= opts.since!) : ids.slice(-(opts.last ?? 20));
  return picked.map((id) => {
    const dir = join(projectRuns, id);
    const read = (f: string) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : undefined);
    let agentTokens: TokenUsage | undefined;
    for (const f of readdirSync(dir).filter((f) => /^agent-\d+\.json$/.test(f))) agentTokens = addTokens(agentTokens, claudeTokens(read(f)?.usage));
    const usage = jsonLines<{ tokens?: TokenUsage }>(join(dir, "usage.jsonl"));
    const usageTokens = existsSync(join(dir, "usage.jsonl")) ? usage.reduce<TokenUsage>((a, u) => addTokens(a, u.tokens)!, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) : undefined;
    const extra = { agentTokens, usageTokens, verify: jsonLines<VerifyLine>(join(dir, "verify.jsonl")) };
    const state = read("state.json");
    if (state) return summarize(id, state, extra);
    const run = read("run.json");
    const open = run?.status === "paused" ? `paused at ${run.gate ?? "a gate"}` : String(run?.status ?? "no state");
    return { ...summarize(id, {}, extra), outcome: open };
  });
}

/** A planning or amend run: what it cost, by node. */
export type PlanningRow = { runId: string; kind: "plan" | "amend"; outcome: string; costUsd: number; byNode: Record<string, number>; tokens?: TokenUsage };

/** The plan and amend runs under `projectRuns`, oldest first, from `since` when given. */
export function loadPlanningRows(projectRuns: string, since?: string): PlanningRow[] {
  if (!existsSync(projectRuns)) return [];
  return readdirSync(projectRuns)
    .filter((d) => /-(plan|amend)$/.test(d) && (!since || d >= since))
    .sort()
    .map((id) => {
      const dir = join(projectRuns, id);
      const state = existsSync(join(dir, "state.json")) ? JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) : undefined;
      const run = existsSync(join(dir, "run.json")) ? JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) : undefined;
      const byNode: Record<string, number> = {};
      for (const e of (state?.log ?? []) as LogEntry[]) if (e.costUsd) byNode[e.node] = (byNode[e.node] ?? 0) + e.costUsd;
      const usage = jsonLines<{ tokens?: TokenUsage }>(join(dir, "usage.jsonl"));
      return {
        runId: id,
        kind: id.endsWith("-amend") ? ("amend" as const) : ("plan" as const),
        outcome: state ? String(state.decision ?? (state.emitted?.length ? "written" : "done")) : String(run?.status ?? "no state"),
        costUsd: Object.values(byNode).reduce((a, b) => a + b, 0),
        byNode,
        ...(usage.length ? { tokens: usage.reduce<TokenUsage | undefined>((a, u) => addTokens(a, u.tokens), undefined) } : {}),
      };
    });
}

const money = (n: number) => `$${n.toFixed(2)}`;
const count = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const allTokens = (t?: TokenUsage) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0);

/** Per verifier model and tier: findings checked, verdicts, and agreement where the main verifier also checked. */
export function verifierStats(rows: RunRow[]): string[] {
  const groups = new Map<string, VerifyLine[]>();
  for (const v of rows.flatMap((r) => r.verify)) {
    const k = `${v.model ?? "?"} (${v.tier ?? "?"})`;
    groups.set(k, [...(groups.get(k) ?? []), v]);
  }
  return [...groups].map(([k, vs]) => {
    const by = (verdict: string) => vs.filter((v) => v.verdict === verdict).length;
    const shadowed = vs.filter((v) => v.shadow);
    const agree = shadowed.filter((v) => v.shadow!.agrees).length;
    return `  ${k}: ${vs.length} finding(s), ${by("valid")} valid, ${by("invalid")} invalid, ${by("conflict")} conflict, ${by("unchecked")} unchecked${shadowed.length ? `; the main verifier also checked ${shadowed.length} and agreed on ${agree} (${Math.round((agree / shadowed.length) * 100)}%)` : ""}`;
  });
}

/** The rows as a table, then totals, where the money went, the verifier models and the runs worth a look. */
export function reportText(rows: RunRow[]): string {
  if (!rows.length) return "No delivery runs.";
  const head = ["task", "outcome", "rounds", "cost", "after round 1", "tokens", "repeated", "unchecked", "escalations"];
  const body = rows.map((r) => [
    r.task,
    r.outcome,
    String(r.rounds),
    money(r.costUsd),
    money(r.extraUsd),
    r.tokens ? `${count(allTokens(r.tokens))}${r.tokensComplete ? "" : "*"}` : "-",
    String(r.repeated.length),
    String(r.unchecked),
    String(r.escalations),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  const total = rows.reduce((a, r) => a + r.costUsd, 0);
  const extra = rows.reduce((a, r) => a + r.extraUsd, 0);
  const stages = rows.reduce<Stages>((a, r) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v + r.stages[k as keyof Stages]])) as Stages, { shape: 0, plan: 0, agent: 0, reviewers: 0, verifier: 0, walkthrough: 0, other: 0 });
  const tokens = rows.reduce<TokenUsage | undefined>((a, r) => addTokens(a, r.tokens), undefined);
  const partial = rows.some((r) => r.tokens && !r.tokensComplete);
  const watch = rows.filter((r) => r.rounds >= 3 || r.repeated.length || r.unchecked || r.escalations);
  const verifiers = verifierStats(rows);
  return [
    line(head),
    ...body.map(line),
    "",
    `${rows.length} run(s), ${money(total)} in all, ${money(extra)} (${total ? Math.round((extra / total) * 100) : 0}%) after round 1.`,
    `Where it went: ${Object.entries(stages).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${money(v)} (${Math.round((v / (total || 1)) * 100)}%)`).join(", ")}.`,
    ...(tokens
      ? [`Tokens: ${count(allTokens(tokens))} (${count(tokens.input)} input, ${count(tokens.output)} output, ${count(tokens.cacheRead)} cache reads, ${count(tokens.cacheWrite)} cache writes)${partial ? ". * = the agent's tokens only: the run predates usage.jsonl" : ""}.`]
      : []),
    ...(verifiers.length ? ["", "Verifier models:", ...verifiers] : []),
    ...(watch.length
      ? [
          "",
          "Worth a look:",
          ...watch.map((r) => {
            const why = [
              r.rounds >= 3 ? `${r.rounds} rounds` : "",
              r.repeated.length ? `sent more than once: ${r.repeated.join("; ")}` : "",
              r.unchecked ? `${r.unchecked} finding(s) the verifier couldn't check` : "",
              r.escalations ? `${r.escalations} escalation(s)` : "",
            ].filter(Boolean);
            return `  ${r.task} (${r.runId}): ${why.join(", ")}`;
          }),
        ]
      : []),
  ].join("\n");
}

/** One run in detail: where its money went and what each round's review sent back. */
export function taskText(r: RunRow): string {
  const verdicts = (round: number) => {
    const vs = r.verify.filter((v) => v.round === round);
    return vs.length ? `  verifier: ${vs.map((v) => `${v.verdict}${v.tier === "minor" ? " (minor)" : ""}`).join(", ")}` : "";
  };
  return [
    `${r.task} (${r.runId}): ${r.outcome}, ${r.rounds} round(s), ${money(r.costUsd)}, ${money(r.extraUsd)} after round 1${r.tokens ? `, ${count(allTokens(r.tokens))} tokens${r.tokensComplete ? "" : " (agent only)"}` : ""}.`,
    `Where it went: ${Object.entries(r.stages).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${money(v)}`).join(", ")}.`,
    ...r.blockingPerRound.flatMap((sent, i) => [
      `Round ${i + 1}: ${sent.length ? `${sent.length} blocking finding(s) sent back` : "nothing blocking"}`,
      ...sent.map((t) => `  ${t}`),
      verdicts(i + 1),
    ]).filter(Boolean),
    ...(r.repeated.length ? [`Sent more than once: ${r.repeated.join("; ")}`] : []),
  ].join("\n");
}
