/**
 * Generative. Finds tasks whose criteria contradict a requirement, a decision
 * or another task, before delivery starts. In repo-dashboard, T-033 asked
 * that no list entry move during a scan while R-22 sorts unloaded repos to
 * the end; the review failed the task every round until a person chose.
 *
 * It also finds a piece no task connects to the running app: a store, channel,
 * API or component that tasks build and test only with fixtures. In
 * repo-dashboard's plugin phase, T-096 sent card results, T-098 stored them
 * and T-099 drew them, but nothing fed the store, and T-112's e2e check found
 * that after three rounds.
 */
import { adrBrief, adrIndex, loadPrompt, mentionedPaths, modelFor, parseJsonReply, relevantAdrs, render, type AdrRef, type FlowDeps, type PlannedTask } from "@flows/core";
import YAML from "yaml";

export type Conflict = { taskId: string; text: string; conflictsWith: string; why: string; settle: string; kind?: "unwired" };

export type ConflictInput = {
  /** `- R-1: text` lines. */
  requirements: string;
  /** Each decision with its numbered clauses. Ignored when `allAdrs` is given. */
  adrs: string;
  /**
   * Every decision in force. Given, each call gets in full only the ones its
   * tasks cite, name or touch by an `Applies to:` glob, plus `alwaysAdrs`,
   * and the rest by title. In repo-dashboard's plugin amend, every
   * cross-check call carried all 58 ADRs, about 50k tokens: a call that
   * checked one task cost $0.69, and the twelve calls $8.62.
   */
  allAdrs?: AdrRef[];
  /** Decisions every call gets in full, such as the ones the amendment writes. */
  alwaysAdrs?: string[];
  tasks: PlannedTask[];
  /** Tasks to check against but not report on, such as todo tasks an amendment leaves alone. */
  others?: PlannedTask[];
  tag: string;
};

const brief = (ts: PlannedTask[]) =>
  ts.length ? YAML.stringify(ts.map(({ id, title, description, acceptanceCriteria }) => ({ id, title, description, acceptanceCriteria }))) : "(none)";

/** The decisions one call checks against: in full the ones these tasks reach, plus `always`, and the rest as a title index. */
export function batchAdrs(all: AdrRef[], tasks: PlannedTask[], always: string[] = []): string {
  const text = tasks.map((t) => [t.title, t.description ?? "", ...t.acceptanceCriteria, ...(t.outOfScope ?? [])].join("\n")).join("\n");
  const reached = relevantAdrs(all, { cited: tasks.flatMap((t) => t.adrRefs), text, files: mentionedPaths(text) });
  const ids = new Set([...reached.map((a) => a.id), ...always]);
  const full = all.filter((a) => ids.has(a.id));
  const rest = adrIndex(all, full);
  return [
    full.map(adrBrief).join("\n\n") || "(none)",
    ...(rest.length ? ["", "OTHER DECISIONS, BY TITLE ONLY. These tasks don't cite them or touch the paths they cover; report a conflict with one only when its title alone shows it:", ...rest] : []),
  ].join("\n");
}

export async function findConflicts(deps: FlowDeps, x: ConflictInput): Promise<{ conflicts: Conflict[]; model?: string; costUsd?: number }> {
  if (!x.tasks.length) return { conflicts: [] };
  const res = await deps.model.complete({
    tag: x.tag,
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You check a software plan for contradictions a reviewer would hit. You report only real ones.",
    user: render(loadPrompt("planning/conflicts"), {
      requirements: x.requirements || "(none)",
      adrs: x.allAdrs ? batchAdrs(x.allAdrs, x.tasks, x.alwaysAdrs) : x.adrs || "(none)",
      tasks: brief(x.tasks),
      others: brief(x.others ?? []),
    }),
  });
  const ids = new Set(x.tasks.map((t) => t.id));
  const raw = parseJsonReply<{ conflicts?: any[] }>(res.text, {}).conflicts ?? [];
  const conflicts = raw
    .map((c) => ({
      taskId: String(c?.taskId ?? "").trim(),
      text: String(c?.text ?? "").trim(),
      conflictsWith: String(c?.conflictsWith ?? "").trim(),
      why: String(c?.why ?? "").trim(),
      settle: String(c?.settle ?? "").trim(),
      ...(c?.kind === "unwired" ? { kind: "unwired" as const } : {}),
    }))
    .filter((c) => ids.has(c.taskId) && c.why);
  return { conflicts, model: res.model, costUsd: res.costUsd };
}

/** One line per conflict, as checks and gates show them. */
export const conflictText = (c: Conflict) =>
  c.kind === "unwired"
    ? `${c.taskId}: "${c.text}" never reaches the running app: no task connects it. ${c.why}${c.settle ? ` To settle: ${c.settle}` : ""}`
    : `${c.taskId}: "${c.text}" contradicts ${c.conflictsWith}. ${c.why}${c.settle ? ` To settle: ${c.settle}` : ""}`;
