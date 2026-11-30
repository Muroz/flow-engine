/** Helpers that more than one delivery node, or the routing, uses. */
import { costLimit, totalCost, type FlowDeps, type GateDecision, type GateRequest } from "@flows/core";
import { interrupt, type LangGraphRunnableConfig } from "@langchain/langgraph";
import type { DeliveryState } from "../state";

/** A Markdown bullet list, one item per line. */
export const bullets = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");

/** Sends a live line to the CLI while a node runs. */
export const say = (config: LangGraphRunnableConfig | undefined, line: string) => config?.writer?.({ line });

/** Counts implement runs across retries, so each round's files get their own name. */
export const roundOf = (s: DeliveryState) => s.log.filter((e) => e.node === "delivery.implement").length;

/** The attempts the stop rule allows: `delivery.maxAttempts`, raised by each retry or fix. */
export const attemptLimit = (deps: FlowDeps, s: DeliveryState) => s.attemptLimit || deps.config.delivery.maxAttempts;

/** True while the stop rule allows another attempt. */
export const attemptsLeft = (deps: FlowDeps, s: DeliveryState) => s.attempts < attemptLimit(deps, s);

/**
 * The new limit after a retry or fix: `delivery.retryAttempts` more than the
 * attempts used so far. The count itself keeps going, so the log reads
 * "attempt 4/5", not a count that jumps back.
 */
export const raisedLimit = (deps: FlowDeps, s: DeliveryState) => s.attempts + deps.config.delivery.retryAttempts;

/** Model spend since the last reset: the start of the run, or your last retry or fix. */
export const spentSince = (s: DeliveryState) => totalCost(s.log) - s.budgetFrom;

/** The cost limit for this run, from `delivery.maxCostUsd` and the plan's risk. */
export const runCostLimit = (deps: FlowDeps, s: DeliveryState) => costLimit(deps.config, s.plan?.risk ?? s.task.risk);

/** True when the run has a cost limit and the spend since the last reset has reached it. */
export const overBudget = (deps: FlowDeps, s: DeliveryState) => {
  const limit = runCostLimit(deps, s);
  return limit > 0 && spentSince(s) >= limit;
};

/** Pause the graph and hand a GateRequest to whoever is driving it. */
export function gate(req: GateRequest): GateDecision {
  return interrupt(req) as GateDecision;
}
