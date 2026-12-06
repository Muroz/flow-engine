/**
 * Specialist reviewers.
 *
 * The important part is `view`: each specialist gets a *narrow* slice of the
 * context, rendered into its prompt. The security reviewer never sees the
 * PRD, but it does see the task's ADRs, where the trust model lives. The
 * spec reviewer sees only the ADRs its criteria name. Smaller context means
 * sharper reviews, lower cost and fewer "while I'm here" tangents.
 *
 * To add a reviewer: add an entry here, add prompts/review/<id>.md, and list
 * the id under `review.reviewers` in .flows.yaml.
 */
import { adrBrief, adrIndex, render, splitDiff, writingRules, type AdrRef, type PlannedTask, type PriorFinding } from "@flows/core";
import type { ReviewContext } from "./state";

export type ReviewerSpec = {
  id: string;
  /** Prompt file under prompts/, e.g. "review/security". */
  prompt: string;
  /** Skip this reviewer when it has nothing to check against. */
  appliesTo?: (ctx: ReviewContext) => boolean;
  /** The slice of context this reviewer is allowed to see. */
  view: (ctx: ReviewContext) => Record<string, string>;
  /** An extra rule for this reviewer in a later round, after the shared ones. */
  laterRoundRule?: string;
};

const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "(none)");

export const REVIEWERS: Record<string, ReviewerSpec> = {
  spec: {
    id: "spec",
    prompt: "review/spec",
    appliesTo: (ctx) => !!ctx.task && ctx.task.acceptanceCriteria.length > 0,
    view: (ctx) => ({
      task_scope: taskScope(ctx.task),
      acceptance_criteria: bullets(ctx.task!.acceptanceCriteria),
      decisions: decisionsText(adrsNamedIn(ctx.task!.acceptanceCriteria, ctx.allAdrs)),
      diff: ctx.diff,
    }),
  },

  correctness: {
    id: "correctness",
    prompt: "review/correctness",
    view: (ctx) => ({ diff: ctx.diff }),
  },

  security: {
    id: "security",
    prompt: "review/security",
    view: (ctx) => ({ task_scope: taskScope(ctx.task), decisions: decisionsText(ctx.adrs, ctx.allAdrs), diff: ctx.diff }),
  },

  tests: {
    id: "tests",
    prompt: "review/tests",
    view: (ctx) => ({
      changed_files: bullets(ctx.files),
      acceptance_criteria: bullets(ctx.task?.acceptanceCriteria ?? []),
      diff: ctx.diff,
    }),
  },

  architecture: {
    id: "architecture",
    prompt: "review/architecture",
    appliesTo: (ctx) => ctx.adrs.length > 0 || ctx.conventions.length > 0 || ctx.standards.some((s) => s.reviewers.includes("architecture")),
    view: (ctx) => ({
      decisions: decisionsText(ctx.adrs, ctx.allAdrs),
      conventions: bullets(ctx.conventions),
      diff: ctx.diff,
    }),
  },

  docs: {
    id: "docs",
    prompt: "review/docs",
    appliesTo: (ctx) => touchesDocs(ctx),
    view: (ctx) => ({ writing_rules: writingRules("developer"), diff: docsDiff(ctx.diff) }),
    // Without this, each reworded comment draws a finding about the new
    // wording, and the rounds never settle on prose.
    laterRoundRule:
      "Report a comment only when it is wrong: it says something the code doesn't do, names something that doesn't exist, or contradicts another comment or doc. " +
      "Don't report the wording, length or voice of a comment an earlier round asked to change.",
  },
};

/**
 * Each ADR by clause, so a finding can cite "ADR-0001 clause 3". With `all`,
 * the other ADRs follow by title only: a reviewer knows they exist without
 * reading every decision the repo has.
 */
export function decisionsText(adrs: AdrRef[], all?: AdrRef[]): string {
  const full = adrs.length ? adrs.map((a) => `### ${adrBrief(a)}`).join("\n\n") : "(none)";
  const rest = all ? adrIndex(all, adrs) : [];
  return rest.length
    ? `${full}\n\nOther decisions, by title only. They don't govern the files this change touches; cite one only after reading its clauses in the repo:\n${rest.join("\n")}`
    : full;
}

/** The task's description and what it leaves out, or "(no task)" for a bare diff. */
export function taskScope(task: PlannedTask | undefined): string {
  if (!task) return "(no task: judge the diff on its own)";
  return [
    `${task.id}: ${task.title}`,
    task.description ?? "",
    `Out of scope:\n${bullets(task.outOfScope ?? [])}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** The ADRs that acceptance criteria mention by ID, such as "as ADR-0006 scopes it" or "ADR-0001 clause 3". */
export function adrsNamedIn(criteria: string[], adrs: AdrRef[]): AdrRef[] {
  const named = new Set(criteria.join("\n").match(/ADR-\d{4}/g) ?? []);
  return adrs.filter((a) => named.has(a.id));
}

/** Earlier rounds' findings, one line each, for reviewers and the verifier. */
export function priorText(prior: PriorFinding[]): string {
  if (!prior.length) return "(none)";
  return prior
    .map((p) => {
      const where = p.file ? ` (${p.file})` : "";
      const note = p.note ? ` Note: ${p.note}` : "";
      return `- round ${p.round}, ${p.status}: [${p.severity}] ${p.title}${where}, from ${p.reviewer}. ${p.rationale}${note}`;
    })
    .join("\n");
}

/** The later-round rules, with the reviewer's own rule when it has one, or nothing on a first round. */
export function laterRound(ctx: ReviewContext, template: string, extraRule?: string): string {
  if (!ctx.prior.length) return "";
  const rules = render(template, { prior: priorText(ctx.prior), delta: ctx.delta?.trim() || "(the agent changed nothing since the last round)" });
  return `${rules.trimEnd()}${extraRule ? `\n- ${extraRule}` : ""}\n\n`;
}

const DOC_FILE = /\.(md|mdx|txt|rst)$/i;
const ADDED_COMMENT = /^\+(?!\+\+)\s*(\/\/|\/\*|\*|#(?!!))/m;

/** Doc files in full, and from code files only the hunks that add a comment. */
export function docsDiff(diff: string): string {
  return splitDiff(diff)
    .map(({ file, text }) => {
      if (DOC_FILE.test(file)) return text;
      const [header, ...hunks] = text.split(/^(?=@@ )/m);
      const commented = hunks.filter((h) => ADDED_COMMENT.test(h));
      return commented.length ? header + commented.join("") : "";
    })
    .join("");
}

/** Runs when the diff changes a doc file or adds a comment line. */
export function touchesDocs(ctx: ReviewContext): boolean {
  return ctx.files.some((f) => DOC_FILE.test(f)) || ADDED_COMMENT.test(ctx.diff);
}

/** The standards listed for one reviewer, ready for its prompt. A broken standard counts as major. */
export function standardsFor(reviewerId: string, ctx: ReviewContext): string {
  const mine = ctx.standards.filter((s) => s.reviewers.includes(reviewerId));
  if (!mine.length) return "(none)";
  return [
    "The project's own rules. A change that breaks one is a major finding; cite the file.",
    ...mine.map((s) => `### ${s.path}\n${s.text.trim()}`),
  ].join("\n\n");
}

/**
 * Reviewers enabled in config that apply to this context. With
 * `laterRounds: "changed"`, a later round keeps only the ones `roundScope`
 * picks.
 */
export function activeReviewers(ids: string[], ctx: ReviewContext, laterRounds: "changed" | "all" = "all"): ReviewerSpec[] {
  const scope = laterRounds === "changed" ? roundScope(ctx) : undefined;
  return ids
    .map((id) => REVIEWERS[id])
    .filter((r): r is ReviewerSpec => !!r && (r.appliesTo?.(ctx) ?? true) && (!scope || scope.reviewers.has(r.id)));
}

/** What a later round changed, by the reviewer whose area it is. */
export type ChangeKind = "code" | "tests" | "comments" | "docs" | "adr";

export const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!!)|<!--)/;

/** The kinds of change in a diff: ADR files, other doc files, comment-only edits, test code or other code. */
export function changeKinds(diff: string): Set<ChangeKind> {
  const kinds = new Set<ChangeKind>();
  for (const { file, text } of splitDiff(diff)) {
    if (DOC_FILE.test(file)) {
      kinds.add(/(^|\/)docs\/adr\//.test(file) ? "adr" : "docs");
      continue;
    }
    const changed = text
      .split("\n")
      .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l))
      .map((l) => l.slice(1))
      .filter((l) => l.trim());
    if (!changed.length) continue;
    if (changed.every((l) => COMMENT_LINE.test(l))) kinds.add("comments");
    else kinds.add(TEST_FILE.test(file) ? "tests" : "code");
  }
  return kinds;
}

/** Who reviews each kind of change in a later round, beyond the reviewers with a finding from the last round. */
const REVIEWERS_FOR: Record<ChangeKind, string[]> = {
  code: ["correctness", "security", "tests"],
  tests: ["tests"],
  comments: ["docs"],
  docs: ["docs"],
  adr: ["architecture", "docs"],
};

const NEW_FILE = /^new file mode /m;
const IMPORT_LINE = /^[+-]\s*(import\b|export\s+(\*|\{[^}]*\})\s+from\b|(const|let|var)\s+.+=\s*require\()/m;

/**
 * Which reviewers a later round needs, or undefined on a first round or when
 * the change since the last round is unknown. They are the reviewers whose
 * area the changes touch, plus each reviewer with a finding from the last
 * round, so it can check the fix.
 *
 * Spec runs every round, since any fix can change how the work meets a
 * criterion: in the repo-dashboard T-017 run, a third round removed the
 * assertion a timing criterion rested on while spec sat out. On the round's
 * part of the diff it costs little. A code change gets correctness,
 * security and tests. Architecture joins when the round adds a file or
 * changes an import, the changes that can cross a boundary; docs joins
 * when it adds a comment.
 *
 * A round after one that sent nothing back, such as a fix round for a merge
 * conflict, is scoped too: the earlier round reviewed the whole change, so
 * only what changed since needs reading.
 */
export function roundScope(ctx: ReviewContext): { kinds: ChangeKind[]; reviewers: Set<string> } | undefined {
  if (ctx.delta === undefined) return undefined;
  const kinds = changeKinds(ctx.delta);
  const last = Math.max(0, ...ctx.prior.map((p) => p.round));
  const reviewers = new Set([
    "spec",
    ...[...kinds].flatMap((k) => REVIEWERS_FOR[k]),
    ...(kinds.has("code") && (NEW_FILE.test(ctx.delta) || IMPORT_LINE.test(ctx.delta)) ? ["architecture"] : []),
    ...(kinds.has("code") && ADDED_COMMENT.test(ctx.delta) ? ["docs"] : []),
    ...ctx.prior.filter((p) => p.round === last && p.status !== "escalated").map((p) => p.reviewer),
  ]);
  return { kinds: [...kinds], reviewers };
}

/**
 * The part of the task's diff a later round shows its reviewers: the files
 * the round changed, in full, under a line naming the files earlier rounds
 * reviewed and the agent left alone since. Reviewers still see each changed
 * file's whole change, so a fix reads in place, without paying to re-read
 * the files nobody touched. A first round, or an unknown change, gets the
 * whole diff.
 */
export function roundDiff(diff: string, delta: string | undefined): string {
  if (delta === undefined) return diff;
  const touched = new Set(splitDiff(delta).map((p) => p.file));
  const parts = splitDiff(diff);
  const kept = parts.filter((p) => touched.has(p.file));
  const left = parts.filter((p) => !touched.has(p.file)).map((p) => p.file);
  if (!left.length) return diff;
  const start = diff.search(/^diff --git /m);
  const head = start > 0 ? diff.slice(0, start) : "";
  const note = `Files earlier rounds reviewed and this round left alone, not shown: ${left.join(", ")}\n\n`;
  return `${head}${note}${kept.map((p) => p.text).join("")}`;
}
