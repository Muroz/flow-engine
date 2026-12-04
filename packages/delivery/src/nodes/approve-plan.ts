import { logEntry } from "@flows/core";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { gate } from "./shared";

/**
 * Human gate, open when the plan's risk is above `delivery.autoApproveRisk`,
 * when a criterion needs a command the agent can't run, or when the task
 * names a path that doesn't fit the repo. approve goes on to implement, with your notes
 * for the agent; revise sends your notes back to `makePlan`; reject ends the
 * run.
 *
 * Reads `task` and `plan`. Writes `planNotes`, `planFeedback` or `outcome`.
 */
export const approvePlan = async (s: DeliveryState): Promise<DeliveryUpdate> => {
  const d = gate({
    gate: "approve-plan",
    title: `Approve plan for ${s.task.id} (${s.plan!.risk} risk)`,
    summary: [
      ...(s.shape?.applied
        ? [`Shaped from the request after reading the code (${s.shape.feasibility}${s.shape.answers.length ? `, with your answers from ${s.shape.answers.length} round(s)` : ""}). The criteria below are the draft; revise to change them.`, ""]
        : []),
      ...(s.plan!.toolGaps?.length
        ? [
            "The agent can't run a command these criteria need:",
            ...s.plan!.toolGaps.map((g) => `  - ${g}`),
            "Add the command to delivery.agentTools in .flows.yaml and run again, or approve with a note that says how to do it with the commands it has.",
            "",
          ]
        : []),
      ...(s.plan!.pathGaps?.length
        ? [
            "The task names paths that don't fit the repo:",
            ...s.plan!.pathGaps.map((g) => `  - ${g}`),
            "No code change can meet a criterion that names the wrong file, and the review checks the criterion as written. Reject, correct the task in the plan, and deliver it again.",
            "",
          ]
        : []),
      s.plan!.summary,
      "",
      ...s.plan!.steps.map((step, i) => `${i + 1}. ${step}`),
      "",
      `Acceptance criteria (${s.task.acceptanceCriteria.length}):`,
      ...s.task.acceptanceCriteria.map((c) => `  - ${c}`),
    ].join("\n"),
    options: ["approve", "revise", "reject"],
  });
  const log = [logEntry("delivery.approvePlan", { note: d.decision })];
  if (d.decision === "revise") return { planFeedback: d.notes, log };
  // Notes on approve are instructions for the agent, not review notes: as fix notes, round 1 called itself a follow-up round.
  return d.decision === "approve" ? { ...(d.notes ? { planNotes: d.notes } : {}), log } : { outcome: "rejected", log };
};
