/**
 * Deterministic half of amend mode: read the plan as it stands, give the
 * model's drafts real ids, build the new plan files from the old ones, and
 * check the result. The model only drafts; every rule here is code.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gateGaps, repoScripts } from "../quality";
import { adrBodyEdits, unenforcedRules } from "../summaries";
import {
  addRelationText,
  adrsAddedBy,
  allAdrs,
  appendTasksText,
  checkAdrs,
  ENGINE_ROOT,
  INVERSE,
  loadJournal,
  loadTasks,
  mentionedPaths,
  namedPaths,
  parseAdrText,
  pathGaps,
  renderAdr,
  replaceTaskText,
  RELATION_KINDS,
  repoFiles,
  setAdrStatusText,
  setTaskStatusText,
  slugify,
  tasksPath,
  type AdrRef,
  type AdrRelation,
  type PlannedTask,
  type ProjectConfig,
  type RelationKind,
  docPaths,
} from "@flows/core";

// ── The plan as it stands ───────────────────────────────────────────────────

export type PlanRequirement = { id: string; text: string; supersededBy?: string };

export type CurrentAdr = { ref: AdrRef; text: string; file: string };

/** An ADR a delivery wrote, found in the merged run's diff. */
export type BornAdr = { id: string; taskId: string };

export type CurrentPlan = {
  prd: string;
  requirements: PlanRequirement[];
  tasksText: string;
  /** Every task, with `done` filled in from the journal where `tasks.yaml` has no status yet. */
  tasks: PlannedTask[];
  /** Tasks the journal shows as merged but `tasks.yaml` doesn't mark done; amend mode writes their status. */
  unmarkedDone: string[];
  adrs: CurrentAdr[];
  born: BornAdr[];
  followUps: { taskId: string; text: string }[];
  /** The files git tracks in the repo, so drafts name real paths. Empty when git can't answer. */
  files?: string[];
  /** The repo's package.json scripts, as "name: command" lines, so drafts know which checks exist. */
  scripts?: string[];
};

/** `- R-12: text` and `- R-33 (now R-44, as fetch on refresh): text` lines, anywhere in the PRD. */
export function parseRequirements(prd: string): PlanRequirement[] {
  return [...prd.matchAll(/^- (R-\d+)(?: \(([^)]*)\))?: (.*)$/gm)].map((m) => {
    const by = m[2]?.match(/now (R-\d+)/)?.[1];
    return { id: m[1]!, text: m[3]!.trim(), ...(by ? { supersededBy: by } : {}) };
  });
}

/**
 * Reads the PRD, tasks, ADRs, journal and the merged delivery runs. `runsDir`
 * is where each run folder lives; tests point it at a fixture.
 */
export function loadCurrentPlan(config: ProjectConfig, runsDir = join(ENGINE_ROOT, "runs", config.project)): CurrentPlan {
  const prdPath = join(config.artifactsDir, docPaths(config).prd);
  const prd = existsSync(prdPath) ? readFileSync(prdPath, "utf8") : "# PRD\n";
  const tasksText = existsSync(tasksPath(config)) ? readFileSync(tasksPath(config), "utf8") : "tasks:\n";
  const journal = loadJournal(config);
  const merged = new Set(journal.map((j) => j.taskId));
  const explicit = new Set([...tasksText.matchAll(/^  - id: (\S+)\n    status: /gm)].map((m) => m[1]!));
  const unmarkedDone: string[] = [];
  const tasks = loadTasks(config).map((t) => {
    if (explicit.has(t.id) || !merged.has(t.id)) return t;
    unmarkedDone.push(t.id);
    return { ...t, status: "done" as const };
  });
  const adrs = allAdrs(config).map((ref) => ({ ref, text: readFileSync(ref.path, "utf8"), file: basename(ref.path) }));
  const done = tasks.filter((t) => t.status === "done").map((t) => t.id);
  return {
    prd,
    requirements: parseRequirements(prd),
    tasksText,
    tasks,
    unmarkedDone,
    adrs,
    // Only a proposed ADR still waits for your answer: one you accepted, or that a later ADR superseded, is settled.
    born: bornAdrs(runsDir, done, new Set(adrs.filter((a) => a.ref.status === "proposed").map((a) => a.ref.id)), docPaths(config).adrs),
    followUps: journal.flatMap((j) => j.followUps.map((text) => ({ taskId: j.taskId, text }))),
    files: repoFiles(config.repoDir),
    scripts: repoScripts(config.repoDir),
  };
}

/** ADRs that each done task's last merged run added, read from its saved diff. */
export function bornAdrs(runsDir: string, doneTasks: string[], known: Set<string>, adrFolder = "docs/adr"): BornAdr[] {
  if (!existsSync(runsDir)) return [];
  const runs = readdirSync(runsDir).sort();
  return doneTasks.flatMap((taskId) => {
    const dir = runs.filter((r) => r.endsWith(`-deliver-${taskId}`)).reverse().find((r) => outcome(join(runsDir, r)) === "merged");
    if (!dir) return [];
    const state = JSON.parse(readFileSync(join(runsDir, dir, "state.json"), "utf8"));
    return adrsAddedBy(String(state.diff ?? ""), adrFolder)
      .filter((id) => known.has(id))
      .map((id) => ({ id, taskId }));
  });
}

function outcome(dir: string): string | undefined {
  const file = join(dir, "state.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")).outcome;
  } catch {
    return undefined;
  }
}

// ── What the model drafts ───────────────────────────────────────────────────

export type NewRequirement = { id: string; title?: string; text: string; area?: string; priority?: "mvp" | "later" };

export type RequirementDraft = {
  added: NewRequirement[];
  reworded: { id: string; text: string }[];
  superseded: { id: string; by: string; note?: string }[];
};

export type AdrDraft = {
  id: string;
  title: string;
  context: string;
  clauses: string[];
  consequences: string;
  relations: AdrRelation[];
  appliesTo?: string[];
};

export type TaskDraft = {
  added: PlannedTask[];
  updated: PlannedTask[];
  dropped: { id: string; reason?: string }[];
  feedbackMap: { item: number; answeredBy: string[]; note?: string }[];
};

/** Your answer for each ADR delivery wrote. One that isn't named is accepted. */
export type AdrVerdict = { id: string; verdict: "accept" | "reject" | "rework"; note?: string };

/** Lines such as "ADR-0012: reject, the env var is enough" in your notes at the first gate. */
export function parseAdrVerdicts(notes: string | undefined, born: BornAdr[]): AdrVerdict[] {
  const said = new Map<string, AdrVerdict>();
  for (const m of (notes ?? "").matchAll(/(ADR-\d{4})\s*[:-]\s*(accept|reject|rework)\b[\s,:.-]*(.*)$/gim)) {
    said.set(m[1]!.toUpperCase(), { id: m[1]!.toUpperCase(), verdict: m[2]!.toLowerCase() as AdrVerdict["verdict"], ...(m[3]?.trim() ? { note: m[3].trim() } : {}) });
  }
  return born.map((b) => said.get(b.id) ?? { id: b.id, verdict: "accept" });
}

// ── Numbering ───────────────────────────────────────────────────────────────

const highest = (ids: string[], prefix: string, width = 0) =>
  ids.reduce((n, id) => {
    const m = id.match(new RegExp(`^${prefix}-(\\d+)$`));
    return m ? Math.max(n, Number(m[1])) : n;
  }, width);

/**
 * Real ids for every placeholder ("R-new-2", "ADR-new-1", "T-new-3"), after
 * the highest id the plan already uses, in the order the drafts list them.
 */
export function numbering(plan: CurrentPlan, reqs: RequirementDraft, adrs: AdrDraft[], tasks: TaskDraft): Map<string, string> {
  const ids = new Map<string, string>();
  // A superseded marker can name an id no line defines yet ("now R-44"), so it counts too.
  let r = highest(plan.requirements.flatMap((x) => [x.id, ...(x.supersededBy ? [x.supersededBy] : [])]), "R");
  let a = highest(plan.adrs.map((x) => x.ref.id), "ADR");
  let t = highest(plan.tasks.map((x) => x.id), "T");
  // Only planned ids set the width: an ad hoc id such as A-384 counted as five digits and made T-00116.
  const width = Math.max(3, ...plan.tasks.flatMap((x) => /^T-(\d+)$/.exec(x.id)?.[1]?.length ?? []));
  for (const x of reqs.added) if (/^R-new-\d+$/.test(x.id) && !ids.has(x.id)) ids.set(x.id, `R-${++r}`);
  for (const x of adrs) if (/^ADR-new-\d+$/.test(x.id) && !ids.has(x.id)) ids.set(x.id, `ADR-${String(++a).padStart(4, "0")}`);
  for (const x of tasks.added) if (/^T-new-\d+$/.test(x.id) && !ids.has(x.id)) ids.set(x.id, `T-${String(++t).padStart(width, "0")}`);
  return ids;
}

/** Every placeholder in every string of a value, replaced by its real id. */
export function renumber<T>(value: T, ids: Map<string, string>): T {
  const swap = (s: string) => s.replace(/\b(?:R|T|ADR)-new-\d+\b/g, (p) => ids.get(p) ?? p);
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? swap(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(value) as T;
}

// ── Building the new files ──────────────────────────────────────────────────

export type AmendInput = {
  plan: CurrentPlan;
  reqs: RequirementDraft;
  adrs: AdrDraft[];
  tasks: TaskDraft;
  verdicts: AdrVerdict[];
  /** "Release from qa/feedback-2026-11-30.md", the PRD heading for new requirements. */
  section: string;
  date: string;
};

export type AmendFiles = {
  prd: string;
  tasksText: string;
  /** ADR file name to its new text: every new ADR and every existing one that changed. */
  adrFiles: Map<string, string>;
  /** Links the other ADR didn't record, added so both sides agree, as "ADR-0008: Related to ADR-0011". */
  repaired: string[];
  /** Every task and ADR after the change, for checks and the gate. */
  tasks: PlannedTask[];
  adrRefs: AdrRef[];
  requirements: PlanRequirement[];
};

const adrFileName = (id: string, title: string) => `${id.slice(4)}-${slugify(title)}.md`;

/** The new PRD, tasks and ADR files. Inputs must already carry real ids (`renumber`). */
export function buildFiles(x: AmendInput): AmendFiles {
  const { plan } = x;
  // PRD: reword and supersede in place, then add the new section before "## Later".
  let prd = plan.prd;
  for (const r of x.reqs.reworded) prd = prd.replace(new RegExp(`^(- ${r.id}(?: \\([^)]*\\))?: ).*$`, "m"), (_m, head: string) => `${head}${r.text}`);
  for (const s of x.reqs.superseded) {
    prd = prd.replace(new RegExp(`^- ${s.id}(?: \\([^)]*\\))?: `, "m"), `- ${s.id} (now ${s.by}${s.note ? `, ${s.note}` : ""}): `);
  }
  const line = (r: NewRequirement) => `- ${r.id}: ${r.text}`;
  const mvp = x.reqs.added.filter((r) => r.priority !== "later");
  const later = x.reqs.added.filter((r) => r.priority === "later");
  if (mvp.length) prd = insertSection(prd, `## ${x.section}\n${mvp.map(line).join("\n")}\n`);
  if (later.length) prd = appendToSection(prd, "Later", later.map(line).join("\n"));

  // Tasks: status for merged tasks the file doesn't mark yet, then updates, drops and new tasks.
  let tasksText = plan.tasksText;
  for (const id of plan.unmarkedDone) tasksText = setTaskStatusText(tasksText, id, "done");
  const todo = new Set(plan.tasks.filter((t) => t.status === "todo").map((t) => t.id));
  for (const t of x.tasks.updated) if (todo.has(t.id)) tasksText = replaceTaskText(tasksText, { ...t, status: "todo" });
  for (const d of x.tasks.dropped) if (todo.has(d.id)) tasksText = setTaskStatusText(tasksText, d.id, "dropped");
  const added = x.tasks.added.map((t) => ({ ...t, status: "todo" as const }));
  if (added.length) tasksText = appendTasksText(tasksText, added);
  const updated = new Map(x.tasks.updated.filter((t) => todo.has(t.id)).map((t) => [t.id, t]));
  const dropped = new Set(x.tasks.dropped.filter((d) => todo.has(d.id)).map((d) => d.id));
  const tasks = [
    ...plan.tasks.map((t) => (dropped.has(t.id) ? { ...t, status: "dropped" as const } : updated.has(t.id) ? { ...updated.get(t.id)!, status: "todo" as const } : t)),
    ...added,
  ];

  // ADRs: statuses first, then the new ADRs and the other side of each link.
  const texts = new Map(plan.adrs.map((a) => [a.ref.id, a.text]));
  const files = new Map(plan.adrs.map((a) => [a.ref.id, a.file]));
  const changed = new Set<string>();
  const set = (id: string, text: string) => {
    if (texts.get(id) !== text) changed.add(id);
    texts.set(id, text);
  };
  const verdict = new Map(x.verdicts.map((v) => [v.id, v.verdict]));
  const doneRefs = new Set(plan.tasks.filter((t) => t.status === "done").flatMap((t) => t.adrRefs));
  for (const a of plan.adrs) {
    if (a.ref.status !== "proposed") continue;
    const v = verdict.get(a.ref.id);
    if (v === "reject") set(a.ref.id, setAdrStatusText(texts.get(a.ref.id)!, "Deprecated"));
    else if (v === "accept" || (!v && doneRefs.has(a.ref.id))) set(a.ref.id, setAdrStatusText(texts.get(a.ref.id)!, "Accepted"));
  }
  for (const a of x.adrs) files.set(a.id, adrFileName(a.id, a.title));
  const link = (id: string) => `[${id}](${files.get(id) ?? `${id.slice(4)}.md`})`;
  const clauseText = (c?: number[]) => (c?.length ? ` clause${c.length > 1 ? "s" : ""} ${c.join(", ")}` : "");
  // Links between two new ADRs are written on both, from either side.
  const newRelations = new Map(x.adrs.map((a) => [a.id, [...a.relations]]));
  for (const a of x.adrs) {
    for (const r of a.relations) {
      const other = newRelations.get(r.id);
      if (other && !other.some((o) => o.id === a.id && o.kind === INVERSE[r.kind])) other.push({ kind: INVERSE[r.kind], id: a.id, ...(r.clauses ? { clauses: r.clauses } : {}) });
    }
  }
  for (const a of x.adrs) {
    const relations = newRelations.get(a.id)!;
    texts.set(
      a.id,
      renderAdr({
        id: a.id,
        title: a.title,
        date: x.date,
        relations: relations.map((r) => ({ ...r, file: files.get(r.id) })),
        context: a.context,
        clauses: a.clauses,
        consequences: a.consequences,
        appliesTo: a.appliesTo,
      }),
    );
    changed.add(a.id);
    for (const r of relations) {
      if (newRelations.has(r.id) || !texts.has(r.id)) continue;
      let other = addRelationText(texts.get(r.id)!, `- ${INVERSE[r.kind]} ${link(a.id)}${clauseText(r.clauses)}`);
      if (r.kind === "Supersedes") other = setAdrStatusText(other, `Superseded by ${link(a.id)}`);
      set(r.id, other);
    }
  }
  // A link only one side records, such as one a delivery wrote, gets its other side.
  const repaired: string[] = [];
  const parsed = () => new Map([...texts.entries()].map(([id, text]) => [id, parseAdrText(text, files.get(id)!)]));
  const refs = parsed();
  for (const a of refs.values()) {
    for (const r of a.relations) {
      const other = refs.get(r.id);
      if (!other || other.relations.some((o) => o.id === a.id && o.kind === INVERSE[r.kind])) continue;
      const kind = INVERSE[r.kind];
      set(r.id, addRelationText(texts.get(r.id)!, `- ${kind} ${link(a.id)}${clauseText(r.clauses)}`));
      other.relations.push({ kind, id: a.id, ...(r.clauses ? { clauses: r.clauses } : {}) });
      repaired.push(`${r.id}: ${kind} ${a.id}${clauseText(r.clauses)}`);
    }
  }

  const adrFiles = new Map([...changed].map((id) => [files.get(id)!, texts.get(id)!]));
  const adrRefs = [...parsed().values()];

  return { prd, tasksText, adrFiles, repaired, tasks, adrRefs, requirements: parseRequirements(prd) };
}

/** A new `## ` section before "## Later", or before "## Architecture", or at the end. */
function insertSection(prd: string, section: string): string {
  for (const heading of ["Later", "Architecture"]) {
    const at = prd.search(new RegExp(`^## ${heading}\\b`, "m"));
    if (at >= 0) return `${prd.slice(0, at)}${section}\n${prd.slice(at)}`;
  }
  return `${prd.replace(/\n*$/, "\n\n")}${section}`;
}

/** Lines at the end of a `## ` section, or a new section when there is none. */
function appendToSection(prd: string, heading: string, lines: string): string {
  const m = new RegExp(`^## ${heading}\\b.*\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))`, "m").exec(prd);
  if (!m) return insertSection(prd, `## ${heading}\n${lines}\n`);
  const end = m.index + m[0].length;
  return `${prd.slice(0, end).replace(/\n*$/, "\n")}${lines}\n${prd.slice(end)}`;
}

// ── Checks ──────────────────────────────────────────────────────────────────

/** Where a problem goes back to: the node whose draft caused it. */
export type Problem = { node: "requirements" | "adrs" | "tasks"; text: string };

/**
 * Every rule amend mode keeps, checked on the built files: ids that exist, no
 * dependency cycle, done tasks untouched, every new task with criteria and
 * an out-of-scope list, every feedback item answered, and ADRs that pass
 * `checkAdrs`.
 */
const RELATION_LINE = /\b(Amended by|Amends|Superseded by|Supersedes|Relations)\b/;

/**
 * True for a task whose work is only relation lines in ADRs: its title or
 * description names a relation line, and every file it names is an ADR. The
 * amendment writes those lines into the ADRs it amends or supersedes on
 * approval.
 */
export function relationsOnly(t: Pick<PlannedTask, "title" | "description" | "acceptanceCriteria">): boolean {
  if (!RELATION_LINE.test(`${t.title}\n${t.description ?? ""}`)) return false;
  const paths = mentionedPaths([t.title, t.description ?? "", ...(t.acceptanceCriteria ?? [])].join("\n"));
  return paths.length > 0 && paths.every((p) => /(^|\/)(adr|adrs|decisions)\/[^/]+\.md$/.test(p));
}

export function checkAmend(x: AmendInput, built: AmendFiles, itemCount: number): Problem[] {
  const problems: Problem[] = [];
  const reqIds = new Set(built.requirements.map((r) => r.id));
  const taskIds = new Set(built.tasks.map((t) => t.id));
  const adrIds = new Set(built.adrRefs.map((a) => a.id));
  const status = new Map(x.plan.tasks.map((t) => [t.id, t.status]));
  const placeholder = /\b(?:R|T|ADR)-new-\d+\b/;

  for (const r of [...x.reqs.reworded, ...x.reqs.superseded]) {
    if (!x.plan.requirements.some((p) => p.id === r.id)) problems.push({ node: "requirements", text: `${r.id} isn't in the PRD, so it can't be reworded or superseded` });
  }
  for (const s of x.reqs.superseded) if (!reqIds.has(s.by)) problems.push({ node: "requirements", text: `${s.id} is superseded by ${s.by}, which doesn't exist` });

  for (const t of [...x.tasks.updated, ...x.tasks.dropped]) {
    const st = status.get(t.id);
    if (st !== "todo") problems.push({ node: "tasks", text: `${t.id} is ${st ?? "not in the plan"}; only a todo task can be updated or dropped` });
  }
  for (const t of [...x.tasks.added, ...x.tasks.updated]) {
    const where = `${t.id} (${t.title})`;
    if (!t.acceptanceCriteria?.length) problems.push({ node: "tasks", text: `${where} has no acceptance criteria` });
    if (!t.outOfScope?.length) problems.push({ node: "tasks", text: `${where} has no out-of-scope list` });
    if (t.estimate === "L") problems.push({ node: "tasks", text: `${where} is size L; split it into S or M tasks that depend on each other, with any new test harness in its own task first` });
    for (const c of adrBodyEdits(t.acceptanceCriteria ?? [], x.plan.adrs.map((a) => a.ref.id))) {
      problems.push({ node: "tasks", text: `${where}: "${c}" changes an existing ADR's text, which delivery never edits. Put the change in a new ADR that amends the clause. The amendment adds the old ADR's "Amended by" line itself when you approve it, so no task needs to` });
    }
    if (relationsOnly(t)) {
      problems.push({ node: "tasks", text: `${where} only adds relation lines, such as "Amended by", to ADRs. The amendment writes those itself when you approve it, so drop the task. In repo-dashboard, T-120 found all four lines already there and escalated` });
    }
    for (const rule of unenforcedRules(t.acceptanceCriteria ?? [])) {
      problems.push({ node: "tasks", text: `${where}: "${rule}" is a rule over many files that names no check; name the lint rule, script or test that enforces it, and add that check if it doesn't exist` });
    }
    if (!t.requirementIds?.length) problems.push({ node: "tasks", text: `${where} names no requirement` });
    for (const id of t.requirementIds ?? []) if (!reqIds.has(id)) problems.push({ node: "tasks", text: `${where} names requirement ${id}, which doesn't exist` });
    for (const id of t.adrRefs ?? []) if (!adrIds.has(id)) problems.push({ node: "tasks", text: `${where} names ${id}, which doesn't exist` });
    for (const id of t.dependsOn ?? []) if (!taskIds.has(id)) problems.push({ node: "tasks", text: `${where} depends on ${id}, which doesn't exist` });
    for (const id of t.dependsOn ?? []) if (status.get(id) === "dropped") problems.push({ node: "tasks", text: `${where} depends on ${id}, which is dropped` });
  }
  const cycle = findCycle(built.tasks.filter((t) => t.status !== "dropped"));
  if (cycle) problems.push({ node: "tasks", text: `dependency cycle: ${cycle.join(" → ")}` });

  const answered = new Map(x.tasks.feedbackMap.map((m) => [m.item, m]));
  for (let i = 1; i <= itemCount; i++) {
    const m = answered.get(i);
    if (!m || (!m.answeredBy.length && !m.note?.trim())) problems.push({ node: "tasks", text: `feedback item ${i} has no answer in feedbackMap, and no note saying why nothing changes` });
    for (const id of m?.answeredBy ?? []) if (!reqIds.has(id) && !taskIds.has(id) && !adrIds.has(id)) problems.push({ node: "tasks", text: `feedback item ${i} is answered by ${id}, which doesn't exist` });
  }

  // A problem the plan already had isn't the draft's to fix; changes.md lists it.
  const before = new Set(checkAdrs(x.plan.adrs.map((a) => a.ref)));
  for (const p of checkAdrs(built.adrRefs)) if (!before.has(p)) problems.push({ node: "adrs", text: p });
  for (const a of x.adrs) for (const r of a.relations) if (!RELATION_KINDS.includes(r.kind as RelationKind)) problems.push({ node: "adrs", text: `${a.id}: unknown relation "${r.kind}"` });
  problems.push(...pathProblems(x));
  problems.push(...gateProblems(x));
  const leftover = JSON.stringify([x.reqs, x.adrs, x.tasks]).match(placeholder);
  if (leftover) problems.push({ node: "tasks", text: `${leftover[0]} is referenced but never defined` });
  return problems;
}

/**
 * New ADR clauses enforced by a check the repo doesn't have and no task in
 * the amended plan adds. Existing ADRs aren't checked: their rules predate
 * the gates.
 */
export function gateProblems(x: AmendInput): Problem[] {
  const gone = new Set(x.tasks.dropped.map((t) => t.id));
  const updated = new Map(x.tasks.updated.map((t) => [t.id, t]));
  const tasks = [...x.plan.tasks.filter((t) => !gone.has(t.id)).map((t) => updated.get(t.id) ?? t), ...x.tasks.added];
  return gateGaps(x.adrs, tasks, [...(x.plan.scripts ?? []), ...(x.plan.files ?? [])]).map((g) => ({
    node: "tasks" as const,
    text: `${g}. Add the check to the earliest new or updated task that relies on it, or give it a task of its own`,
  }));
}

/**
 * Paths in the new and updated tasks and the new ADRs that don't fit the
 * repo: a missing file named as existing, or a new test in a folder that
 * holds none. A path another todo task creates counts as planned.
 */
export function pathProblems(x: AmendInput): Problem[] {
  const files = x.plan.files ?? [];
  if (!files.length) return [];
  const textOf = (t: PlannedTask) => [t.description ?? "", ...(t.acceptanceCriteria ?? [])];
  const changed = new Set([...x.tasks.added, ...x.tasks.updated].map((t) => t.id));
  const todo = [...x.plan.tasks.filter((t) => t.status === "todo" && !changed.has(t.id)), ...x.tasks.added, ...x.tasks.updated];
  const created = (except?: string) =>
    todo
      .filter((t) => t.id !== except)
      .flatMap((t) => textOf(t).flatMap((c) => [...namedPaths(c).filter((p) => !p.asExisting).map((p) => p.path), ...mentionedPaths(c).filter((p) => !namedPaths(c).some((n) => n.path === p && n.asExisting))]));
  const problems: Problem[] = [];
  for (const t of [...x.tasks.added, ...x.tasks.updated]) {
    for (const gap of pathGaps(textOf(t), files, { planned: created(t.id) })) problems.push({ node: "tasks", text: `${t.id} (${t.title}): ${gap}` });
  }
  for (const a of x.adrs) {
    const text = [a.context, ...a.clauses, a.consequences];
    for (const gap of pathGaps(text, files, { planned: created(), strictTests: true })) problems.push({ node: "adrs", text: `${a.id} (${a.title}): ${gap}` });
  }
  return problems;
}

/** One dependency cycle, as a path of task ids, or undefined. */
export function findCycle(tasks: PlannedTask[]): string[] | undefined {
  const deps = new Map(tasks.map((t) => [t.id, t.dependsOn ?? []]));
  const state = new Map<string, "open" | "closed">();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === "closed" || !deps.has(id)) return undefined;
    if (state.get(id) === "open") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "open");
    path.push(id);
    for (const d of deps.get(id)!) {
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(id, "closed");
    return undefined;
  };
  for (const id of deps.keys()) {
    const c = visit(id);
    if (c) return c;
  }
  return undefined;
}

// ── What you read ───────────────────────────────────────────────────────────

/** `changes.md`: what the amendment adds, changes, drops and decides, for the approve gate. */
export function changesText(x: AmendInput, built: AmendFiles, items: string[], problems: Problem[]): string {
  const task = (t: PlannedTask) => `- ${t.id} [${t.risk}] ${t.title}  ← ${t.dependsOn.join(", ") || "—"}`;
  const verdicts = x.verdicts.filter((v) => v.verdict !== "accept");
  const accepted = x.plan.adrs.filter((a) => a.ref.status === "proposed" && built.adrRefs.find((b) => b.id === a.ref.id)?.status === "accepted").map((a) => a.ref.id);
  const before = new Set(checkAdrs(x.plan.adrs.map((a) => a.ref)));
  const inherited = checkAdrs(built.adrRefs).filter((p) => before.has(p));
  return [
    `# Amendment: ${x.section}`,
    "",
    ...(problems.length ? ["## Problems left", ...problems.map((p) => `- ${p.text}`), ""] : []),
    ...(inherited.length ? ["## ADR problems the plan already had", ...inherited.map((p) => `- ${p}`), ""] : []),
    "## Requirements",
    ...x.reqs.added.map((r) => `- Added ${r.id}${r.priority === "later" ? " (later)" : ""}: ${r.text}`),
    ...x.reqs.reworded.map((r) => `- Reworded ${r.id}: ${r.text}`),
    ...x.reqs.superseded.map((s) => `- ${s.id} superseded by ${s.by}${s.note ? ` (${s.note})` : ""}`),
    ...(x.reqs.added.length + x.reqs.reworded.length + x.reqs.superseded.length ? [] : ["- No change"]),
    "",
    "## ADRs",
    ...x.adrs.map((a) => `- New ${a.id}: ${a.title}${a.relations.length ? ` (${a.relations.map((r) => `${r.kind.toLowerCase()} ${r.id}${r.clauses?.length ? ` clause ${r.clauses.join(", ")}` : ""}`).join("; ")})` : ""}`),
    ...(accepted.length ? [`- Accepted: ${accepted.join(", ")}`] : []),
    ...(built.repaired.length ? [`- Added the missing other side of ${built.repaired.length} link(s): ${built.repaired.join("; ")}`] : []),
    ...verdicts.map((v) => `- ${v.verdict === "reject" ? "Deprecated" : "Reworked"} ${v.id}${v.note ? `: ${v.note}` : ""}`),
    "",
    "## Tasks",
    ...(x.plan.unmarkedDone.length ? [`- Marked done from the journal: ${x.plan.unmarkedDone.join(", ")}`] : []),
    ...(x.tasks.added.length ? ["New:", ...x.tasks.added.map(task)] : []),
    ...(x.tasks.updated.length ? ["Updated:", ...x.tasks.updated.map(task)] : []),
    ...x.tasks.dropped.map((d) => `- Dropped ${d.id}${d.reason ? `: ${d.reason}` : ""}`),
    "",
    "## Feedback",
    feedbackMapText(items, x.tasks.feedbackMap),
  ].join("\n");
}

/** The feedback map: each item and what answers it. */
export function feedbackMapText(items: string[], map: TaskDraft["feedbackMap"]): string {
  const byItem = new Map(map.map((m) => [m.item, m]));
  return [
    "| Feedback | Answered by |",
    "|---|---|",
    ...items.map((text, i) => {
      const m = byItem.get(i + 1);
      const answer = m?.answeredBy.length ? m.answeredBy.join(", ") : `No change${m?.note ? `: ${m.note}` : ""}`;
      return `| ${text.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${answer} |`;
    }),
  ].join("\n");
}
