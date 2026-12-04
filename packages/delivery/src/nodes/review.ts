import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { logEntry, runDir, writeRunFile, type FlowDeps, type PriorFinding, type TriagedFinding } from "@flows/core";
import { conflictWith, isConflict, rank, type ReviewGraph, type ReviewState } from "@flows/review";
import { treeDiff } from "../agents/claude-code";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { recurringFindings, roundOf, touchedFiles } from "./shared";

/**
 * A review finding as a note for the agent, with the reviewer's reason and
 * suggestion. The suggestion goes in whole: when it offers more than one fix,
 * the agent needs every option to pick the smallest. When the verifier found
 * the reviewer's own fix would break a rule, the note carries the verifier's
 * fix instead. A finding the verifier tied to nothing in the task's scope is
 * marked "beyond the task", so the agent can decline it.
 */
export function findingNote(f: TriagedFinding): string {
  const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
  const why = f.rationale ? `: ${f.rationale.split(/(?<=\.)\s/)[0]}` : "";
  const fix = f.verification?.fix ? ` Fix: ${f.verification.fix}` : f.suggestion ? ` Suggestion: ${f.suggestion}` : "";
  return `${findingLabel(f)} ${f.title}${where}${why}${fix}`;
}

/**
 * A finding's label wherever delivery lists it: the reviewer that raised it
 * and its severity, such as `[docs: minor]` or `[tests: major, beyond the
 * task]`. The reviewer says where to look; the report's table also gives the
 * judge's kind and every reviewer that raised it.
 */
export function findingLabel(f: Pick<TriagedFinding, "reviewer" | "judgedSeverity" | "verification">): string {
  const beyond = f.verification?.anchor === "none" ? ", beyond the task" : "";
  return `[${f.reviewer}: ${f.judgedSeverity}${beyond}]`;
}

/**
 * The review flow runs as a subgraph. The mapping in and out is explicit on
 * purpose: review sees the diff, the task and what earlier rounds asked for
 * (the ledger and what changed since) — not the plan or the checks output.
 * Delivery gets back the verdict, the findings to fix and the conflicts to
 * put to you. The graph names this node `runReview`, because `review` is also
 * a state key.
 *
 * Reads `diff`, `task`, `ledger`, `workdir` and the tree snapshots. Writes
 * `review`, `fixNotes`, `reviewedTree` and `ledger` entries for this round.
 */
export const review =
  (deps: FlowDeps, reviewGraph: ReviewGraph) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    const round = roundOf(s);
    const ledger = s.ledger ?? [];
    // From the last reviewed tree, or from right after the merge gate merged
    // the base in, so a later round reviews only what changed since.
    const delta = s.workdir && s.reviewedTree && s.tree ? treeDiff(s.workdir, s.reviewedTree, s.tree) : undefined;
    const out = (await reviewGraph.invoke({
      input: { diff: s.diff ?? "", task: s.task, label: `${s.task.id} round ${round}`, prior: ledger, delta, workdir: s.workdir },
    })) as ReviewState;

    const all = out.findings ?? [];
    const kept = all.filter((f) => f.kept).sort((a, b) => rank(b.judgedSeverity) - rank(a.judgedSeverity));
    const conflicts = all.filter((f) => !f.kept && isConflict(f));
    const recurring = out.verdict === "fix" ? recurringFindings(kept, ledger, round, delta !== undefined ? touchedFiles(delta) : undefined) : [];
    const reportPath = writeRunFile(runDir(deps.config, s.runId), `review-${round}.md`, out.report ?? "");
    appendFileSync(join(runDir(deps.config, s.runId), "verify.jsonl"), all.map((f) => `${JSON.stringify(verifyLine(f, round))}\n`).join(""));
    return {
      review: {
        verdict: out.verdict ?? "escalate",
        reason: out.verdictReason ?? "",
        findings: kept,
        conflicts,
        report: out.report ?? "",
        reportPath,
        ...(delta !== undefined && !delta.trim() ? { unchanged: true } : {}),
        ...(recurring.length ? { recurring } : {}),
      },
      fixNotes: kept.map(findingNote),
      reviewedTree: s.tree,
      ledger: [
        ...kept.map((f) => toPrior(f, round, "sent")),
        ...conflicts.map((f) => ({ ...toPrior(f, round, "escalated"), note: `conflicts with ${conflictWith(f)}` })),
      ],
      log: [
        ...out.log,
        logEntry("delivery.review", {
          note: `${out.verdict}: ${out.verdictReason}`,
          details: [
            ...kept.map((f) => `${findingLabel(f)} ${f.title}${f.file ? ` (${f.file})` : ""}`),
            ...conflicts.map((f) => `conflict: ${f.title} vs ${conflictWith(f)}`),
          ],
        }),
      ],
    };
  };

/**
 * One finding's verification as a line of `verify.jsonl`: who raised it at
 * what severity, which model checked it in which tier, its verdict, the main
 * verifier's verdict when it was sampled, and what triage did with it.
 * `flows report` compares the verifier models from these lines.
 */
export function verifyLine(f: TriagedFinding, round: number) {
  const v = f.verification;
  return {
    round,
    reviewer: f.reviewer,
    title: f.title,
    file: f.file,
    severity: f.severity,
    judgedSeverity: f.judgedSeverity,
    tier: v?.tier,
    model: v?.model,
    verdict: v ? (v.checked ? v.verdict : "unchecked") : "none",
    anchor: v?.anchor,
    maxSeverity: v?.maxSeverity,
    shadow: v?.shadow,
    kept: f.kept,
  };
}

/** A finding as a ledger entry, so later rounds know what was asked and what happened to it. */
const toPrior = (f: TriagedFinding, round: number, status: PriorFinding["status"]): PriorFinding => ({
  round,
  reviewer: f.reviewer,
  severity: f.judgedSeverity,
  title: f.title,
  file: f.file,
  rationale: f.rationale.split(/(?<=\.)\s/)[0] ?? "",
  status,
});

/** Ledger entries still open from any round: the ones the agent declined and the conflicts left for you, latest per title. */
function openEntries(ledger: PriorFinding[]): PriorFinding[] {
  const latest = new Map<string, PriorFinding>();
  for (const p of ledger) latest.set(p.title, p);
  return [...latest.values()].filter((p) => p.status !== "sent");
}

const describeOpen = (p: PriorFinding) =>
  `round ${p.round}, ${p.status === "declined" ? "declined by the agent" : "conflict"}: ${p.title}${p.file ? ` [${p.file}]` : ""}${p.note ? ` (${p.note})` : ""}`;

/** Findings still open from any round, one line each, as the gates list them. */
export function openItems(ledger: PriorFinding[]): string[] {
  return openEntries(ledger).map(describeOpen);
}

/**
 * Your note from a gate, as a fix note. The gate lists the open items for you
 * to decide, but a bare note like "skip those at any depth" reaches the agent
 * without them, and it can't tell what the note answers. So while items are
 * open, the note carries them, with the reviewer's reason for each.
 */
export function decisionNote(ledger: PriorFinding[], note: string): string {
  const open = openEntries(ledger);
  if (!open.length) return note;
  return [
    `Your call, from the person running this flow: "${note}". It decides the open item${open.length > 1 ? "s" : ""} below that it answers; follow it over the earlier request.`,
    ...open.map((p) => `  - ${describeOpen(p)}. ${p.rationale}`.trimEnd()),
  ].join("\n");
}
