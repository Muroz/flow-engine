/**
 * `flows report`: how a batch of deliveries went, one row per run. It
 * reads only the run folders, so it costs nothing. The loops in
 * repo-dashboard (T-032, T-035, T-050, T-051) showed up only when someone
 * noticed a slow task; these columns show them after every batch.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry, PriorFinding } from "@flows/core";

export type RunRow = {
  runId: string;
  task: string;
  /** merged, rejected, abandoned, or "paused at <gate>" for a run still open. */
  outcome: string;
  rounds: number;
  costUsd: number;
  /** What the rounds after the first cost: the price of the loops. */
  extraUsd: number;
  /** Blocking findings the review sent in more than one round. */
  repeated: string[];
  /** Findings the verifier couldn't check, over all rounds. */
  unchecked: number;
  escalations: number;
};

/** One delivery run's row, from its final state. */
export function summarize(runId: string, state: { outcome?: string; log?: LogEntry[]; ledger?: PriorFinding[]; task?: { id: string } }): RunRow {
  const log = state.log ?? [];
  let round = 0;
  let costUsd = 0;
  let extraUsd = 0;
  let unchecked = 0;
  for (const e of log) {
    if (e.node === "delivery.implement") round++;
    const cost = e.costUsd ?? 0;
    costUsd += cost;
    if (round > 1) extraUsd += cost;
    if (e.node === "review.verify") unchecked += Number(String(e.note ?? "").match(/(\d+) unchecked/)?.[1] ?? 0);
  }
  const rounds = new Map<string, Set<number>>();
  for (const p of state.ledger ?? []) {
    if (p.status !== "sent" || (p.severity !== "major" && p.severity !== "blocker")) continue;
    const key = p.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    rounds.set(key, (rounds.get(key) ?? new Set()).add(p.round));
  }
  const titles = new Map((state.ledger ?? []).map((p) => [p.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), p.title]));
  return {
    runId,
    task: state.task?.id ?? runId.replace(/^.*-deliver-/, ""),
    outcome: state.outcome ?? "unknown",
    rounds: round,
    costUsd,
    extraUsd,
    repeated: [...rounds].filter(([, r]) => r.size > 1).map(([k]) => titles.get(k) ?? k),
    unchecked,
    escalations: log.filter((e) => e.node === "delivery.escalate").length,
  };
}

/** The delivery runs under `projectRuns`, oldest first, from `since` (a date or run id prefix) or the last `last`. */
export function loadRows(projectRuns: string, since?: string, last = 20): RunRow[] {
  if (!existsSync(projectRuns)) return [];
  const ids = readdirSync(projectRuns).filter((d) => /-deliver-/.test(d)).sort();
  const picked = since ? ids.filter((id) => id >= since) : ids.slice(-last);
  return picked.map((id) => {
    const dir = join(projectRuns, id);
    const read = (f: string) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : undefined);
    const state = read("state.json");
    if (state) return summarize(id, state);
    const run = read("run.json");
    const open = run?.status === "paused" ? `paused at ${run.gate ?? "a gate"}` : String(run?.status ?? "no state");
    return { ...summarize(id, {}), outcome: open };
  });
}

const money = (n: number) => `$${n.toFixed(2)}`;

/** The rows as a table, then the runs worth a look and why. */
export function reportText(rows: RunRow[]): string {
  if (!rows.length) return "No delivery runs.";
  const head = ["task", "outcome", "rounds", "cost", "after round 1", "repeated", "unchecked", "escalations"];
  const body = rows.map((r) => [r.task, r.outcome, String(r.rounds), money(r.costUsd), money(r.extraUsd), String(r.repeated.length), String(r.unchecked), String(r.escalations)]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  const total = rows.reduce((a, r) => a + r.costUsd, 0);
  const extra = rows.reduce((a, r) => a + r.extraUsd, 0);
  const watch = rows.filter((r) => r.rounds >= 3 || r.repeated.length || r.unchecked || r.escalations);
  return [
    line(head),
    ...body.map(line),
    "",
    `${rows.length} run(s), ${money(total)} in all, ${money(extra)} (${total ? Math.round((extra / total) * 100) : 0}%) after round 1.`,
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
