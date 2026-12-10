/**
 * Plain-language walkthroughs of finished work, and the project journal that
 * links them. Both live under `runs/`: they help you follow the work and are
 * not project documentation.
 */
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  changedFiles,
  filterDiff,
  reviewIgnore,
  ENGINE_ROOT, RUNS_ROOT,
  loadPrompt,
  logEntry,
  modelFor,
  render,
  writingRules,
  runDir,
  writeRunFile,
  type FlowDeps,
  type LogEntry,
  type PlannedTask,
} from "@flows/core";

export type WalkthroughInput = {
  task: PlannedTask;
  diff: string;
  runId: string;
  plan?: { summary: string; steps: string[] };
  review?: { verdict: string; reason: string };
  /**
   * The checks the pipeline ran on this work, from `delivery.checks`. The
   * walkthrough names them, so it can't claim a test runs on every check
   * when no check runs it.
   */
  checks?: { command: string; status: string }[];
  /** Git tree of the worktree the diff comes from, so a later round can tell what changed since. */
  tree?: string;
};

/** `howItWorks` is missing on runs saved before the merge gate showed it. `tree` is the worktree it explains, when there is one. */
export type Walkthrough = { path: string; gist: string; howItWorks?: string; tree?: string };

/** Diffs past this size are cut, so one huge generated file can't crowd out the rest. */
const MAX_DIFF_CHARS = 60_000;
const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "(none)");

/** The checks as the walkthrough prompt lists them, or a note that none ran. */
export function checksText(checks: WalkthroughInput["checks"]): string {
  if (!checks) return "(not recorded)";
  return checks.length ? bullets(checks.map((c) => `${c.command}: ${c.status}`)) : "(none: the pipeline ran no checks)";
}

export async function writeWalkthrough(deps: FlowDeps, input: WalkthroughInput): Promise<{ walkthrough: Walkthrough; log: LogEntry }> {
  const { task, plan, review } = input;
  const { diff, skipped } = filterDiff(input.diff, reviewIgnore(deps.config));
  const res = await deps.model.complete({
    tag: "delivery.walkthrough",
    model: modelFor(deps.config, "planner"),
    system: "You explain software changes to people who don't read code.",
    user: render(loadPrompt("delivery/walkthrough"), {
      writing_rules: writingRules("owner"),
      task: `${task.id}: ${task.title}`,
      acceptance_criteria: bullets(task.acceptanceCriteria),
      plan: plan ? `${plan.summary}\n${bullets(plan.steps)}` : "(no plan recorded)",
      review: review ? `${review.verdict}: ${review.reason}` : "(not reviewed)",
      checks: checksText(input.checks),
      files: bullets([...changedFiles(diff), ...skipped.map((f) => `${f} (generated, not shown)`)]),
      diff: diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff cut at ${MAX_DIFF_CHARS} characters]` : diff,
    }),
  });

  const body = res.text.trim();
  const path = writeRunFile(runDir(deps.config, input.runId), "walkthrough.md", `# ${task.id}: ${task.title}\n\n${body}\n`);
  return {
    walkthrough: { path, gist: gistOf(body), howItWorks: howItWorksOf(body), tree: input.tree },
    log: logEntry("delivery.walkthrough", { model: res.model, costUsd: res.costUsd }),
  };
}

/** The "In short" section, or the first paragraph when the model left it out. */
export function gistOf(markdown: string): string {
  const text = sectionOf(markdown, "In short") ?? markdown.split(/\n\s*\n/).find((p) => p.trim() && !p.trim().startsWith("#")) ?? "";
  return text.trim();
}

/**
 * The "How it works" section for the merge gate. A terminal can't draw a
 * Mermaid diagram, so each one becomes a pointer to the full text.
 */
export function howItWorksOf(markdown: string): string | undefined {
  const text = sectionOf(markdown, "How it works");
  return text?.replace(/```mermaid[\s\S]*?```/g, "(Diagram in the full text.)").trim() || undefined;
}

/** The body of one `## heading` section, up to the next one. */
function sectionOf(markdown: string, heading: string): string | undefined {
  return markdown.match(new RegExp(`^##\\s*${heading}\\s*\\n+([\\s\\S]*?)(?=\\n##\\s|(?![\\s\\S]))`, "im"))?.[1];
}

/** Adds a merged task to `runs/<project>/journal.md`, newest last. */
export function appendJournal(deps: FlowDeps, task: PlannedTask, walkthrough: Walkthrough, runId: string, followUps: string[] = []): string {
  const path = join(RUNS_ROOT, deps.config.project, "journal.md");
  const header = existsSync(path) ? "" : `# ${deps.config.project} journal\n\nOne entry per merged task. Each links to its full walkthrough.\n`;
  appendFileSync(path, `${header}${journalEntry(task, walkthrough, runId, new Date().toISOString().slice(0, 10), followUps)}`);
  return path;
}

/**
 * One journal entry. Minor findings the last review left, and findings the
 * agent declined, are listed as follow-ups: the merge leaves them unfixed,
 * and the journal is the one place that outlives the run. The next tasks
 * that depend on this one see them, and so does `flows plan --amend
 * --include-follow-ups`.
 */
export function journalEntry(task: PlannedTask, walkthrough: Walkthrough, runId: string, date: string, followUps: string[] = []): string {
  const open = followUps.length ? `\nFollow-ups the review left open:\n\n${followUps.map((f) => `- ${f}`).join("\n")}\n` : "";
  return `\n## ${task.id}: ${task.title} (${date})\n\n${walkthrough.gist}\n${open}\n[Walkthrough](${runId}/walkthrough.md)\n`;
}
