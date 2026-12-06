import { adrBrief, loadPrompt, logEntry, modelFor, parseJsonReply, pathGaps, render, repoFiles, type FlowDeps } from "@flows/core";
import { taskAdrs } from "./implement";
import { agentTools, commandsBrief } from "../agents/claude-code";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { bullets } from "./shared";

/**
 * Generative. A short implementation plan for the task, rewritten with your
 * notes when you ask for a revision at the plan gate. With Claude Code as the
 * agent, the planner also lists the acceptance criteria the agent can't meet
 * with its allowed commands, which opens the plan gate.
 *
 * Reads `task` and the ADRs it cites, and `plan` with `planFeedback` on a revision. Writes `plan`
 * and clears `planFeedback`.
 */
export const makePlan =
  (deps: FlowDeps) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    // Only Claude Code runs commands; the diff-file agent replays a diff.
    const checksTools = !deps.offline && deps.config.delivery.agent === "claude-code";
    const res = await deps.model.complete({
      tag: "delivery.plan",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You are a senior engineer writing a short implementation plan for one task.",
      user: render(loadPrompt("delivery/plan"), {
        task: `${s.task.id}: ${s.task.title}${s.task.description ? `\n${s.task.description}` : ""}`,
        acceptance_criteria: bullets(s.task.acceptanceCriteria),
        out_of_scope: s.task.outOfScope?.length ? bullets(s.task.outOfScope) : "(none listed)",
        adrs: taskAdrs(s.task, deps).adrs.map(adrBrief).join("\n\n") || "(none)",
        feedback: s.planFeedback && s.plan ? `${s.plan.summary}\n${bullets(s.plan.steps)}\n\nNotes: ${s.planFeedback}` : "(none)",
        agent_commands: checksTools ? commandsBrief(agentTools(deps.config.delivery)) : "(no coding agent runs commands for this task; leave toolGaps empty)",
      }),
    });
    const p = parseJsonReply<{ summary?: string; steps?: string[]; toolGaps?: unknown }>(res.text, {});
    const toolGaps = checksTools && Array.isArray(p.toolGaps) ? p.toolGaps.map(String).filter((g) => g.trim()) : [];
    // A criterion naming a file that isn't there can't be met by any code
    // change, and the review would send it back every round.
    const gaps = deps.offline ? [] : pathGaps([s.task.description ?? "", ...s.task.acceptanceCriteria], repoFiles(deps.config.repoDir, s.base));
    return {
      plan: {
        summary: p.summary ?? "",
        steps: p.steps ?? [],
        risk: s.task.risk,
        ...(toolGaps.length ? { toolGaps } : {}),
        ...(gaps.length ? { pathGaps: gaps } : {}),
      },
      planFeedback: undefined,
      log: [
        logEntry("delivery.plan", {
          model: res.model,
          costUsd: res.costUsd,
          note: `${p.steps?.length ?? 0} steps${toolGaps.length ? `, ${toolGaps.length} criterion(s) need a command the agent can't run` : ""}${gaps.length ? `, ${gaps.length} path(s) that don't fit the repo` : ""}`,
          details: toolGaps.length || gaps.length ? [...toolGaps, ...gaps] : undefined,
        }),
      ],
    };
  };
