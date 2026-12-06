import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ANCHORS, loadPrompt, writingRules, logEntry, modelFor, parseJsonReply, relevantAdrs, render, SEVERITIES, type Anchor, type FlowDeps, type Severity, type Verification } from "@flows/core";
import { decisionsText, priorText, TEST_FILE } from "../reviewers";
import type { MergedFinding, ReviewState, ReviewUpdate, VerifiedFinding } from "../state";
import { fileDiff, rank, UNCHECKED } from "./shared";

/** How much of a file the verifier reads. Big enough for most source files. */
const FILE_LIMIT = 30_000;

/** How much of each other file the verifier reads, and how many such files one call sees. */
const RELATED_LIMIT = 12_000;
const MAX_RELATED = 3;

/** Most files a second look at an unseen finding adds: the ones the verifier asked for. */
const MAX_ASKED = 4;

/** Most findings one verifier call checks. A file with more gets more calls. */
const MAX_BATCH = 5;

/**
 * Generative. One call per cited file, in parallel, checking up to five
 * findings at once. Every call repeats the ADRs, standards, writing rules
 * and the whole file, so one call per finding paid for them again on each
 * finding: in the repo-dashboard T-017 run, verifying 11 findings cost more
 * than all six reviewers together. The verifier sees what a reviewer
 * doesn't: the whole file, every ADR and standard, and earlier rounds. It
 * tries to refute each finding, and catches the ones that would undo an
 * earlier fix or break a rule another reviewer checks. Shared rules go
 * first in the prompt so the provider's prefix cache covers them across
 * calls.
 *
 * Besides the cited file, it sees the list of changed files and up to three
 * other files: the tests for the cited file when a finding comes from the
 * tests reviewer, then the changed files the findings name, since a finding
 * about wiring often rests on a second file, then unchanged files they name
 * by path, such as `package.json`.
 *
 * Reads `merged`, `context` and `input.workdir`. Writes `verified`. A
 * finding the verifier couldn't check, or couldn't see enough code to
 * judge, stays valid and unchecked. When the
 * verifier gives a fix that keeps to the rules, it replaces the reviewer's
 * suggestion. A valid finding that nothing in the task's scope asks for is
 * capped at minor (see `parseVerification`).
 */
export const verify =
  (deps: FlowDeps) =>
  async (state: ReviewState): Promise<ReviewUpdate> => {
    const merged = state.merged ?? [];
    const ctx = state.context;
    if (!merged.length || !ctx) return { verified: merged.map((f) => ({ ...f, verification: UNCHECKED("no context") })) };

    const newAdrs = ctx.newAdrs ?? [];
    const shared = {
      standards: ctx.standards.length ? ctx.standards.map((s) => `### ${s.path}\n${s.text.trim()}`).join("\n\n") : "(none)",
      conventions: ctx.conventions.length ? ctx.conventions.map((c) => `- ${c}`).join("\n") : "(none)",
      acceptance_criteria: ctx.task?.acceptanceCriteria.length ? ctx.task.acceptanceCriteria.map((c) => `- ${c}`).join("\n") : "(none)",
      out_of_scope: ctx.task?.outOfScope?.length ? ctx.task.outOfScope.map((c) => `- ${c}`).join("\n") : "(none listed)",
      prior: priorText(ctx.prior),
      new_adrs: newAdrs.length ? newAdrs.join(", ") : "none",
      // The docs reviewer judges comments by these rules, so the verifier
      // must see them too, or it drops those findings as preferences.
      writing_rules: writingRules("developer"),
    };
    // A scoped later round shows reviewers part of the diff; the verifier needs all of it.
    const diff = ctx.fullDiff ?? ctx.diff;
    const template = loadPrompt("review/verify");
    const model = modelFor(deps.config, "verifier");
    // Findings a reviewer rated minor or nit never block a merge, so they may go to a cheaper model.
    const minorModel = modelFor(deps.config, "verifierMinor");
    const modelOf = (tier: Tier) => (tier === "minor" ? minorModel : model);

    // Unchanged files the verifier may read: a regular file inside the checkout.
    const workdir = state.input.workdir;
    const exists = workdir
      ? (p: string) => {
          const full = join(workdir, p);
          return full.startsWith(join(workdir, "/")) && existsSync(full) && statSync(full).isFile();
        }
      : undefined;
    let cost = 0;
    const checkGroup = async (group: MergedFinding[], asked: string[] = [], shadow = false): Promise<VerifiedFinding[]> => {
      const file = group[0]!.file;
      const tier = tierOf(group[0]!);
      const use = shadow ? model : modelOf(tier);
      const related = [...new Set([...asked, ...group.flatMap((f) => relatedFiles(f, ctx.files, exists)).slice(0, MAX_RELATED)])];
      // The ADRs this group's findings and files call for, in full; the rest by title.
      const findingsText = group.map(findingText).join("\n");
      const decisions = ctx.task
        ? decisionsText(relevantAdrs(ctx.allAdrs, { cited: ctx.task.adrRefs, text: `${ctx.task.acceptanceCriteria.join("\n")}\n${findingsText}`, files: [...(file ? [file] : []), ...related] }), ctx.allAdrs)
        : decisionsText(ctx.allAdrs);
      const user = render(template, {
        ...shared,
        decisions,
        findings: group.map((f, i) => `### Finding ${i + 1}, from the ${f.reviewer} reviewer, rated ${f.severity}\n${findingText(f)}`).join("\n\n"),
        changed_files: ctx.files.length ? ctx.files.map((x) => `- ${x}`).join("\n") : "(none)",
        file_diff: fileDiff(diff, file, 8000),
        file_text: fileText(state.input.workdir, file),
        related_files: relatedText(state.input.workdir, diff, related),
        repo_access: repoAccess(workdir),
      });
      try {
        const res = await deps.model.complete({
          tag: "review.verify",
          model: use,
          labels: { tier: new Set(group.map(tierOf)).size > 1 ? "mixed" : tier, ...(shadow ? { shadow: "1" } : {}) },
          json: true,
          system: "You check code review findings before anyone acts on them. You are skeptical and cite evidence.",
          user,
          ...(workdir ? { readRoot: workdir } : {}),
        });
        cost += res.costUsd ?? 0;
        const verifications = parseVerifications(res.text, group.length).map((v, i) => ({ ...withoutNewAdrAnchor(v, newAdrs), model: res.model, tier: tierOf(group[i]!) }));
        return group.map((f, i) => ({ ...f, suggestion: verifications[i]!.fix ?? f.suggestion, verification: verifications[i]! }));
      } catch (e: any) {
        return group.map((f) => ({ ...f, verification: { ...UNCHECKED(String(e?.message ?? e).split("\n")[0]!), model: use, tier: tierOf(f) } }));
      }
    };
    // With two models, one tier per call, so each call goes to one model.
    const groups =
      minorModel === model ? batchByFile(merged) : [...batchByFile(merged.filter((f) => tierOf(f) === "major")), ...batchByFile(merged.filter((f) => tierOf(f) === "minor"))];
    const checked = new Map<MergedFinding, VerifiedFinding>();
    const results = await Promise.all(groups.map((g) => checkGroup(g)));
    groups.forEach((group, g) => group.forEach((f, i) => checked.set(f, results[g]![i]!)));
    // A second look for each finding the verifier couldn't see the code
    // for, with the changed files its answer names.
    const second = merged.flatMap((f) => {
      // A file it was already shown won't change its answer.
      const shown = relatedFiles(f, ctx.files, exists);
      const asked = askedFiles(checked.get(f)!.verification, f.file, ctx.files, exists).filter((x) => !shown.includes(x));
      return asked.length ? [{ f, asked }] : [];
    });
    const again = await Promise.all(second.map(({ f, asked }) => checkGroup([f], asked)));
    second.forEach(({ f }, i) => checked.set(f, again[i]![0]!));

    // A sample of the minor findings also goes to the main verifier, so the
    // two models' verdicts can be compared later. The minor model's verdict
    // still decides; the main one is recorded beside it.
    const rate = deps.config.review?.verifierShadowRate ?? 0;
    const sampled = minorModel !== model && rate > 0 ? merged.filter((f) => tierOf(f) === "minor" && sampledForShadow(f, rate)) : [];
    const shadowGroups = batchByFile(sampled);
    const shadowed = await Promise.all(shadowGroups.map((g) => checkGroup(g, [], true)));
    shadowGroups.forEach((group, g) =>
      group.forEach((f, i) => {
        const main = shadowed[g]![i]!.verification;
        const own = checked.get(f)!;
        const verdict = main.checked ? main.verdict : "unchecked";
        const ownVerdict = own.verification.checked ? own.verification.verdict : "unchecked";
        checked.set(f, { ...own, verification: { ...own.verification, shadow: { model: main.model ?? model, verdict, agrees: verdict === ownVerdict } } });
      }),
    );
    // Back in the order aggregate gave them.
    const verified: VerifiedFinding[] = merged.map((f) => checked.get(f)!);
    const minors = verified.filter((f) => f.verification.tier === "minor").length;
    const agreed = sampled.filter((f) => checked.get(f)!.verification.shadow?.agrees).length;

    const count = (v: Verification["verdict"]) => verified.filter((f) => f.verification.checked && f.verification.verdict === v).length;
    // "unchecked" also covers a finding the verifier couldn't see enough code to judge.
    const unchecked = verified.filter((f) => !f.verification.checked).length;
    return {
      verified,
      log: [
        logEntry("review.verify", {
          model,
          costUsd: cost,
          note: `${groups.length + second.length} call${groups.length + second.length === 1 ? "" : "s"}${second.length ? ` (${second.length} a second look with the files the verifier asked for)` : ""}: ${count("valid")} valid, ${count("invalid")} invalid, ${count("conflict")} conflict${unchecked ? `, ${unchecked} unchecked` : ""}` +
            (minorModel !== model && minors ? `; ${minors} minor on ${minorModel}` : "") +
            (sampled.length ? `; ${model} also checked ${sampled.length}, agreed on ${agreed}` : ""),
          details: verified.map((f) => `${f.verification.tier ?? "?"} ${f.verification.model ?? "?"}: ${f.verification.checked ? f.verification.verdict : "unchecked"}${f.verification.shadow ? ` (${f.verification.shadow.model}: ${f.verification.shadow.verdict})` : ""} | ${f.title}`),
        }),
      ],
    };
  };

/**
 * What the verifier may read beyond the files above. With a checkout it can
 * read and search the whole repo, so a finding about any file, changed or
 * not, gets settled; "unseen" is then only for code the repo doesn't hold.
 */
export function repoAccess(workdir: string | undefined): string {
  if (!workdir) return "You can read only the files shown above.";
  return [
    `THE REPO: the whole checkout is at ${workdir}, with this diff applied. You can read and search any file in it with your tools.`,
    "Before you answer \"unseen\" or rest a verdict on a file you weren't shown, read that file, such as `package.json` for a dependency or a caller for a wiring claim. A claim from an earlier round is no evidence: check it in the code.",
    "Read only what the findings need, and change nothing.",
  ].join("\n");
}

type Tier = "major" | "minor";

/** The tier a finding is checked in, by the severity its reviewer gave it. */
export const tierOf = (f: { severity: string }): Tier => (rank(f.severity as any) >= rank("major") ? "major" : "minor");

/**
 * Whether a minor finding is also checked by the main verifier, picked by a
 * hash of its file and title so a rerun of the same round picks the same ones.
 */
export function sampledForShadow(f: { file?: string; title: string }, rate: number): boolean {
  const h = createHash("sha1").update(`${f.file ?? ""}|${f.title}`).digest().readUInt32BE(0);
  return h / 2 ** 32 < rate;
}

const VERDICTS = ["valid", "invalid", "conflict"] as const;

/**
 * The verifier's answer when the finding rests on code it wasn't shown. Not
 * seeing the code is no evidence against the finding: in the repo-dashboard
 * runs, six of nine findings the verifier ruled out "because the code is
 * outside the diff" named files that were in it. Such a finding goes on
 * unchecked, so triage asks whether it is real and applies `minConfidence`.
 */
const UNSEEN = "unseen";
const UNSEEN_REASON = "the verifier couldn't see the code it rests on";

/**
 * The files an "unseen" answer asks for, other than the cited file: changed
 * ones, and with `exists`, unchanged ones it names by their path.
 * The verifier sees the cited file and at most three others, and its answer
 * names what it lacked. In the repo-dashboard runs for T-025 to T-028, every
 * file the verifier asked for was in the diff, and one of those unchecked
 * findings forced a round on its own. Any other answer asks for nothing.
 */
export function askedFiles(v: Verification, cited: string | undefined, files: string[], exists?: (path: string) => boolean): string[] {
  if (v.checked || !v.evidence.includes(UNSEEN_REASON)) return [];
  return [...namedFiles(v.evidence, files), ...(exists ? unchangedNamed(v.evidence, files, exists) : [])]
    .filter((x) => x !== cited)
    .slice(0, MAX_ASKED);
}

/**
 * The verifier's reply. A "valid" that quotes nothing counts as invalid; an
 * unreadable reply leaves the finding unchecked. Only a valid finding keeps
 * a `fix` and an `anchor`.
 *
 * The scope gate lives here, in code: a valid finding with anchor `none` is
 * real but outside what the task, the ADRs and the standards ask for, so it
 * is minor at most and can't hold up a merge. Without that cap, an edge case
 * the task never named gets the severity of its kind (a `bug` is major), and
 * each fix for it opens the next edge case. A reply with no anchor isn't
 * capped, so a verifier that forgets the field can't hide a real problem.
 */
export function parseVerification(text: string): Verification {
  return verificationOf(parseJsonReply<Reply>(text, {}));
}

type Reply = { id?: unknown; verdict?: string; evidence?: string; fix?: string; conflictsWith?: string; maxSeverity?: string; anchor?: string };

/**
 * The verdicts from one call, in the order of its findings, matched by
 * `id`. A finding the reply leaves out goes on unchecked. A reply to a
 * single finding may also be the bare verdict object.
 */
export function parseVerifications(text: string, count: number): Verification[] {
  const r = parseJsonReply<Reply & { verdicts?: unknown }>(text, {});
  const list: Reply[] = Array.isArray(r.verdicts) ? r.verdicts : count === 1 && r.verdict ? [{ ...r, id: 1 }] : [];
  return Array.from({ length: count }, (_, i) => {
    const reply = list.find((x) => Number(x?.id) === i + 1);
    return reply ? verificationOf(reply) : UNCHECKED("the verifier gave no verdict");
  });
}

/**
 * The scope gate for ADRs the diff under review adds. In T-024 of
 * repo-dashboard the agent wrote ADR-0011 and ADR-0012 to answer a finding,
 * and the next rounds raised majors that cited them, so the delivery
 * justified its own growth. A "rule" anchor whose evidence cites ADRs, all
 * of them new, becomes `none`, which caps the finding at minor. Evidence
 * that also cites an older ADR, or names no ADR (a standard), keeps it.
 */
export function withoutNewAdrAnchor(v: Verification, newAdrs: string[]): Verification {
  if (v.anchor !== "rule" || !newAdrs.length) return v;
  const cited = [...new Set(v.evidence.match(/ADR-\d{4}/g) ?? [])];
  if (!cited.length || !cited.every((id) => newAdrs.includes(id))) return v;
  const maxSeverity = v.maxSeverity && rank(v.maxSeverity) < rank("minor") ? v.maxSeverity : "minor";
  return { ...v, anchor: "none", maxSeverity };
}

function verificationOf(r: Reply): Verification {
  const evidence = String(r.evidence ?? "").trim();
  if (r.verdict === UNSEEN) return UNCHECKED(`${UNSEEN_REASON}${evidence ? ` (${evidence})` : ""}`);
  if (!VERDICTS.includes(r.verdict as any)) return UNCHECKED("the verifier gave no verdict");
  if (r.verdict === "valid" && !evidence) return { verdict: "invalid", evidence: "The verifier found no line or rule that shows the problem.", checked: true };
  const anchor = r.verdict === "valid" && ANCHORS.includes(r.anchor as Anchor) ? (r.anchor as Anchor) : undefined;
  const ruleCap = SEVERITIES.includes(r.maxSeverity as Severity) ? (r.maxSeverity as Severity) : undefined;
  const scopeCap: Severity | undefined = anchor === "none" ? "minor" : undefined;
  const maxSeverity = ruleCap && scopeCap ? (rank(ruleCap) < rank(scopeCap) ? ruleCap : scopeCap) : (ruleCap ?? scopeCap);
  return {
    verdict: r.verdict as Verification["verdict"],
    evidence,
    conflictsWith: r.verdict === "conflict" ? String(r.conflictsWith ?? "").trim() || "an unnamed rule" : undefined,
    fix: r.verdict === "valid" ? String(r.fix ?? "").trim() || undefined : undefined,
    maxSeverity,
    anchor,
    checked: true,
  };
}

/**
 * Findings grouped by the file they cite, in the order each file first
 * appears, at most `max` to a group. A finding with no file goes alone.
 */
export function batchByFile<T extends { file?: string }>(findings: T[], max = MAX_BATCH): T[][] {
  const open = new Map<string, T[]>();
  const groups: T[][] = [];
  for (const f of findings) {
    const group = f.file ? open.get(f.file) : undefined;
    if (group && group.length < max) {
      group.push(f);
      continue;
    }
    const next = [f];
    groups.push(next);
    if (f.file) open.set(f.file, next);
  }
  return groups;
}

/** The finding as the verifier reads it: title and place, rationale, suggestion and what it would undo. */
function findingText(f: MergedFinding): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "(no file)";
  return [`${f.title} (${where})`, f.rationale, f.suggestion ? `Suggestion: ${f.suggestion}` : "", f.reverses ? `Would undo: ${f.reverses}` : ""]
    .filter(Boolean)
    .join("\n");
}

/** The cited file from the checkout, when there is one. */
export function fileText(workdir: string | undefined, file: string | undefined): string {
  if (!workdir || !file) return "(not available; use the diff above)";
  const path = join(workdir, file);
  if (!path.startsWith(join(workdir, "/")) || !existsSync(path)) return "(not in the checkout; use the diff above)";
  // A finding can cite a folder, such as `e2e/`; reading it threw EISDIR and stopped the whole run.
  if (!statSync(path).isFile()) return "(a folder, not a file; use the diff above)";
  const text = readFileSync(path, "utf8");
  return text.length > FILE_LIMIT ? `${text.slice(0, FILE_LIMIT)}\n… (cut at ${FILE_LIMIT} characters)` : text;
}

/** A file path or file name, such as `src/main/openIpc.ts` or `EntryNote.test.tsx`. */
const FILE_NAME = /[\w./-]+\.[a-z]{1,5}\b/gi;

/**
 * The other changed files a finding rests on. For a finding from the tests
 * reviewer, first the changed tests for the cited file: such a finding
 * cites the code it wants tested, and without its tests the verifier can't
 * tell whether they already cover the case. In the repo-dashboard T-016
 * run, it left four of six findings unchecked for that reason. Then the
 * changed files the finding names, most often in its rationale: "main.ts
 * feeds `scannedRepos`", "the check in openIpc.ts". A name matches a
 * changed file by its path, or by its last parts.
 */
export function relatedFiles(f: Pick<MergedFinding, "file" | "title" | "rationale" | "suggestion"> & { reviewer?: string }, files: string[], exists?: (path: string) => boolean): string[] {
  const text = [f.title, f.rationale, f.suggestion ?? ""].join("\n");
  const out: string[] = f.reviewer === "tests" && f.file ? testsFor(f.file, files).slice(0, MAX_RELATED) : [];
  for (const hit of [...namedFiles(text, files), ...(exists ? unchangedNamed(text, files, exists) : [])]) {
    if (hit !== f.file && !out.includes(hit)) out.push(hit);
    if (out.length >= MAX_RELATED) break;
  }
  return out;
}

/**
 * The files a text names by their exact path in the checkout that the diff
 * doesn't change, such as `package.json`. A finding that something is
 * missing from such a file can only be judged by reading it: in T-051 of
 * repo-dashboard, "add postcss to package.json" went three rounds although
 * package.json already listed it, because the verifier saw only changed files.
 */
export function unchangedNamed(text: string, files: string[], exists: (path: string) => boolean): string[] {
  const names = [...new Set(text.match(FILE_NAME) ?? [])].map((n) => n.replace(/^\.\//, ""));
  return names.filter((n) => !n.startsWith("/") && !n.split("/").includes("..") && !files.includes(n) && exists(n));
}

/** The changed files a text names, in the order it names them. A name matches a changed file by its path, or by its last parts. */
export function namedFiles(text: string, files: string[]): string[] {
  const out: string[] = [];
  for (const name of new Set(text.match(FILE_NAME) ?? [])) {
    const hit = files.find((x) => x === name || x.endsWith(`/${name.replace(/^\.?\//, "")}`));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/**
 * The changed test files for a source file: a test file whose name starts
 * with the source file's name and a dot, such as `OrphanedNotes.test.tsx`
 * or `orchestrator.integration.test.ts`, in any folder.
 */
export function testsFor(file: string, files: string[]): string[] {
  if (TEST_FILE.test(file)) return [];
  const stem = basename(file).replace(/\.[^.]+$/, "");
  return files.filter((x) => x !== file && TEST_FILE.test(x) && basename(x).startsWith(`${stem}.`));
}

/** Each related file as it is now, or its diff when there is no checkout. */
function relatedText(workdir: string | undefined, diff: string, files: string[]): string {
  if (!files.length) return "(none)";
  return files
    .map((file) => {
      const now = workdir ? fileText(workdir, file) : "";
      const body = now && !now.startsWith("(not") ? now : fileDiff(diff, file, RELATED_LIMIT);
      return `### ${file}\n${body.length > RELATED_LIMIT ? `${body.slice(0, RELATED_LIMIT)}\n… (cut at ${RELATED_LIMIT} characters)` : body}`;
    })
    .join("\n\n");
}
