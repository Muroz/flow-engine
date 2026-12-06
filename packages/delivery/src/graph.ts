/**
 * The delivery graph — one planned task from plan to merge.
 *
 *   START → assessContext ─(lacks context, or --shape)─► researchTask ⇄ clarifyTask (gate, ≤ 2 question rounds)
 *              │ has context                                   ▼ no more questions, or proceed anyway
 *              │                                           applyShape
 *              ▼                                               │
 *           makePlan ◄─────────────────────────────────────────┘
 *              │      ◄──(revise)──────────────── approvePlan (gate)
 *              ▼                                    ▲      │ approve
 *           assessRisk ─(above autoApproveRisk)─────┘      ▼
 *              └─(otherwise)──────────────────────────► implement ◄───────────────────────────┐
 *                                                          ▼ (no changes: escalate)           │
 *                                                      runChecks ─(fail, attempts left)───────┤
 *                                                          ▼ pass                             │
 *                                                  runReview (subgraph) ─(fix, attempts left)─┤
 *                                                          │ pass                             │
 *            escalate (gate) ◄─(escalate: blocked, unchanged, stuck, recurring,              │
 *                                  out of attempts or over budget)                            │
 *              │ retry ───────────────────────────────────────────────────────────────────────┤
 *              │ accept                                    ▼                                  │
 *              └─────────────────────────────────► explainWork                                │
 *                                                          ▼                                  │
 *                                                 approveMerge (gate) ─(fix)──────────────────┘
 *                                                     │    ▲
 *                                                     └────┘ merge didn't land
 *                                                          ▼ merge landed, or reject
 *                                                         END
 *
 * Three gates: the plan (only if risky or a criterion needs a command the
 * agent can't run), escalation and the merge. A fix verdict escalates early
 * when another round can't change the answer: the agent was blocked by a
 * denied command, changed nothing, declined a finding the reviewer raised
 * again (stuck), or a finding came back with nothing it rests on changed
 * (recurring). See `afterReview`. revise, retry and fix can bring you back to one. Each gate fits on
 * one screen.
 * `explainWork` writes a plain-language walkthrough before you decide to merge.
 */
import { withRepoMap, type FlowDeps, type LogEntry, type PlannedTask, type DiffSource } from "@flows/core";
import { buildReviewGraph } from "@flows/review";
import { Annotation, END, MemorySaver, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import {
  afterChecks,
  afterClarify,
  afterContext,
  afterResearch,
  applyShape,
  assessContext,
  clarifyTask,
  researchTask,
  afterEscalate,
  afterImplement,
  afterMerge,
  afterPlanGate,
  afterReview,
  afterRisk,
  approveMerge,
  approvePlan,
  assessRisk,
  escalate,
  implement,
  explainWork,
  makePlan,
  review,
  runChecks,
} from "./nodes";
import type { DeliveryPlan, DeliveryState } from "./state";

const concat = <T>(a: T[], b: T[]): T[] => a.concat(b);

export const DeliveryAnnotation = Annotation.Root({
  task: Annotation<PlannedTask>,
  diffSource: Annotation<DiffSource>,
  base: Annotation<string>,
  runId: Annotation<string>,
  forceShape: Annotation<boolean | undefined>,
  shadow: Annotation<boolean | undefined>,
  baseCommit: Annotation<string | undefined>,
  shape: Annotation<DeliveryState["shape"]>,
  plan: Annotation<DeliveryPlan | undefined>,
  attempts: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  attemptLimit: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  diff: Annotation<string | undefined>,
  agentNote: Annotation<string | undefined>,
  limited: Annotation<string | undefined>,
  blocked: Annotation<DeliveryState["blocked"]>,
  workdir: Annotation<string | undefined>,
  checks: Annotation<DeliveryState["checks"]>,
  flaky: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  tree: Annotation<string | undefined>,
  reviewedTree: Annotation<string | undefined>,
  review: Annotation<DeliveryState["review"]>,
  ledger: Annotation<DeliveryState["ledger"]>({ reducer: concat, default: () => [] }),
  fixNotes: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  planFeedback: Annotation<string | undefined>,
  planNotes: Annotation<string | undefined>,
  escalation: Annotation<DeliveryState["escalation"]>,
  budgetFrom: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  walkthrough: Annotation<DeliveryState["walkthrough"]>,
  mergeProblem: Annotation<string | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  outcome: Annotation<DeliveryState["outcome"]>,
  finish: Annotation<DeliveryState["finish"]>,
  pullRequest: Annotation<string | undefined>,
  log: Annotation<LogEntry[]>({ reducer: concat, default: () => [] }),
});

export function buildDeliveryGraph(deps: FlowDeps, opts: { checkpointer?: BaseCheckpointSaver } = {}) {
  const reviewGraph = buildReviewGraph(deps);

  return new StateGraph(DeliveryAnnotation)
    .addNode("assessContext", assessContext(deps))
    // Research reads the repo: the map in its prompt, and the repo tools.
    .addNode("researchTask", researchTask(withRepoMap(deps, { toolTags: ["delivery.shape"] })))
    .addNode("clarifyTask", clarifyTask)
    .addNode("applyShape", applyShape)
    .addNode("makePlan", makePlan(deps))
    .addNode("assessRisk", assessRisk(deps))
    .addNode("approvePlan", approvePlan)
    .addNode("implement", implement(deps))
    .addNode("runChecks", runChecks(deps))
    .addNode("runReview", review(deps, reviewGraph))
    .addNode("escalate", escalate(deps))
    .addNode("explainWork", explainWork(deps))
    .addNode("approveMerge", approveMerge(deps))
    .addEdge(START, "assessContext")
    .addConditionalEdges("assessContext", afterContext, ["researchTask", "makePlan"])
    .addConditionalEdges("researchTask", afterResearch, ["clarifyTask", "applyShape"])
    .addConditionalEdges("clarifyTask", afterClarify, ["researchTask", "applyShape", END])
    .addEdge("applyShape", "makePlan")
    .addEdge("makePlan", "assessRisk")
    .addConditionalEdges("assessRisk", afterRisk(deps), ["implement", "approvePlan"])
    .addConditionalEdges("approvePlan", afterPlanGate, ["makePlan", "implement", END])
    .addConditionalEdges("implement", afterImplement(deps), ["runChecks", "escalate"])
    .addConditionalEdges("runChecks", afterChecks(deps), ["runReview", "implement", "escalate"])
    .addConditionalEdges("runReview", afterReview(deps), ["explainWork", "implement", "escalate"])
    .addConditionalEdges("escalate", afterEscalate, ["implement", "explainWork", END])
    .addEdge("explainWork", "approveMerge")
    .addConditionalEdges("approveMerge", afterMerge, ["implement", "approveMerge", END])
    // Human gates need a checkpointer: that's what lets the graph pause and resume.
    .compile({ checkpointer: opts.checkpointer ?? new MemorySaver() });
}
