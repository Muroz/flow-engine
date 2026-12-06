/**
 * Delivery flow state — one planned task, from plan to merge.
 */
import type { DiffSource, LogEntry, PlannedTask, PriorFinding, Risk, TriagedFinding, Verdict } from "@flows/core";

export type DeliveryPlan = {
  summary: string;
  steps: string[];
  risk: Risk;
  /** Acceptance criteria the agent can't meet with its allowed commands, each with the command it would need. Any opens the plan gate. */
  toolGaps?: string[];
  /** Paths the task names that don't fit the repo, from `pathGaps`. Any opens the plan gate. */
  pathGaps?: string[];
};

/** A question `shapeTask` asks you, with why it matters and the answer it recommends. */
export type ShapeQuestion = { question: string; why: string; recommended: string };

/** `shapeTask`'s work on a task that lacked context: research, questions and the draft it builds toward. */
export type ShapeState = {
  /** The task lacks context, or `--shape` asked, so it is shaped before planning. */
  needed: boolean;
  /** Research rounds so far. */
  round: number;
  /** Your answers, one per clarify round. */
  answers: string[];
  questions: ShapeQuestion[];
  feasibility: "possible" | "prerequisite" | "conflict";
  /** What the research found, each with a file and line. */
  findings: string[];
  draft?: { title: string; description?: string; acceptanceCriteria: string[]; outOfScope: string[]; risk: Risk; files: string[] };
  /** You chose to go on with the draft as it is. */
  proceed?: boolean;
  /** The draft replaced the task. */
  applied?: boolean;
};

export type CheckResult = { command: string; status: "passed" | "failed" | "not run"; seconds: number; rerun?: boolean };

export type DeliveryState = {
  // ── input ──
  task: PlannedTask;
  /** Where the "diff-file" agent gets its diff. Ignored by "claude-code". */
  diffSource: DiffSource;
  /** Branch the agent's worktree starts from and diffs against. */
  base: string;
  runId: string;
  /** `--shape`: shape the task whatever the judge says about its context. */
  forceShape?: boolean;
  /**
   * A style experiment's shadow delivery: it never merges, opens a pull
   * request, comments on an issue or writes a walkthrough. Its merge gate
   * ends the run with `outcome: "shadow"`. See `flows experiment`.
   */
  shadow?: boolean;
  /** The commit the first attempt's worktree started from. Recorded only with `experiments.enabled`, so shadow deliveries can start from the same code. */
  baseCommit?: string;
  /** Set when the task lacked context and went through `shapeTask`. */
  shape?: ShapeState;

  // ── work ──
  plan?: DeliveryPlan;
  /** Your notes from "revise" at the plan gate, for the next plan. */
  planFeedback?: string;
  /** Your notes from approving the plan. Every round's agent prompt carries them; they are instructions, not review notes. */
  planNotes?: string;
  attempts: number; // stop rule counter, across the whole run
  /** The attempt count the stop rule allows. 0 means `delivery.maxAttempts`; a retry or fix raises it by `delivery.retryAttempts`. */
  attemptLimit: number;
  diff?: string;
  /** The agent's final message from the last round. It explains an empty diff. */
  agentNote?: string;
  /**
   * Work the agent couldn't finish in the last round because a command it
   * needed was denied, with the commands Claude Code denied. A review that
   * asks for more fixes then goes to you, since another round would hit the
   * same wall.
   */
  blocked?: { items: string[]; denied: string[] };
  /** The agent's usage-limit message when the last round hit one, or empty. Such a round uses no attempt. */
  limited?: string;
  /** The agent's git worktree, when it has one. Checks run here. */
  workdir?: string;
  checks?: { passed: boolean; output: string; results: CheckResult[] };
  /** Checks that failed and then passed on a rerun, one line each, kept for the journal. */
  flaky?: string[];
  /** Git tree of the worktree after the last implement round. */
  tree?: string;
  /** Git tree the last review saw. Later rounds review what changed since. */
  reviewedTree?: string;
  /** Mapped back from the review subgraph — only what delivery needs. Conflicts are findings left for you to decide. */
  review?: {
    verdict: Verdict;
    reason: string;
    findings: TriagedFinding[];
    conflicts?: TriagedFinding[];
    report: string;
    reportPath?: string;
    /** A later round where the agent changed nothing since the last review. */
    unchanged?: boolean;
    /** Blocking findings that came back with nothing they rest on changed (`recurringFindings`), one line each. */
    recurring?: string[];
  };
  /** Every finding sent to the agent, declined by it, or left for you, across rounds. Later reviews see it. */
  ledger: PriorFinding[];
  /** What the next implementation attempt must address (from checks or review). */
  fixNotes: string[];
  /** Your answer at the last escalate gate. `abort` sets `outcome` instead. */
  escalation?: "retry" | "accept";
  /** Spend at the last retry or fix. The cost limit counts from here. */
  budgetFrom: number;
  /** Plain-language explanation of the work, written before the merge gate. */
  walkthrough?: { path: string; gist: string; howItWorks?: string; tree?: string };

  /**
   * Why the last merge at the merge gate didn't land, such as a conflict with
   * a base that moved on. Set, the gate opens again; cleared by a merge that
   * lands, a fix or a reject.
   */
  mergeProblem?: string;

  // ── result ──
  /** `shadow`: a shadow delivery reached the merge gate, which it never passes. */
  outcome?: "merged" | "rejected" | "escalated" | "pr-opened" | "shadow";
  /** `merge` or `pr`, from `--finish`; unset, `delivery.finish` decides at the merge gate. */
  finish?: "merge" | "pr";
  /** The pull request the merge gate opened, with `finish: pr`. */
  pullRequest?: string;
  log: LogEntry[];
};

export type DeliveryUpdate = Partial<DeliveryState>;
