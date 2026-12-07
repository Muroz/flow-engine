/** Helpers that more than one delivery node, or the routing, uses. */
import { costLimit, totalCost, type FlowDeps, type GateDecision, type GateRequest, type PriorFinding, type TriagedFinding } from "@flows/core";
import { rank } from "@flows/review";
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

/** Lower-case words, for comparing finding titles. */
const words = (t: string) => new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));

/**
 * Whether two finding titles name the same problem. Reviewers reword a title
 * between rounds ("the offline integration test the criterion names" became
 * "test/integration/offline.integration.test.ts"), so this compares words:
 * at least half of all the words in either title must be shared.
 */
export function similarTitle(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared || 1) >= 0.5;
}

/**
 * The blocking findings from the last review that the agent already declined
 * in an earlier round. The agent gave its reason and the reviewer raised them
 * again, so another round ends the same way; only a person can settle them.
 * In T-032 this went on for twelve rounds.
 */
export function stuckFindings(s: DeliveryState): TriagedFinding[] {
  const declined = (s.ledger ?? []).filter((p) => p.status === "declined");
  return (s.review?.findings ?? []).filter(
    (f) => rank(f.judgedSeverity) >= rank("major") && declined.some((p) => similarTitle(p.title, f.title)),
  );
}

/**
 * True when the agent declined every blocking note the last review sent, in
 * the round that just ran. Another review would raise them again, so the
 * run goes to you before paying for it. In repo-dashboard T-128, the agent
 * kept a copied schema against a valid major finding; the review of that
 * round cost about $2 and found the same finding.
 */
export function declinedAllBlocking(s: DeliveryState): boolean {
  const blocking = (s.review?.findings ?? []).filter((f) => f.kept && rank(f.judgedSeverity) >= rank("major"));
  if (!blocking.length) return false;
  const round = roundOf(s);
  const declined = (s.ledger ?? []).filter((p) => p.status === "declined" && p.round === round);
  return blocking.every((f) => declined.some((p) => similarTitle(p.title, f.title)));
}

/** The files a diff touches, from its `diff --git a/<path> b/<path>` headers. */
export function touchedFiles(diff: string): string[] {
  return [...new Set([...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap((m) => [m[1]!, m[2]!]))];
}

/**
 * The blocking findings that came back although nothing they rest on
 * changed: the review sent the same finding last round, and the agent left
 * the file it cites alone since, or the review sent it in each of the two
 * rounds before. Another round would end the same way, whatever the agent
 * wrote about it. In T-051 of repo-dashboard the same false finding came
 * back three times; this doesn't depend on the agent saying it declined.
 * `touched` is what changed since the last review, when known.
 */
export function recurringFindings(findings: TriagedFinding[], ledger: PriorFinding[], round: number, touched?: string[]): string[] {
  const sentIn = (r: number, f: TriagedFinding) => ledger.find((p) => p.round === r && p.status === "sent" && similarTitle(p.title, f.title));
  return findings
    .filter((f) => rank(f.judgedSeverity) >= rank("major"))
    .flatMap((f) => {
      const last = sentIn(round - 1, f);
      if (!last) return [];
      const cited = [...new Set([last.file, f.file].filter((x): x is string => !!x))];
      if (touched && cited.length && cited.every((file) => !touched.includes(file))) return [`${f.title} (round ${round - 1} sent it, and ${cited.join(" and ")} hasn't changed since)`];
      if (sentIn(round - 2, f)) return [`${f.title} (sent in rounds ${round - 2} and ${round - 1})`];
      return [];
    });
}

/**
 * The findings the agent declined, or the flow left for you, that no later
 * round sent again, as journal follow-ups with the reason. They are real
 * problems that merge unfixed: in repo-dashboard, T-037 declined "worktree
 * refs by index can resolve to a different worktree", the journal never
 * listed it, and T-038 paid a major round to fix it.
 */
export function openDecisions(ledger: PriorFinding[]): string[] {
  const out: string[] = [];
  ledger.forEach((p, i) => {
    if (p.status === "sent") return;
    if (ledger.slice(i + 1).some((q) => similarTitle(q.title, p.title))) return;
    const label = p.status === "declined" ? `[declined: ${p.severity}]` : `[left for you: ${p.severity}]`;
    out.push(`${label} ${p.title}${p.file ? ` (\`${p.file}\`)` : ""}${p.note ? `. Reason: ${p.note}` : ""}`);
  });
  return out;
}

/** Pause the graph and hand a GateRequest to whoever is driving it. */
export function gate(req: GateRequest): GateDecision {
  return interrupt(req) as GateDecision;
}
