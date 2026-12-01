/**
 * Generative. Finds tasks whose criteria contradict a requirement, a decision
 * or another task, before delivery starts. In repo-dashboard, T-033 asked
 * that no list entry move during a scan while R-22 sorts unloaded repos to
 * the end; the review failed the task every round until a person chose.
 */
import { loadPrompt, modelFor, parseJsonReply, render, type FlowDeps, type PlannedTask } from "@flows/core";
import YAML from "yaml";

export type Conflict = { taskId: string; text: string; conflictsWith: string; why: string; settle: string };

export type ConflictInput = {
  /** `- R-1: text` lines. */
  requirements: string;
  /** Each decision with its numbered clauses. */
  adrs: string;
  tasks: PlannedTask[];
  /** Tasks to check against but not report on, such as todo tasks an amendment leaves alone. */
  others?: PlannedTask[];
  tag: string;
};

const brief = (ts: PlannedTask[]) =>
  ts.length ? YAML.stringify(ts.map(({ id, title, description, acceptanceCriteria }) => ({ id, title, description, acceptanceCriteria }))) : "(none)";

export async function findConflicts(deps: FlowDeps, x: ConflictInput): Promise<{ conflicts: Conflict[]; model?: string; costUsd?: number }> {
  if (!x.tasks.length) return { conflicts: [] };
  const res = await deps.model.complete({
    tag: x.tag,
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You check a software plan for contradictions a reviewer would hit. You report only real ones.",
    user: render(loadPrompt("planning/conflicts"), {
      requirements: x.requirements || "(none)",
      adrs: x.adrs || "(none)",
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
    }))
    .filter((c) => ids.has(c.taskId) && c.why);
  return { conflicts, model: res.model, costUsd: res.costUsd };
}

/** One line per conflict, as checks and gates show them. */
export const conflictText = (c: Conflict) =>
  `${c.taskId}: "${c.text}" contradicts ${c.conflictsWith}. ${c.why}${c.settle ? ` To settle: ${c.settle}` : ""}`;
