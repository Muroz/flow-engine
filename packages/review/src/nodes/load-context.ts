import { addedFiles, changedFiles, filterDiff, loadAdrs, loadStandards, logEntry, reviewIgnore, type FlowDeps } from "@flows/core";
import { REVIEWERS, roundDiff, roundScope } from "../reviewers";
import type { ReviewContext, ReviewState, ReviewUpdate } from "../state";

/**
 * Deterministic. Gathers what every reviewer needs: the diff with generated
 * files left out, the task, the ADRs it cites and all the others, the
 * standards and conventions, findings from earlier rounds and what changed
 * since the last one, with generated files left out of both diffs. In a
 * scoped later round, reviewers read only the files the round changed.
 *
 * Reads `input`. Writes `context`.
 */
export const loadContext =
  (deps: FlowDeps) =>
  async (state: ReviewState): Promise<ReviewUpdate> => {
    const filtered = filterDiff(state.input.diff, reviewIgnore(deps.config));
    const { skipped } = filtered;
    // Say what was left out, or reviewers report those files as missing.
    const diff = skipped.length
      ? `Generated files this change also adds or edits, left out to save space: ${skipped.join(", ")}\n\n${filtered.diff}`
      : filtered.diff;
    const { task, prior = [] } = state.input;
    const delta = state.input.delta === undefined ? undefined : filterDiff(state.input.delta, reviewIgnore(deps.config)).diff;
    const adrs = loadAdrs(deps.config, task?.adrRefs);
    const allAdrs = loadAdrs(deps.config);
    const files = changedFiles(diff);
    const standards = loadStandards(deps.config);
    const newAdrs = addedAdrs(state.input.diff);
    const whole: ReviewContext = { diff, files, skipped, task, adrs, allAdrs, newAdrs, conventions: deps.config.conventions, standards, prior, delta };
    const scope = deps.config.review.laterRounds === "changed" ? roundScope(whole) : undefined;
    const shown = scope ? roundDiff(diff, delta) : diff;
    const context: ReviewContext = shown === diff ? whole : { ...whole, diff: shown, fullDiff: diff };
    const skippedReviewers = scope ? Object.keys(REVIEWERS).filter((id) => !scope.reviewers.has(id)) : [];
    return {
      context,
      log: [
        logEntry("review.loadContext", {
          note:
            `${files.length} files, ${adrs.length} ADRs, ${standards.length} standards, ${Math.round(diff.length / 1000)}k characters` +
            (shown !== diff ? ` (reviewers read the ${Math.round(shown.length / 1000)}k this round touched)` : "") +
            (skippedReviewers.length ? `; this round changed ${scope!.kinds.join(", ") || "nothing"}, so ${skippedReviewers.join(", ")} sat out` : ""),
          details: skipped.length ? [`not reviewed (generated): ${skipped.join(", ")}`] : undefined,
        }),
      ],
    };
  };

/** The ids of the ADRs a diff creates, from their `docs/adr/NNNN-*.md` file names. */
export function addedAdrs(diff: string): string[] {
  return addedFiles(diff).flatMap((f) => {
    const m = /(?:^|\/)docs\/adr\/(\d{4})-[^/]*\.md$/.exec(f);
    return m ? [`ADR-${m[1]}`] : [];
  });
}
