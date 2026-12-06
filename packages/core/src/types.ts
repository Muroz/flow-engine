/**
 * Shared contracts between flows.
 *
 * Flows never share in-memory state. They communicate through artifacts
 * (PRD, ADRs, tasks.yaml, diffs) and the types in this file are the shape
 * of those artifacts once loaded.
 */

// ── Planning → Delivery contract ────────────────────────────────────────────

/** One unit of work emitted by the planning flow into plan/tasks.yaml. */
export type PlannedTask = {
  id: string; // "T-014"
  title: string;
  /** Two to four sentences: what the task delivers, why, and anything it trusts or assumes. */
  description?: string;
  requirementIds: string[]; // traceability back to the PRD
  adrRefs: string[]; // decisions this task must respect, e.g. ["ADR-0001"]
  dependsOn: string[]; // DAG edges between tasks
  acceptanceCriteria: string[]; // what reviewers/verifiers check against
  /** What this task does not do, often because a later task does. Reviewers don't ask for it. */
  outOfScope?: string[];
  risk: Risk;
  estimate?: "S" | "M" | "L";
  /** `todo` until delivery merges it (`done`) or an amendment drops it (`dropped`). A task with no status is `todo`. */
  status?: TaskStatus;
  /** The issue an ad hoc task came from, which delivery comments on as the work moves. */
  issue?: IssueRef;
  /** The writing style of a task a style experiment rewrote, such as `ste`. Unset for a task as written. */
  style?: string;
};

/** A GitHub issue, as `gh` names it. */
export type IssueRef = { number: number; url: string; repo?: string };

export const TASK_STATUSES = ["todo", "done", "dropped"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type Risk = "low" | "medium" | "high";

// ── Review contract ─────────────────────────────────────────────────────────

export const SEVERITIES = ["nit", "minor", "major", "blocker"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A finding as proposed by a specialist reviewer, before triage. */
export type Finding = {
  reviewer: string; // which specialist raised it
  title: string;
  file?: string;
  line?: number;
  severity: Severity; // the reviewer's own opinion
  rationale: string;
  suggestion?: string;
  /** On a later round: the title of an earlier finding this one would undo. */
  reverses?: string;
};

/** What ties a valid finding to the task. See `Verification.anchor`. */
export const ANCHORS = ["criterion", "rule", "regression", "ordinary", "none"] as const;
export type Anchor = (typeof ANCHORS)[number];

/** What the verifier made of one finding, with the line or rule that shows it. */
export type Verification = {
  verdict: "valid" | "invalid" | "conflict";
  evidence: string;
  /** For a conflict: the ADR, standard, criterion or earlier request any fix would break. */
  conflictsWith?: string;
  /** For a valid finding whose own suggestion would break a rule: a fix that keeps to the rules. */
  fix?: string;
  /** The highest severity an ADR or standard allows for this kind of finding, or the scope gate sets. */
  maxSeverity?: Severity;
  /**
   * For a valid finding: what puts the problem in this task's scope. An
   * acceptance criterion or task requirement, an ADR clause or standard, a
   * regression, or a failure on ordinary use. `none` means nothing does, and
   * the finding can block at most as minor.
   */
  anchor?: Anchor;
  /** False when the verifier gave no usable answer and the finding went through unchecked. */
  checked: boolean;
  /** The model that gave this verdict, and the tier it checked: `minor` for findings rated minor or nit. */
  model?: string;
  tier?: "major" | "minor";
  /** The `verifier` model's verdict on the same finding, when it was sampled to compare with the minor model. */
  shadow?: { model: string; verdict: Verification["verdict"] | "unchecked"; agrees: boolean };
};

/** A finding after the judge has scored it. */
export type TriagedFinding = Finding & {
  judgedSeverity: Severity;
  /** The kind of problem the judge said this is, which sets `judgedSeverity`. */
  category?: string;
  confidence: number; // 0..1 — how sure the judge is this is a real problem; 1 once the verifier upheld it
  /** 0..1, how sure the judge is of the severity its kind sets (see `severityCertainty`). Missing for findings that skipped the judge. */
  severityCertainty?: number;
  kept: boolean; // false = filtered as noise
  alsoRaisedBy?: string[]; // other reviewers that flagged the same thing
  verification?: Verification;
};

/** One finding an earlier review round raised, and what happened to it. */
export type PriorFinding = {
  round: number;
  reviewer: string;
  severity: Severity;
  title: string;
  file?: string;
  rationale: string;
  /** sent: given to the agent to fix. declined: the agent refused it. escalated: left for you to decide. */
  status: "sent" | "declined" | "escalated";
  /** The agent's reason for declining, or what the finding conflicts with. */
  note?: string;
};

export type Verdict = "pass" | "fix" | "escalate";

// ── Provenance ──────────────────────────────────────────────────────────────

/** Written by every node. This is what lets you skip the details and still trust the result. */
export type LogEntry = {
  node: string;
  at: string; // ISO timestamp
  model?: string;
  costUsd?: number;
  note?: string;
  /** Extra lines the CLI prints under the step, such as each check's result. */
  details?: string[];
};
