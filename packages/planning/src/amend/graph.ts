/**
 * The amend graph: feedback on a delivered plan becomes new requirements,
 * ADRs and tasks, written into the existing plan.
 *
 *   START → loadPlan → triageFeedback → settle 🙋 ─(discard)─► END
 *                                          │ continue
 *                                          ▼
 *          refreshFeedback ─► amendRequirements → amendAdrs → amendTasks
 *                 ▲                 ▲                ▲            │
 *                 │                 └── problems ────┴────────────┤ numberAndCheck
 *                 │                    (at most 2 rounds)         ▼
 *                 │ revise                                    crossCheck
 *                 │                                               ▼
 *                 └─────────────────────────────────────── approveAmend 🙋 → emitAmend → END
 */
import { join } from "node:path";
import { docPaths, withRepoMap, type FlowDeps, type LogEntry } from "@flows/core";
import { Annotation, END, MemorySaver, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import {
  amendAdrs,
  amendRequirements,
  amendTasks,
  approveAmend,
  crossCheck,
  emitAmend,
  resolveConflicts,
  loadPlan,
  numberAndCheck,
  refreshFeedback,
  settle,
  triageFeedback,
  type AmendState,
} from "./nodes";
import type { AdrDraft, AdrVerdict, CurrentPlan, Problem, RequirementDraft, TaskDraft } from "./plan";

const last = <T>(_a: T, b: T): T => b;
const concat = <T>(a: T[], b: T[]): T[] => a.concat(b);

export const AmendAnnotation = Annotation.Root({
  feedbackPath: Annotation<string>,
  includeFollowUps: Annotation<boolean>({ reducer: last, default: () => false }),
  plan: Annotation<CurrentPlan | undefined>,
  feedback: Annotation<string | undefined>,
  items: Annotation<string[]>({ reducer: last, default: () => [] }),
  questions: Annotation<string[]>({ reducer: last, default: () => [] }),
  answers: Annotation<string>({ reducer: last, default: () => "" }),
  verdicts: Annotation<AdrVerdict[]>({ reducer: last, default: () => [] }),
  reqs: Annotation<RequirementDraft | undefined>,
  adrs: Annotation<AdrDraft[]>({ reducer: last, default: () => [] }),
  tasks: Annotation<TaskDraft | undefined>,
  problems: Annotation<Problem[]>({ reducer: last, default: () => [] }),
  conflicts: Annotation<string[]>({ reducer: last, default: () => [] }),
  settled: Annotation<string[]>({ reducer: last, default: () => [] }),
  recheck: Annotation<string[]>({ reducer: last, default: () => [] }),
  conflictRounds: Annotation<number>({ reducer: last, default: () => 0 }),
  fixRounds: Annotation<number>({ reducer: last, default: () => 0 }),
  decision: Annotation<AmendState["decision"]>,
  resolveNotes: Annotation<string | undefined>,
  emitted: Annotation<string[]>({ reducer: last, default: () => [] }),
  log: Annotation<LogEntry[]>({ reducer: concat, default: () => [] }),
});

/** Most rounds `numberAndCheck` sends back before the gate shows what's left. */
export const MAX_FIX_ROUNDS = 2;

/** discard ends the run; continue drafts the requirements. */
export const afterSettle = (s: AmendState) => (s.decision === "discard" ? END : "amendRequirements");

/**
 * Problems go back to the earliest draft that caused one, while rounds last:
 * a requirement problem redrafts everything after it too. Then the conflict
 * check and the gate.
 */
export const afterCheck = (s: AmendState) => {
  if (!s.problems.length || s.fixRounds >= MAX_FIX_ROUNDS) return "crossCheck";
  // An empty task draft for feedback that needs answers is the task step's fault: every "no task creates
  // this file" problem then follows from it. In the plugin amend, those sent the ADRs back four times.
  if (emptyTaskDraft(s)) return "amendTasks";
  if (s.problems.some((p) => p.node === "requirements")) return "amendRequirements";
  return s.problems.some((p) => p.node === "adrs") ? "amendAdrs" : "amendTasks";
};

/** No task added, updated or dropped, though there is feedback to answer. */
export const emptyTaskDraft = (s: Pick<AmendState, "items" | "tasks">) =>
  (s.items?.length ?? 0) > 0 && !!s.tasks && !s.tasks.added.length && !s.tasks.updated.length && !s.tasks.dropped.length;

/**
 * Conflicts sent back go to the task draft; otherwise the gate. `crossCheck`
 * resets the fix rounds only when it sends conflicts back, and
 * `numberAndCheck` always counts one before it, so zero means sent back.
 */
export const afterCross = (s: AmendState) => (s.fixRounds === 0 ? "amendTasks" : "approveAmend");

/** approve writes the files, revise rereads the feedback and redrafts from the requirements, discard ends the run. */
export const afterApprove = (s: AmendState) =>
  s.decision === "approve" ? "emitAmend" : s.decision === "revise" ? "refreshFeedback" : s.decision === "resolve" ? "resolveConflicts" : END;

export type AmendGraphOptions = {
  /** Where `emitAmend` writes: a proposal folder, or the artifacts folder with --write. */
  outDir: string;
  /** Where the gates write their detail files and `changes.md`. */
  detailDir: string;
  /** Where the delivery run folders live; defaults to `runs/<project>` in the engine. */
  runsDir?: string;
  checkpointer?: BaseCheckpointSaver;
};

export function buildAmendGraph(rawDeps: FlowDeps, opts: AmendGraphOptions) {
  // Every amend call sees the repo map; task drafting may also read the code, since its criteria name files and current behaviour.
  const deps = withRepoMap(rawDeps, { toolTags: ["amend.tasks"] });
  return new StateGraph(AmendAnnotation)
    .addNode("loadPlan", loadPlan(opts.runsDir)(deps))
    .addNode("triageFeedback", triageFeedback(deps))
    .addNode("settle", settle(opts.detailDir))
    .addNode("amendRequirements", amendRequirements(deps))
    .addNode("amendAdrs", amendAdrs(deps))
    .addNode("amendTasks", amendTasks(deps))
    .addNode("numberAndCheck", numberAndCheck)
    .addNode("crossCheck", crossCheck(deps))
    .addNode("approveAmend", approveAmend(opts.detailDir))
    .addNode("emitAmend", emitAmend(opts.outDir, opts.detailDir, docPaths(deps.config), join(deps.config.artifactsDir, docPaths(deps.config).tasks)))
    .addNode("refreshFeedback", refreshFeedback(deps))
    .addNode("resolveConflicts", resolveConflicts(deps))
    .addEdge(START, "loadPlan")
    .addEdge("loadPlan", "triageFeedback")
    .addEdge("triageFeedback", "settle")
    .addConditionalEdges("settle", afterSettle, ["amendRequirements", END])
    .addEdge("amendRequirements", "amendAdrs")
    .addEdge("amendAdrs", "amendTasks")
    .addEdge("amendTasks", "numberAndCheck")
    .addConditionalEdges("numberAndCheck", afterCheck, ["amendRequirements", "amendAdrs", "amendTasks", "crossCheck"])
    .addConditionalEdges("crossCheck", afterCross, ["amendTasks", "approveAmend"])
    .addConditionalEdges("approveAmend", afterApprove, ["emitAmend", "refreshFeedback", "resolveConflicts", END])
    .addEdge("resolveConflicts", "numberAndCheck")
    .addEdge("refreshFeedback", "amendRequirements")
    .addEdge("emitAmend", END)
    .compile({ checkpointer: opts.checkpointer ?? new MemorySaver() });
}
