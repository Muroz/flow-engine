/**
 * The amend graph's nodes. Generative nodes draft with placeholder ids;
 * `numberAndCheck` gives them real ids and checks the result in code.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  layoutText,
  adrBrief,
  adrHeading,
  loadPrompt,
  logEntry,
  modelFor,
  parseJsonReply,
  unreadableReply,
  render,
  writeRunFile,
  type FlowDeps,
  type GateDecision,
  type GateRequest,
  type LogEntry,
  type PlannedTask,
  type RelationKind,
  LEGACY_PATHS,
  type DocPaths,
  carryOverTasks,
} from "@flows/core";
import { interrupt } from "@langchain/langgraph";
import YAML from "yaml";
import { conflictText, findConflicts, type Conflict } from "../conflicts";
import { checksText } from "../quality";
import { asClauses } from "../nodes/write-adrs";
import {
  buildFiles,
  changesText,
  checkAmend,
  feedbackMapText,
  loadCurrentPlan,
  numbering,
  parseAdrVerdicts,
  renumber,
  type AdrDraft,
  type AdrVerdict,
  type AmendInput,
  type CurrentPlan,
  type Problem,
  type RequirementDraft,
  type TaskDraft,
} from "./plan";

export type AmendState = {
  feedbackPath: string;
  includeFollowUps: boolean;
  plan?: CurrentPlan;
  feedback?: string;
  items: string[];
  questions: string[];
  /** The questions asked, your answers and any revise notes, as the drafting prompts read them. */
  answers: string;
  verdicts: AdrVerdict[];
  reqs?: RequirementDraft;
  adrs: AdrDraft[];
  tasks?: TaskDraft;
  problems: Problem[];
  /** Contradictions `crossCheck` found between the drafts and the plan. They go to you at the gate, not back to a draft. */
  conflicts: string[];
  /** Conflicts `crossCheck` sent back and the task draft settled by following the plan. The gate lists them. */
  settled: string[];
  conflictRounds: number;
  /** Task ids the next `crossCheck` checks, set by a settlement so it checks only what it changed. Empty: every changed task. */
  recheck?: string[];
  fixRounds: number;
  decision?: "approve" | "revise" | "resolve" | "discard";
  /** Your choice at the approve gate for the conflicts left, which `resolveConflicts` applies. */
  resolveNotes?: string;
  emitted: string[];
  log: LogEntry[];
};

export type AmendUpdate = Partial<AmendState>;

const gate = (req: GateRequest) => interrupt(req) as GateDecision;
const numbered = (xs: string[]) => xs.map((x, i) => `${i + 1}. ${x}`).join("\n") || "(none)";
/**
 * What a draft node needs to change its last draft rather than start again:
 * the problems a check found in it, if any, then the draft itself. Without
 * the draft, every retry and every revise redrafted from nothing. In the
 * second real amend, a retry for one "names no requirement" problem lost the
 * whole docs task, and each of three revises fixed what the owner named but
 * broke a task nobody had flagged.
 */
export const problemsText = (s: Pick<AmendState, "problems" | "reqs" | "adrs" | "tasks">, node: Problem["node"], lastTasks?: TaskDraft) => {
  const mine = s.problems.filter((p) => p.node === node);
  const last = { requirements: s.reqs, adrs: s.adrs.length ? s.adrs : undefined, tasks: lastTasks ?? s.tasks }[node];
  const problems = mine.length ? `PROBLEMS IN YOUR LAST DRAFT, FIX THESE:\n${mine.map((p) => `- ${p.text}`).join("\n")}` : "";
  const draft =
    last === undefined
      ? ""
      : `YOUR LAST DRAFT. Start from it: keep everything that the problems above and the owner's latest notes don't name, ids included, and change only what they need. Requirements and decisions above may have changed since, so follow them where they differ.\n${JSON.stringify(last, null, 2)}`;
  return [problems, draft].filter(Boolean).join("\n\n");
};const reqLines = (plan: CurrentPlan) => plan.requirements.map((r) => `- ${r.id}${r.supersededBy ? ` (now ${r.supersededBy})` : ""}: ${r.text}`).join("\n");
const draftReqs = (r?: RequirementDraft) =>
  [
    ...(r?.added ?? []).map((x) => `- New ${x.id}${x.priority === "later" ? " (later)" : ""}: ${x.text}`),
    ...(r?.reworded ?? []).map((x) => `- Reworded ${x.id}: ${x.text}`),
    ...(r?.superseded ?? []).map((x) => `- ${x.id} superseded by ${x.by}`),
  ].join("\n") || "(none)";
const proposed = (plan: CurrentPlan, id: string) => plan.adrs.find((a) => a.ref.id === id);

/** The feedback file, plus the reviews' open follow-ups when asked for. */
export function feedbackText(path: string, plan: CurrentPlan, includeFollowUps: boolean): string {
  const text = readFileSync(path, "utf8");
  if (!includeFollowUps || !plan.followUps.length) return text;
  return `${text}\n\n## Follow-ups the reviews left open\n${plan.followUps.map((f) => `- ${f.taskId}: ${f.text}`).join("\n")}`;
}

/** Deterministic. Reads the feedback file and the plan as it stands. */
export const loadPlan =
  (runsDir?: string) =>
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const plan = loadCurrentPlan(deps.config, runsDir);
    const feedback = feedbackText(s.feedbackPath, plan, s.includeFollowUps);
    const done = plan.tasks.filter((t) => t.status === "done").length;
    return {
      plan,
      feedback,
      log: [
        logEntry("amend.loadPlan", {
          note: `${plan.requirements.length} requirements, ${plan.tasks.length} tasks (${done} done), ${plan.adrs.length} ADRs, ${plan.born.length} written during delivery`,
        }),
      ],
    };
  };

/** Generative. Splits the feedback into items, maps each to the plan, and drafts the questions for you. */
async function triage(deps: FlowDeps, plan: CurrentPlan, feedback: string, known: string[]) {
  const res = await deps.model.complete({
    tag: "amend.triage",
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You are a product-minded senior engineer reading feedback on a delivered app against its plan.",
    user: render(loadPrompt("planning/amend-triage"), {
      feedback,
      known: known.length ? numbered(known) : "(none)",
      requirements: reqLines(plan),
      tasks: plan.tasks.map((t) => `- ${t.id} [${t.status}] ${t.title}`).join("\n"),
      adrs: plan.adrs.map((a) => `- ${adrHeading(a.ref)} [${a.ref.status}]`).join("\n"),
    }),
  });
  const r = parseJsonReply<{ items?: { text?: unknown; touches?: unknown }[]; questions?: unknown[] }>(res.text, {});
  const seen = new Set(known);
  const items = (r.items ?? []).map((i) => String(i.text ?? "").trim()).filter((t) => t && !seen.has(t));
  const questions = (r.questions ?? []).map(String).filter(Boolean);
  return { items, questions, res };
}

export const triageFeedback =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const { items, questions, res } = await triage(deps, s.plan!, s.feedback ?? "", []);
    return { items, questions, log: [logEntry("amend.triage", { model: res.model, costUsd: res.costUsd, note: `${items.length} items, ${questions.length} questions` })] };
  };

/**
 * Generative, only when the feedback file changed. Runs before a revise
 * redrafts. Items added to the file since triage join the end of `items`,
 * so the feedback map and the check that every item has an answer cover
 * them; the items already split keep their numbers. Questions about the new
 * items go to the drafts unanswered, to settle with stated assumptions.
 */
export const refreshFeedback =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const feedback = feedbackText(s.feedbackPath, s.plan!, s.includeFollowUps);
    if (feedback === s.feedback) return { log: [logEntry("amend.refresh", { note: "feedback unchanged" })] };
    const { items, questions, res } = await triage(deps, s.plan!, feedback, s.items);
    const asked = questions.length
      ? `\n\nQuestions about the items added on revise, not answered: make reasonable assumptions and say which in the task descriptions.\n${numbered(questions)}`
      : "";
    return {
      feedback,
      items: [...s.items, ...items],
      answers: s.answers + asked,
      log: [logEntry("amend.refresh", { model: res.model, costUsd: res.costUsd, note: `${items.length} new item(s), ${questions.length} question(s)` })],
    };
  };

/**
 * Human gate. Shows the feedback items, the questions and the ADRs delivery
 * wrote. Your notes answer the questions; a line such as
 * "ADR-0012: reject, the env var is enough" or "ADR-0013: rework: ..."
 * decides one ADR, and every ADR you don't name is accepted.
 */
export const settle =
  (detailDir: string) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const plan = s.plan!;
    const born = plan.born.map((b) => `- ${b.id} (written by ${b.taskId}): ${proposed(plan, b.id)?.ref.title ?? ""}`);
    const detailPath = writeRunFile(
      detailDir,
      "amend-questions.md",
      [
        "# Before the plan changes",
        "",
        "## Feedback items",
        numbered(s.items),
        "",
        "## Questions",
        numbered(s.questions),
        "",
        "## ADRs written during delivery",
        ...(plan.born.length ? plan.born.map((b) => `### ${b.id}, written by ${b.taskId}\n\n${proposed(plan, b.id)?.text ?? ""}`) : ["(none)"]),
      ].join("\n"),
    );
    const d = gate({
      gate: "amend-settle",
      title: `Answer ${s.questions.length} question(s) and decide ${plan.born.length} ADR(s)`,
      summary: [
        `${s.items.length} feedback item(s):`,
        numbered(s.items),
        "",
        "Questions (answer in your notes):",
        numbered(s.questions),
        "",
        ...(born.length
          ? ["ADRs written during delivery. Each is accepted unless your notes say \"ADR-0012: reject, <why>\" or \"ADR-0012: rework: <what to change>\":", ...born]
          : ["No ADRs were written during delivery."]),
      ].join("\n"),
      options: ["continue", "discard"],
      detailPath,
    });
    if (d.decision === "discard") return { decision: "discard", log: [logEntry("amend.settle", { note: "discard" })] };
    const answers = [
      "Questions asked:",
      numbered(s.questions),
      "",
      "Owner's answers:",
      d.notes?.trim() || "(none given: make reasonable assumptions and say which in the task descriptions)",
    ].join("\n");
    const verdicts = parseAdrVerdicts(d.notes, plan.born);
    const counts = (v: AdrVerdict["verdict"]) => verdicts.filter((x) => x.verdict === v).length;
    return {
      answers,
      verdicts,
      log: [logEntry("amend.settle", { note: `continue; ADRs: ${counts("accept")} accepted, ${counts("reject")} rejected, ${counts("rework")} to rework` })],
    };
  };

/** Generative. New, reworded and superseded requirements, with placeholder ids. */
export const amendRequirements =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const plan = s.plan!;
    const res = await deps.model.complete({
      tag: "amend.requirements",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You are a product-minded senior engineer writing crisp, testable requirements.",
      user: render(loadPrompt("planning/amend-requirements"), {
        items: numbered(s.items),
        answers: s.answers,
        requirements: reqLines(plan),
        adrs: plan.adrs.map((a) => `- ${adrHeading(a.ref)} [${a.ref.status}]`).join("\n"),
        problems: problemsText(s, "requirements"),
      }),
    });
    const r = parseJsonReply<Partial<Record<keyof RequirementDraft, any[]>>>(res.text, {});
    const reqs: RequirementDraft = {
      added: (r.added ?? []).map((x, i) => ({
        id: /^R-new-\d+$/.test(String(x?.id)) ? String(x.id) : `R-new-${i + 1}`,
        title: String(x?.title ?? ""),
        text: String(x?.text ?? "").trim(),
        area: String(x?.area ?? "General"),
        priority: x?.priority === "later" ? "later" : "mvp",
      })),
      reworded: (r.reworded ?? []).map((x) => ({ id: String(x?.id), text: String(x?.text ?? "").trim() })).filter((x) => x.text),
      superseded: (r.superseded ?? []).map((x) => ({ id: String(x?.id), by: String(x?.by), ...(x?.note ? { note: String(x.note) } : {}) })),
    };
    return {
      reqs,
      log: [logEntry("amend.requirements", { model: res.model, costUsd: res.costUsd, note: `${reqs.added.length} new, ${reqs.reworded.length} reworded, ${reqs.superseded.length} superseded` })],
    };
  };

/** Generative. New ADRs that amend, supersede or relate to existing ones, with placeholder ids. */
export const amendAdrs =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const plan = s.plan!;
    const rework = s.verdicts.filter((v) => v.verdict === "rework");
    const res = await deps.model.complete({
      tag: "amend.adrs",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You write short Architecture Decision Records.",
      user: render(loadPrompt("planning/amend-adrs"), {
        requirements: draftReqs(s.reqs),
        items: numbered(s.items),
        answers: s.answers,
        rework: rework.length ? rework.map((v) => `- ${v.id}: ${v.note ?? "(no note)"}`).join("\n") : "(none)",
        adrs: plan.adrs.map((a) => `${adrBrief(a.ref)}\nStatus: ${a.ref.status}`).join("\n\n"),
        files: layoutText(plan.files ?? []),
        checks: checksText(deps.config.delivery?.checks ?? [], plan.scripts ?? []),
        problems: problemsText(s, "adrs"),
      }),
    });
    const r = parseJsonReply<{ adrs?: any[] }>(res.text, {});
    const adrs: AdrDraft[] = (r.adrs ?? []).map((a, i) => ({
      id: /^ADR-new-\d+$/.test(String(a?.id)) ? String(a.id) : `ADR-new-${i + 1}`,
      title: String(a?.title ?? "").trim(),
      context: String(a?.context ?? "").trim(),
      clauses: asClauses(a?.clauses),
      consequences: String(a?.consequences ?? "").trim(),
      ...(globs(a?.appliesTo).length ? { appliesTo: globs(a?.appliesTo) } : {}),
      relations: (Array.isArray(a?.relations) ? a.relations : []).map((x: any) => ({
        kind: String(x?.kind ?? "Related to") as RelationKind,
        id: String(x?.id ?? ""),
        ...(Array.isArray(x?.clauses) && x.clauses.length ? { clauses: x.clauses.map(Number).filter(Number.isFinite) } : {}),
      })),
    }));
    return { adrs, log: [logEntry("amend.adrs", { model: res.model, costUsd: res.costUsd, note: `${adrs.length} new ADRs` })] };
  };

/**
 * Feedback items per task-drafting call. A whole amendment's tasks in one
 * reply ran past the output limit: the plugin amend's 11 items came back
 * cut off three times, and Claude Code's continuation kept only the last
 * fragment. Each batch sees the tasks the earlier batches drafted.
 */
export const TASK_BATCH = 4;

/** Generative. New, updated and dropped tasks, and the answer to each feedback item, drafted `TASK_BATCH` items at a time. */
export const amendTasks =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const batches: number[][] = [];
    for (let i = 0; i < s.items.length; i += TASK_BATCH) batches.push(s.items.slice(i, i + TASK_BATCH).map((_, j) => i + j));
    if (!batches.length) batches.push([]);
    let tasks: TaskDraft = { added: [], updated: [], dropped: [], feedbackMap: [] };
    const log: LogEntry[] = [];
    const rerun = batchesToRedraft(s, batches);
    for (const [b, indexes] of batches.entries()) {
      const label = batches.length > 1 ? `batch ${b + 1} of ${batches.length}` : "";
      if (!rerun.has(b)) {
        // No problem or conflict names this batch's tasks or items: its last draft stands.
        tasks = mergeTaskDrafts(tasks, draftFor(s.tasks!, indexes, b === 0));
        log.push(logEntry("amend.tasks", { note: `${label}: kept, no problem names it` }));
        continue;
      }
      const { draft, entry } = await draftTaskBatch(deps, s, indexes, tasks, label);
      tasks = mergeTaskDrafts(tasks, draft);
      log.push(entry);
    }
    return { tasks, log };
  };

/**
 * The batches a fix round has to draft again: those whose tasks or feedback
 * items a task problem names, by real id or placeholder. In the plugin
 * amend, one problem about one task sent all three batches back. A first
 * draft, a revise (which clears the problems) or a problem that names no
 * task or item redrafts every batch.
 */
export function batchesToRedraft(s: Pick<AmendState, "plan" | "reqs" | "adrs" | "tasks" | "problems">, batches: number[][]): Set<number> {
  const all = new Set(batches.map((_, b) => b));
  const problems = s.problems.filter((p) => p.node === "tasks");
  if (!s.tasks || !problems.length) return all;
  const ids = numbering(s.plan!, s.reqs ?? { added: [], reworded: [], superseded: [] }, s.adrs, s.tasks);
  const toPlaceholder = new Map([...ids].map(([placeholder, real]) => [real, placeholder]));
  const named = new Set<string>();
  const items = new Set<number>();
  for (const p of problems) {
    const tasks = [...p.text.matchAll(/\bT-(?:new-)?\d+\b/g)].map((m) => toPlaceholder.get(m[0]) ?? m[0]);
    const its = [...p.text.matchAll(/feedback item (\d+)/g)].map((m) => Number(m[1]));
    if (!tasks.length && !its.length) return all;
    tasks.forEach((t) => named.add(t));
    its.forEach((i) => items.add(i));
  }
  const out = new Set<number>();
  batches.forEach((indexes, b) => {
    const own = draftFor(s.tasks!, indexes, b === 0);
    const touches = [...own.added, ...own.updated].some((t) => named.has(t.id)) || indexes.some((i) => items.has(i + 1));
    if (touches) out.add(b);
  });
  return out.size ? out : all;
}

/** Adds a batch's draft to the drafts so far: new tasks appended, a later update or drop of the same task winning. */
export function mergeTaskDrafts(a: TaskDraft, b: TaskDraft): TaskDraft {
  const byId = <T extends { id: string }>(xs: T[], ys: T[]) => [...xs.filter((x) => !ys.some((y) => y.id === x.id)), ...ys];
  return {
    added: byId(a.added, b.added),
    updated: byId(a.updated, b.updated),
    dropped: byId(a.dropped, b.dropped),
    feedbackMap: [...a.feedbackMap.filter((m) => !b.feedbackMap.some((n) => n.item === m.item)), ...b.feedbackMap],
  };
}

/**
 * The part of the last task draft that answers these feedback items, so a
 * batch revises its own tasks and doesn't redraft another batch's. Drops go
 * with the first batch.
 */
export function draftFor(last: TaskDraft, indexes: number[], first: boolean): TaskDraft {
  const items = new Set(indexes.map((i) => i + 1));
  const map = last.feedbackMap.filter((m) => items.has(m.item));
  const ids = new Set(map.flatMap((m) => m.answeredBy));
  return {
    added: last.added.filter((t) => ids.has(t.id)),
    updated: last.updated.filter((t) => ids.has(t.id)),
    dropped: first ? last.dropped : [],
    feedbackMap: map,
  };
}

async function draftTaskBatch(deps: FlowDeps, s: AmendState, indexes: number[], sofar: TaskDraft, label: string) {
  const plan = s.plan!;
  const rejected = s.verdicts.filter((v) => v.verdict === "reject");
  // Past every placeholder in use, including those of later batches a fix round keeps.
  const used = [...sofar.added, ...(s.tasks?.added ?? [])].map((t) => Number(/^T-new-(\d+)$/.exec(t.id)?.[1] ?? 0));
  const next = Math.max(0, ...used) + 1;
  const res = await deps.model.complete({
    tag: "amend.tasks",
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You break work into small, independently reviewable tasks with explicit dependencies.",
    user: render(loadPrompt("planning/amend-tasks"), {
      items: indexes.map((i) => `${i + 1}. ${s.items[i]}`).join("\n") || "(none)",
      drafted: sofar.added.length
        ? sofar.added.map((t) => `- ${t.id}: ${t.title} (${t.acceptanceCriteria.length} criteria; dependsOn ${t.dependsOn.join(", ") || "none"})`).join("\n")
        : "(none)",
      next_id: `T-new-${next}`,
      answers: s.answers,
      requirements: draftReqs(s.reqs),
      new_adrs: s.adrs.length ? s.adrs.map((a) => [`${a.id}: ${a.title}`, ...a.clauses.map((c, i) => `  ${i + 1}. ${c}`)].join("\n")).join("\n") : "(none)",
      rejected: !indexes.length || indexes[0] === 0 ? (rejected.length ? rejected.map((v) => `- ${v.id}: ${proposed(plan, v.id)?.ref.title ?? ""}${v.note ? ` (owner: ${v.note})` : ""}`).join("\n") : "(none)") : "(handled in an earlier batch)",
      done: plan.tasks.filter((t) => t.status === "done").map((t) => `- ${t.id}: ${t.title}`).join("\n") || "(none)",
      todo: YAML.stringify(plan.tasks.filter((t) => t.status === "todo")) || "(none)",
      files: layoutText(plan.files ?? []),
      checks: checksText(deps.config.delivery?.checks ?? [], plan.scripts ?? []),
      problems: problemsText(s, "tasks", s.tasks && indexes.length < s.items.length ? draftFor(s.tasks, indexes, indexes[0] === 0) : undefined),
    }),
  });
  const r = parseJsonReply<{ added?: any[]; updated?: any[]; dropped?: any[]; feedbackMap?: any[] }>(res.text, {});
  const broken = unreadableReply(res.text);
  const draft: TaskDraft = {
    added: (r.added ?? []).map((t, i) => asTask(t, /^T-new-\d+$/.test(String(t?.id)) ? String(t.id) : `T-new-${next + i}`)),
    updated: (r.updated ?? []).map((t) => asTask(t, String(t?.id))),
    dropped: (r.dropped ?? []).map((d) => ({ id: String(d?.id), ...(d?.reason ? { reason: String(d.reason) } : {}) })),
    feedbackMap: (r.feedbackMap ?? []).map((m) => ({
      item: Number(m?.item),
      answeredBy: Array.isArray(m?.answeredBy) ? m.answeredBy.map(String) : [],
      ...(m?.note ? { note: String(m.note) } : {}),
    })),
  };
  const prefix = label ? `${label}: ` : "";
  return {
    draft,
    entry: logEntry("amend.tasks", {
      model: res.model,
      costUsd: res.costUsd,
      note: broken ? `${prefix}no tasks: ${broken}` : `${prefix}${draft.added.length} new, ${draft.updated.length} updated, ${draft.dropped.length} dropped`,
    }),
  };
}

/** Models leave fields out or give the wrong type; fill them so checks and files never see "undefined". */
export function asTask(t: any, id: string): PlannedTask {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
  return {
    id,
    title: String(t?.title ?? "").trim(),
    ...(t?.description ? { description: String(t.description).trim() } : {}),
    requirementIds: ids(t?.requirementIds, "R"),
    adrRefs: ids(t?.adrRefs, "ADR"),
    dependsOn: ids(t?.dependsOn, "T"),
    acceptanceCriteria: list(t?.acceptanceCriteria),
    outOfScope: list(t?.outOfScope),
    risk: t?.risk === "high" || t?.risk === "low" ? t.risk : "medium",
    ...(t?.estimate === "S" || t?.estimate === "M" || t?.estimate === "L" ? { estimate: t.estimate } : {}),
  };
}

/**
 * Just the ids from a list the model wrote, such as "ADR-0017" from
 * "ADR-0017 clause 1", each once. In the first real amend the model cited
 * clauses in `adrRefs`, every task failed the id check, and the whole task
 * draft ran again for that alone.
 */
export function ids(v: unknown, prefix: "R" | "T" | "ADR"): string[] {
  const id = new RegExp(`\\b${prefix}-(?:new-)?\\d+\\b`);
  const found = (Array.isArray(v) ? v : []).map((x) => String(x).match(id)?.[0] ?? String(x).trim()).filter(Boolean);
  return [...new Set(found)];
}

/** The drafts with real ids, ready for `buildFiles`. */
export function amendInput(s: AmendState, date: string): AmendInput {
  const plan = s.plan!;
  const reqs = s.reqs ?? { added: [], reworded: [], superseded: [] };
  const tasks = s.tasks ?? { added: [], updated: [], dropped: [], feedbackMap: [] };
  const ids = numbering(plan, reqs, s.adrs, tasks);
  return {
    plan,
    reqs: renumber(reqs, ids),
    adrs: renumber(s.adrs, ids),
    tasks: renumber(tasks, ids),
    verdicts: s.verdicts,
    section: `From ${basename(s.feedbackPath)}, ${date}`,
    date,
  };
}

const today = () => new Date().toLocaleDateString("en-CA");

/** Deterministic. Gives the drafts real ids, builds the files in memory and checks them. */
export const numberAndCheck = async (s: AmendState): Promise<AmendUpdate> => {
  const x = amendInput(s, today());
  const problems = checkAmend(x, buildFiles(x), s.items.length);
  return {
    problems,
    fixRounds: s.fixRounds + 1,
    log: [logEntry("amend.numberAndCheck", { note: problems.length ? `${problems.length} problem(s): ${problems.map((p) => p.text).join("; ").slice(0, 300)}` : "all checks pass" })],
  };
};

/**
 * Tasks per conflict-check call. One call over a whole amendment's 29 tasks
 * reported a different one or two conflicts each pass, and each new one
 * cost a $5 revise: all three were in the first draft. Smaller batches, run
 * in parallel and each checked against every other task, find them at once.
 */
export const CROSS_BATCH = 6;

/** One entry per conflict, when two batches report the same one from both sides. */
export function dedupeConflicts(cs: Conflict[]): Conflict[] {
  const seen = new Set<string>();
  return cs.filter((c) => {
    const key = [c.taskId, c.conflictsWith].sort().join("|") + `|${c.text.toLowerCase().slice(0, 60)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** How many times `crossCheck` sends its conflicts back to the task draft before the gate shows what's left. */
export const MAX_CONFLICT_ROUNDS = 1;

/**
 * Generative. Once the drafts pass the checks, or the fix rounds run out,
 * looks for criteria that contradict a requirement, a decision or another
 * task. The first time, the conflicts go back to the task draft, which
 * settles each by making the task agree with the plan: the requirements and
 * ADRs hold what you decided, so following them picks no side for you. What
 * is still in conflict after that goes to the gate, with what was settled.
 */
export const crossCheck =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const x = amendInput(s, today());
    const built = buildFiles(x);
    const changed = new Set([...x.tasks.added, ...x.tasks.updated].map((t) => t.id));
    // After a settlement, only the tasks it touched need checking again.
    const toCheck = built.tasks.filter((t) => (s.recheck?.length ? s.recheck.includes(t.id) : changed.has(t.id)));
    const live = built.adrRefs.filter((a) => !/superseded|deprecated|rejected/i.test(a.status ?? ""));
    const requirements = built.requirements.filter((q) => !q.supersededBy).map((q) => `- ${q.id}: ${q.text}`).join("\n");
    // Each batch gets in full only the decisions its tasks reach, plus the ones this amendment writes.
    const written = x.adrs.map((a) => a.id);
    const batches: (typeof toCheck)[] = [];
    for (let i = 0; i < toCheck.length; i += CROSS_BATCH) batches.push(toCheck.slice(i, i + CROSS_BATCH));
    const results = await Promise.all(
      batches.map((batch) =>
        findConflicts(deps, {
          tag: "amend.conflicts",
          requirements,
          adrs: "",
          allAdrs: live,
          alwaysAdrs: written,
          tasks: batch,
          others: built.tasks.filter((t) => (t.status === "todo" || changed.has(t.id)) && !batch.includes(t)),
        }),
      ),
    );
    const r = {
      conflicts: dedupeConflicts(results.flatMap((x) => x.conflicts)),
      model: results.find((x) => x.model)?.model,
      costUsd: results.reduce((sum, x) => sum + (x.costUsd ?? 0), 0) || undefined,
    };
    const conflicts = r.conflicts.map(conflictText);
    // A run checkpointed before these fields existed has neither.
    const rounds = s.conflictRounds ?? 0;
    const sendBack = conflicts.length > 0 && rounds < MAX_CONFLICT_ROUNDS;
    const checked = `${toCheck.length} task(s) in ${batches.length} batch(es)`;
    const log = [logEntry("amend.crossCheck", { model: r.model, costUsd: r.costUsd, note: conflicts.length ? `${conflicts.length} conflict(s) in ${checked}${sendBack ? ", sent back to the task draft" : ""}` : `no conflicts in ${checked}`, details: conflicts.length ? conflicts : undefined })];
    if (!sendBack) return { conflicts, recheck: [], log };
    return {
      conflicts: [],
      settled: [...(s.settled ?? []), ...conflicts],
      conflictRounds: rounds + 1,
      recheck: [],
      fixRounds: 0,
      problems: [...s.problems, ...conflicts.map((c) => ({ node: "tasks" as const, text: `${c} Settle it in the task: make the criterion agree with the requirement, ADR clause or other task it contradicts. Never settle it by contradicting an accepted requirement, ADR or the owner's answers.` }))],
      log,
    };
  };

/** The conflicts still to settle and the ones the task draft settled, for the end of `changes.md`. */
export function conflictSections(s: Pick<AmendState, "conflicts" | "settled">): string {
  const open = s.conflicts ?? [];
  const settled = s.settled ?? [];
  return [
    open.length ? `\n## Conflicts to settle\n\nThe review would fail these tasks every round, whatever the agent does. Revise with your choice for each.\n\n${open.map((c) => `- ${c}`).join("\n")}\n` : "",
    settled.length ? `\n## Conflicts sent back to the task draft\n\nThe task draft was asked to make each task follow the plan. Revise if you'd rather change the plan.\n\n${settled.map((c) => `- ${c}`).join("\n")}\n` : "",
  ].join("");
}

/** Human gate. Shows `changes.md`; approve writes the files, revise sends your notes to the drafts, starting with the requirements. */
export const approveAmend =
  (detailDir: string) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const x = amendInput(s, today());
    const built = buildFiles(x);
    const conflicts = s.conflicts ?? [];
    const detailPath = writeRunFile(detailDir, "changes.md", changesText(x, built, s.items, s.problems) + conflictSections(s));
    const d = gate({
      gate: "amend-approve",
      title: `Approve amendment: ${x.reqs.added.length} requirement(s), ${x.adrs.length} ADR(s), ${x.tasks.added.length} new and ${x.tasks.updated.length} updated task(s)`,
      summary: [
        ...(conflicts.length
          ? [
              `${conflicts.length} conflict(s) to settle. The review would fail these tasks every round; revise with your choice for each:`,
              ...conflicts.map((c) => `  ⚡ ${c}`),
              "",
            ]
          : []),
        ...(s.settled?.length
          ? [`${s.settled.length} conflict(s) went back to the task draft, to make the task follow the plan. Any listed above as still to settle need your choice; revise if you'd rather change the plan for the others:`, ...s.settled.map((c) => `  ↺ ${c}`), ""]
          : []),
        ...(s.problems.length ? [`${s.problems.length} problem(s) left after ${s.fixRounds} round(s):`, ...s.problems.map((p) => `  ✗ ${p.text}`), ""] : []),
        ...x.tasks.added.map((t) => `+ ${t.id} [${t.risk}] ${t.title}  ← ${t.dependsOn.join(", ") || "—"}`),
        ...x.tasks.updated.map((t) => `~ ${t.id} ${t.title}`),
        ...x.tasks.dropped.map((t) => `- ${t.id} dropped${t.reason ? `: ${t.reason}` : ""}`),
        ...x.adrs.map((a) => `+ ${a.id} ${a.title}`),
        "",
        ...(conflicts.length
          ? ["resolve applies your notes to just the requirements, decision clauses and tasks the conflicts and your notes name, and the tasks that cite them, then checks the tasks it changed again. It costs one call, where revise redrafts the whole amendment."]
          : []),
        "revise sends your notes to each draft, which changes only what they name. Items you add to the feedback file first join the plan and its feedback map.",
      ].join("\n"),
      options: conflicts.length ? ["approve", "resolve", "revise", "discard"] : ["approve", "revise", "discard"],
      detailPath,
    });
    const decision = d.decision as AmendState["decision"];
    return {
      decision,
      ...(decision === "revise" ? { answers: `${s.answers}\n\nOwner's notes on the last draft:\n${d.notes ?? "(none)"}`, fixRounds: 0, problems: [], conflicts: [], settled: [], conflictRounds: 0 } : {}),
      ...(decision === "resolve" ? { resolveNotes: d.notes ?? "", answers: `${s.answers}\n\nOwner's choice on conflicts:\n${d.notes ?? "(none)"}` } : {}),
      log: [logEntry("amend.approve", { note: d.decision })],
    };
  };

/**
 * Generative. Settles the conflicts left at the approve gate the way you
 * chose, by editing only the requirements, new decision clauses and tasks
 * they or your notes name, and the tasks that cite them (`resolveScope`), in
 * one call. Then only the edited tasks are checked again. In
 * the plugin amend, two settlements by revise cost about $5.40 each,
 * because a revise redrafts requirements, ADRs and every task batch.
 *
 * Reads `conflicts`, `resolveNotes` and the drafts. Writes the drafts,
 * `recheck`, and clears the conflicts.
 */
export const resolveConflicts =
  (deps: FlowDeps) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const x = amendInput(s, today());
    const conflicts = s.conflicts ?? [];
    const pool = [...x.tasks.added, ...x.tasks.updated, ...s.plan!.tasks.filter((t) => t.status === "todo")];
    const named = resolveScope(conflicts, s.resolveNotes ?? "", pool);
    const res = await deps.model.complete({
      tag: "amend.resolve",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You edit a software plan exactly as its owner decided, changing nothing else.",
      user: render(loadPrompt("planning/amend-resolve"), {
        conflicts: conflicts.map((c) => `- ${c}`).join("\n") || "(none)",
        choice: s.resolveNotes?.trim() || "(none)",
        requirements: draftReqs(x.reqs),
        adrs: x.adrs.length ? x.adrs.map((a) => [`${a.id}: ${a.title}`, ...a.clauses.map((c, i) => `  ${i + 1}. ${c}`)].join("\n")).join("\n") : "(none)",
        tasks: YAML.stringify(pool.filter((t) => named.has(idKey(t.id)))) || "(none)",
      }),
    });
    const r = parseJsonReply<{ requirements?: any[]; adrClauses?: any[]; tasks?: any[]; notes?: string }>(res.text, {});
    const applied = applyResolution(s, r);
    return {
      ...applied.drafts,
      recheck: [...new Set([...applied.tasks, ...conflicts.map((c) => realId(c.split(":")[0]!.trim(), x.tasks.added))])],
      settled: [...(s.settled ?? []), ...conflicts.map((c) => `${c} Settled as you chose: ${s.resolveNotes?.trim() ?? ""}`)],
      conflicts: [],
      problems: [],
      fixRounds: 0,
      // What the recheck still finds goes to you, not back to a draft.
      conflictRounds: MAX_CONFLICT_ROUNDS,
      log: [
        logEntry("amend.resolve", {
          model: res.model,
          costUsd: res.costUsd,
          note: `${applied.changed.length} edit(s): ${applied.changed.join(", ") || "none"}${r.notes ? `; ${r.notes}` : ""}`,
        }),
      ],
    };
  };

/**
 * The ids a resolve may edit: every task, requirement and decision the
 * conflicts or your choice name, plus each task that cites a named
 * requirement or decision. In repo-dashboard's plugin amend, the choice
 * changed R-126 and ADR-0056 and named T-125, but resolve saw only the
 * tasks the conflicts named, so T-125's key-set test and pruning rule
 * contradicted the new plan and took two more resolve rounds, $1.81.
 * Ids are matched by number, so T-00118 in a conflict found before a
 * renumbering still names T-118.
 */
export function resolveScope(conflicts: string[], choice: string, tasks: Pick<PlannedTask, "id" | "requirementIds" | "adrRefs">[]): Set<string> {
  const named = new Set([...conflicts, choice].flatMap((c) => [...c.matchAll(/\b(?:T|R|ADR)-\d+\b/g)].map((m) => idKey(m[0]))));
  for (const t of tasks) if ([...t.requirementIds, ...t.adrRefs].some((id) => named.has(idKey(id)))) named.add(idKey(t.id));
  return named;
}

/** An id as prefix and number, so T-00118 and T-118 match. */
export const idKey = (id: string) => id.replace(/^([A-Z]+)-0*(\d)/, "$1-$2");

/** The task id a conflict names, as the drafts number it now. */
const realId = (id: string, added: { id: string }[]) => added.find((t) => idKey(t.id) === idKey(id))?.id ?? id;

/**
 * Applies a resolution's edits to the drafts, by real id: a requirement or
 * task this amendment adds keeps its placeholder, an existing requirement is
 * reworded, an existing todo task is updated, and a clause changes only in
 * a decision this amendment adds. Returns the drafts, the real ids of the
 * tasks it changed and a line per edit.
 */
export function applyResolution(
  s: Pick<AmendState, "plan" | "reqs" | "adrs" | "tasks">,
  r: { requirements?: any[]; adrClauses?: any[]; tasks?: any[] },
): { drafts: Pick<AmendState, "reqs" | "adrs" | "tasks">; tasks: string[]; changed: string[] } {
  const reqs = structuredClone(s.reqs ?? { added: [], reworded: [], superseded: [] });
  const adrs = structuredClone(s.adrs);
  const tasks = structuredClone(s.tasks ?? { added: [], updated: [], dropped: [], feedbackMap: [] });
  const ids = numbering(s.plan!, reqs, adrs, tasks);
  const placeholder = new Map([...ids].map(([p, real]) => [real, p]));
  const changed: string[] = [];
  const editedTasks: string[] = [];
  for (const q of r.requirements ?? []) {
    const real = String(q?.id ?? "");
    const text = String(q?.text ?? "").trim();
    if (!real || !text) continue;
    const id = placeholder.get(real) ?? real;
    const added = reqs.added.find((a) => a.id === id);
    if (added) added.text = text;
    else {
      const old = reqs.reworded.find((w) => w.id === id);
      if (old) old.text = text;
      else if (s.plan!.requirements.some((p) => p.id === real)) reqs.reworded.push({ id: real, text });
      else continue;
    }
    changed.push(real);
  }
  for (const c of r.adrClauses ?? []) {
    const real = String(c?.id ?? "");
    const adr = adrs.find((a) => a.id === (placeholder.get(real) ?? real));
    const n = Number(c?.clause);
    if (!adr || !Number.isInteger(n) || n < 1 || n > adr.clauses.length + 1 || !String(c?.text ?? "").trim()) continue;
    adr.clauses[n - 1] = String(c.text).trim();
    changed.push(`${real} clause ${n}`);
  }
  for (const t of r.tasks ?? []) {
    const real = String(t?.id ?? "");
    const id = placeholder.get(real) ?? real;
    const list = tasks.added.some((a) => a.id === id) ? tasks.added : tasks.updated.some((u) => u.id === id) ? tasks.updated : undefined;
    if (list) {
      const i = list.findIndex((x) => x.id === id);
      list[i] = { ...list[i]!, ...asTask(t, id), id };
    } else if (s.plan!.tasks.some((p) => p.id === real && p.status === "todo")) tasks.updated.push(asTask(t, real));
    else continue;
    changed.push(real);
    editedTasks.push(real);
  }
  return { drafts: { reqs, adrs, tasks }, tasks: editedTasks, changed };
}

/** "Applies to" globs from a model reply: strings only. */
const globs = (v: unknown): string[] => (Array.isArray(v) ? v.map((g) => String(g).trim()).filter(Boolean) : []);

/**
 * Where the feedback map goes: named after the feedback file, so two amends
 * on one day each keep their own. Named by date, the second repo-dashboard
 * amend of a day replaced the first one's map.
 */
export const mapPath = (feedbackPath: string, folder = LEGACY_PATHS.feedback) => {
  const name = basename(feedbackPath).replace(/\.md$/i, "");
  const stem = /^feedback\b/.test(name) ? name : `feedback-${name}`;
  // Under docs/flow/feedback the map sits beside its feedback file, so it needs a name of its own.
  return folder === LEGACY_PATHS.feedback ? `${folder}/${stem}.md` : `${folder}/${stem}.map.md`;
};

/** Deterministic. Writes the PRD, tasks, changed ADRs and the feedback map to `outDir`. */
export const emitAmend =
  (outDir: string, detailDir: string, paths: DocPaths = LEGACY_PATHS, currentTasks?: string) =>
  async (s: AmendState): Promise<AmendUpdate> => {
    const date = today();
    const x = amendInput(s, date);
    const built = buildFiles(x);
    // The task list may have changed while the amend ran, as merges mark tasks done.
    const now = currentTasks && existsSync(currentTasks) ? readFileSync(currentTasks, "utf8") : undefined;
    const carried = now !== undefined ? carryOverTasks(built.tasksText, s.plan!.tasksText, now) : { text: built.tasksText, notes: [] };
    const files = [
      writeRunFile(outDir, paths.prd, built.prd),
      writeRunFile(outDir, paths.tasks, carried.text),
      ...[...built.adrFiles].map(([file, text]) => writeRunFile(outDir, join(paths.adrs, file), text)),
      writeRunFile(outDir, mapPath(s.feedbackPath, paths.feedback), `# Feedback, ${date}\n\nFrom ${basename(s.feedbackPath)}: each item and what answers it.\n\n${feedbackMapText(s.items, x.tasks.feedbackMap)}\n`),
    ];
    // The same file the gate showed, so the conflicts you approved over stay on record.
    writeRunFile(detailDir, "changes.md", changesText(x, built, s.items, s.problems) + conflictSections(s));
    return {
      emitted: files,
      log: [logEntry("amend.emit", { note: `${files.length} files → ${outDir}${carried.notes.length ? `; ${carried.notes.join(", ")}` : ""}` })],
    };
  };
