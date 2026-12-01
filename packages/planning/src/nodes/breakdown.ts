import { loadPrompt, logEntry, modelFor, parseJsonReply, render, type FlowDeps, type PlannedTask } from "@flows/core";
import type { PlanningState, PlanningUpdate } from "../state";
import { checksText, repoScripts } from "../quality";
import { mvp } from "../summaries";
import { reqList } from "./shared";

/**
 * Generative. Breaks the MVP into small tasks with dependencies and
 * acceptance criteria. On a second round it gets its earlier list and the
 * requirements `checkCoverage` found uncovered, the tasks it found in
 * conflict and the checks no task adds.
 *
 * Reads `requirements`, `adrs`, `tasks` and `coverage`. Writes `tasks` and
 * `breakdownRounds`.
 */
export const breakdown =
  (deps: FlowDeps) =>
  async (s: PlanningState): Promise<PlanningUpdate> => {
    const gaps = s.coverage.filter((c) => !c.covered).map((c) => c.requirementId);
    const res = await deps.model.complete({
      tag: "planning.breakdown",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You break projects into small, independently reviewable tasks with explicit dependencies.",
      user: render(loadPrompt("planning/breakdown"), {
        requirements: reqList(mvp(s.requirements)),
        adrs: s.adrs.map((a) => [`${a.id}: ${a.title}`, ...a.clauses.map((c, i) => `  ${i + 1}. ${c}`)].join("\n")).join("\n"),
        checks: checksText(deps.config.delivery?.checks ?? [], repoScripts(deps.config.repoDir)),
        previous: s.tasks.length ? JSON.stringify(s.tasks) : "(none)",
        gaps: [
          gaps.length ? `GAPS — these requirements are not covered yet: ${gaps.join(", ")}` : "",
          s.gates?.length
            ? `MISSING CHECKS — these ADR clauses name a check that neither the repo nor any task adds. Add it to the earliest task that needs it, or give it a task of its own that the tasks relying on it depend on:\n${s.gates.map((g) => `- ${g}`).join("\n")}`
            : "",
          s.conflicts?.length
            ? `CONFLICTS — these tasks contradict an approved requirement, a decision or another task. The requirements and decisions stand; rewrite the task so a build can meet both:\n${s.conflicts.map((c) => `- ${c}`).join("\n")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      }),
    });
    const { tasks = [] } = parseJsonReply<{ tasks?: PlannedTask[] }>(res.text, {});
    return {
      tasks,
      breakdownRounds: s.breakdownRounds + 1,
      log: [logEntry("planning.breakdown", { model: res.model, costUsd: res.costUsd, note: `${tasks.length} tasks` })],
    };
  };
