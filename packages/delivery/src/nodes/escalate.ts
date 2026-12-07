import { logEntry, totalCost, type FlowDeps, type TriagedFinding } from "@flows/core";
import { rank } from "@flows/review";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { mergeBaseForFix } from "./approve-merge";
import { decisionNote, findingNote, openItems } from "./review";
import { attemptLimit, attemptsLeft, declinedAllBlocking, gate, overBudget, raisedLimit, runCostLimit, spentSince, stuckFindings } from "./shared";

/** One line per review round so far, such as "round 2: fix, 2 major/blocker finding(s)". */
export function roundHistory(s: DeliveryState): string[] {
  return s.log.filter((e) => e.node === "delivery.review").map((e, i) => `round ${i + 1}: ${e.note ?? ""}`);
}

/** A major or blocker finding. */
const blocking = (f: TriagedFinding) => rank(f.judgedSeverity) >= rank("major");

/**
 * Human gate, open when the run is stuck: the agent changed nothing, the cost
 * limit is spent, the agent was blocked by a denied command, the reviewer
 * raised again a finding the agent declined, the attempts are used up, or the
 * reviewer asked for a person. retry gives `delivery.retryAttempts` more attempts, resets the
 * cost limit and passes your notes to the agent; accept goes on to the
 * walkthrough; abort ends the run. A retry merges in a base that moved on
 * first, as a fix at the merge gate does, so a task stuck on work that has
 * since merged picks it up: the agent can't run git to take it in itself.
 *
 * Reads `diff`, `review`, `checks`, `blocked`, `ledger`, `attempts` and `log`. Writes
 * `escalation`, `attemptLimit`, `budgetFrom` and `fixNotes`, or `outcome`, and
 * `reviewedTree` when the retry merged the base in.
 */
export const escalate =
  (deps: FlowDeps) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    const { retryAttempts } = deps.config.delivery;
    const spent = spentSince(s);
    const empty = !s.diff?.trim();
    const blocked = s.blocked?.items ?? [];
    const stuck = s.review?.verdict === "fix" ? stuckFindings(s) : [];
    const why = s.limited
      ? `The agent hit its usage limit: ${s.limited}. That round used no attempt. Retry once the limit resets.`
      : empty
      ? "The agent changed nothing. Its last message:"
      : overBudget(deps, s)
      ? `Cost limit: $${spent.toFixed(2)} spent, limit $${runCostLimit(deps, s).toFixed(2)} for ${s.plan?.risk ?? s.task.risk} risk (delivery.maxCostUsd).`
      : blocked.length && s.blocked?.denied.length
      ? "The agent couldn't finish this work, because a command it needed was denied:"
      : blocked.length
      ? "The agent says it can't finish this work, and another round would answer the same:"
      : stuck.length && s.checks?.passed && declinedAllBlocking(s)
      ? "The agent declined every blocking note from the last review, so this comes to you before another review raises them again. Its reasons are under \"For you to decide\":"
      : stuck.length
      ? "The reviewer and the agent disagree, and another round won't change that. The agent declined these and the reviewer raised them again:"
      : s.review?.verdict === "fix" && s.review.recurring?.length
      ? `These findings came back with nothing they rest on changed, so another round won't settle them:\n${s.review.recurring.map((r) => `  ${r}`).join("\n")}`
      : s.review?.verdict === "fix" && s.review.unchanged
      ? "The agent changed nothing since the last review, and the review still asks for fixes."
      : !attemptsLeft(deps, s)
        ? `Out of attempts: ${s.attempts} of ${attemptLimit(deps, s)} used and still not passing.`
        : `The reviewer wants a person to look: ${s.review?.reason ?? "unknown"}`;
    const findings = s.review?.findings ?? [];
    const open = openItems(s.ledger ?? []);
    const failedCheck = s.checks && !s.checks.passed ? s.checks.results.find((r) => r.status === "failed") : undefined;
    const d = gate({
      gate: "escalate",
      title: `${s.task.id} needs you`,
      detailPath: s.review?.reportPath,
      summary: [
        why,
        ...(empty && !s.limited ? (s.agentNote?.trim() || "(none)").split("\n").slice(0, 15).map((l) => `  ${l}`) : []),
        ...(blocked.length && !empty
          ? [
              ...blocked.map((b) => `  ${b}`),
              ...(s.blocked!.denied.length ? ["Denied commands:", ...s.blocked!.denied.slice(0, 6).map((c) => `  ${c}`)] : []),
              s.blocked!.denied.length
                ? "To unblock it, add the command to delivery.agentTools in .flows.yaml and run the task again, or retry with a note that says how to do it with the commands it has."
                : "Settle it: retry with a note that decides it, accept to go on to the merge gate as it is, or abort and change the plan.",
            ]
          : []),
        ...(stuck.length && !empty && !blocked.length
          ? [
              ...stuck.map((f) => `  ${findingNote(f)}`),
              "Settle it yourself: retry with a note that decides it, accept to go on to the merge gate as it is, or abort and correct the task in the plan. A retry without a note runs one round and comes back here.",
            ]
          : []),
        "",
        "History:",
        ...roundHistory(s).map((h) => `  ${h}`),
        ...(failedCheck ? ["", `Last checks: ${failedCheck.command} failed`, ...s.checks!.output.split("\n").slice(-6).map((l) => `  ${l}`)] : []),
        "",
        `Still open (${findings.filter(blocking).length} blocking, ${findings.filter((f) => !blocking(f)).length} minor):`,
        ...findings.slice(0, 8).map((f) => `  ${findingNote(f)}`),
        ...(open.length ? ["", "For you to decide (add your call as a note on retry):", ...open.map((o) => `  ${o}`)] : []),
        "",
        `retry gives ${retryAttempts} more attempt(s) and resets the cost limit. Notes you add go to the agent.`,
      ].join("\n"),
      // An empty diff has nothing to accept.
      options: empty || s.limited ? ["abort", "retry"] : ["abort", "retry", "accept"],
    });
    if (d.decision === "retry") return retryUpdate(deps, s, d.notes);
    if (d.decision === "accept") return { escalation: "accept", log: [logEntry("delivery.escalate", { note: "accepted as-is" })] };
    return { outcome: "escalated", log: [logEntry("delivery.escalate", { note: "aborted" })] };
  };

/**
 * What a retry at the escalate gate writes: more attempts, a reset cost limit
 * and your notes, after merging in a base that moved on. repo-dashboard T-112
 * escalated waiting on wiring another task added; its retry ran two rounds on
 * a branch without that work, because the agent can't run git to take it in.
 */
export function retryUpdate(
  deps: FlowDeps,
  s: DeliveryState,
  notes: string | undefined,
  mergeBase: (s: DeliveryState) => { note: string; tree: string } | undefined = mergeBaseForFix,
): DeliveryUpdate {
  const baseMerge = mergeBase(s);
  return {
    escalation: "retry",
    limited: "",
    attemptLimit: raisedLimit(deps, s),
    budgetFrom: totalCost(s.log),
    fixNotes: [...s.fixNotes, ...(baseMerge ? [baseMerge.note] : []), ...(notes?.trim() ? [decisionNote(s.ledger ?? [], notes.trim())] : [])],
    ...(baseMerge ? { reviewedTree: baseMerge.tree } : {}),
    log: [logEntry("delivery.escalate", { note: baseMerge ? `retry, after merging in the newer ${s.base}` : "retry" })],
  };
}
