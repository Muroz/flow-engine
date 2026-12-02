/**
 * The conditional edges. Each takes the state after a node and names the
 * next node. Policy lives here, so routing.test.ts tests it with hand-built
 * states and no graph.
 */
import type { FlowDeps } from "@flows/core";
import { END } from "@langchain/langgraph";
import type { DeliveryState } from "../state";
import { attemptsLeft, overBudget, stuckFindings } from "./shared";

const riskRank = (r: string) => ["none", "low", "medium", "high"].indexOf(r);

/**
 * Skips the plan gate when the plan's risk is at or below
 * `delivery.autoApproveRisk`, unless a criterion needs a command the agent
 * can't run. The agent would only find that out rounds later.
 */
export const afterRisk = (deps: FlowDeps) => (s: DeliveryState) =>
  s.plan!.toolGaps?.length || s.plan!.pathGaps?.length || riskRank(s.plan!.risk) > riskRank(deps.config.delivery.autoApproveRisk) ? "approvePlan" : "implement";

/** After the plan gate: reject ends the run, revise goes back to `makePlan`, approve goes on. */
export const afterPlanGate = (s: DeliveryState) => (s.outcome === "rejected" ? END : s.planFeedback ? "makePlan" : "implement");

/** An empty diff skips checks and review, which would pass the untouched code. */
export const afterImplement = (deps: FlowDeps) => (s: DeliveryState) => (!deps.offline && !s.diff?.trim() ? "escalate" : "runChecks");

/** Passing checks go to review. Failing ones retry while attempts and budget last, then escalate. */
export const afterChecks = (deps: FlowDeps) => (s: DeliveryState) => {
  if (s.checks?.passed) return "runReview";
  return attemptsLeft(deps, s) && !overBudget(deps, s) ? "implement" : "escalate";
};

/**
 * pass goes to the walkthrough, fix retries while attempts and budget last,
 * anything else escalates. A fix escalates early when another round can't
 * change the answer: the agent was blocked by a denied command, it changed
 * nothing since the last review, the reviewer raised again a finding the
 * agent already declined, or a finding came back with nothing it rests on
 * changed.
 */
export const afterReview = (deps: FlowDeps) => (s: DeliveryState) => {
  const v = s.review?.verdict;
  if (v === "pass") return "explainWork";
  if (s.blocked?.items.length || s.review?.unchanged || s.review?.recurring?.length || stuckFindings(s).length) return "escalate";
  if (v === "fix" && attemptsLeft(deps, s) && !overBudget(deps, s)) return "implement";
  return "escalate";
};

/** Routes on your answer. The gate can open with attempts left, so the attempt count can't stand in for it. */
export const afterEscalate = (s: DeliveryState) => (s.outcome ? END : s.escalation === "accept" ? "explainWork" : "implement");

/**
 * After the merge gate: a merge that landed or a reject ends the run, a merge
 * that didn't land opens the gate again, and fix goes back to `implement`.
 */
export const afterMerge = (s: DeliveryState) => (s.outcome ? END : s.mergeProblem ? "approveMerge" : "implement");
