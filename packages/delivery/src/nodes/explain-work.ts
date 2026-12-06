import { logEntry, type FlowDeps } from "@flows/core";
import { changeKinds } from "@flows/review";
import { treeDiff } from "../agents/claude-code";
import type { DeliveryState, DeliveryUpdate } from "../state";
import { writeWalkthrough } from "../walkthrough";

/**
 * Generative. A plain-language walkthrough of the change, written to the run
 * folder, for you to read before the merge gate. After a fix round that
 * changed only code comments, it keeps the walkthrough it already wrote:
 * the walkthrough explains what the code does, and comments don't change
 * that.
 *
 * Reads `task`, `diff`, `plan`, `review`, `checks`, `walkthrough`,
 * `workdir` and `tree`. Writes `walkthrough`.
 */
export const explainWork =
  (deps: FlowDeps) =>
  async (s: DeliveryState): Promise<DeliveryUpdate> => {
    // Nobody reads a shadow delivery's walkthrough, and its cost would skew the comparison.
    if (s.shadow) return { log: [logEntry("delivery.walkthrough", { note: "shadow delivery: no walkthrough" })] };
    if (onlyCommentsSince(s)) {
      return { log: [logEntry("delivery.walkthrough", { note: "kept the last walkthrough: nothing but comments changed since it was written" })] };
    }
    const { walkthrough, log } = await writeWalkthrough(deps, {
      task: s.task,
      diff: s.diff ?? "",
      runId: s.runId,
      plan: s.plan,
      review: s.review,
      checks: s.checks?.results,
      tree: s.tree,
    });
    return { walkthrough, log: [log] };
  };

/**
 * True when nothing but code comments changed in the worktree since the
 * last walkthrough. Without a tree to compare, or when the diff
 * can't be read, it is false, so the walkthrough is written again.
 */
export function onlyCommentsSince(s: Pick<DeliveryState, "walkthrough" | "workdir" | "tree">, diff = treeDiff): boolean {
  const from = s.walkthrough?.tree;
  if (!from || !s.tree || !s.workdir) return false;
  if (from === s.tree) return true;
  try {
    return [...changeKinds(diff(s.workdir, from, s.tree))].every((k) => k === "comments");
  } catch {
    return false;
  }
}
