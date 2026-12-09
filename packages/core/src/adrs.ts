/**
 * Architecture decision records in `<artifactsDir>/<paths.adrs>/NNNN-*.md`,
 * `docs/adr` in a repo the engine planned.
 *
 * Every ADR follows Nygard's structure, filled from `templates/adr.md`, with
 * its metadata in YAML front matter as MADR's ADR-0013 lays it out: `status`
 * and `date`, then the engine's `applies-to` and `relations`. The body holds
 * only the title, as `# <title>`, and the Context, Decision and Consequences
 * sections; the number comes from the file name. The Decision is a numbered list of clauses, each one rule a
 * reviewer can check, so other ADRs, tasks and findings can cite "ADR-0001
 * clause 3".
 *
 * An accepted ADR's decision is never rewritten. A later ADR replaces it
 * ("supersedes") or changes some of its clauses ("amends ... clause 3"), and
 * both files record the link, with the same clause numbers, in their
 * `relations`. Reading ADRs for a task follows those links: a superseded
 * ADR is swapped for its replacement, and an amended ADR brings its
 * amendments along.
 *
 * Older engine ADRs kept the metadata in the body: a `Date:` line, an
 * `Applies to:` line and Status and Relations sections. They are still read,
 * `toFrontMatter` moves their metadata into front matter, and every edit
 * this module makes does that first.
 *
 * ADRs another tool wrote, such as adr-tools' `0001-record-decisions.md` or
 * MADR's front matter, are read too: the number from the file name, the
 * title from the first heading, the status from a Status section, a
 * `Status:` line or front matter, and the decision as one clause when it
 * isn't a numbered list. `formatProblems` says where such a file departs
 * from the engine's template, which `flows doctor` reports.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import YAML from "yaml";
import { adrDir, ENGINE_ROOT } from "./artifacts";
import type { ProjectConfig } from "./config";
import { render } from "./prompts";

export type AdrStatus = "proposed" | "accepted" | "superseded" | "deprecated";

export const RELATION_KINDS = ["Supersedes", "Superseded by", "Amends", "Amended by", "Related to"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];
/** `clauses` are always the amended ADR's clause numbers, on both sides of an Amends link. */
export type AdrRelation = { kind: RelationKind; id: string; clauses?: number[] };

/** One numbered rule in an ADR's Decision. */
export type AdrClause = { n: number; text: string };

export type AdrRef = {
  id: string; // "ADR-0001"
  title: string;
  path: string;
  date?: string;
  status: AdrStatus;
  relations: AdrRelation[];
  clauses: AdrClause[];
  /**
   * Globs for the files the decision governs, from `applies-to` in the front matter,
   * such as `src/main/scan/**`. Reviewers and the verifier get an ADR in full
   * when the change touches a matching file, and by title otherwise.
   */
  appliesTo?: string[];
  /** Where the file departs from the template. `checkAdrs` reports them. */
  formatProblems?: string[];
};

/** Each relation and the one the other ADR must record. */
export const INVERSE: Record<RelationKind, RelationKind> = {
  Supersedes: "Superseded by",
  "Superseded by": "Supersedes",
  Amends: "Amended by",
  "Amended by": "Amends",
  "Related to": "Related to",
};

export const SECTIONS = ["Context", "Decision", "Consequences"] as const;

/** A relation kind as front matter writes it, such as `superseded-by`. */
export const relationKey = (kind: RelationKind) => kind.toLowerCase().replace(/ /g, "-");

/** "superseded-by", "Superseded by" or "superseded-by" as a relation kind. */
const relationKind = (raw: unknown) => RELATION_KINDS.find((k) => relationKey(k) === String(raw ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-"));

/** An ADR file name: a number, then a dash or underscore, such as `0001-use-postgres.md`, `001_x.md` or `ADR-12-x.md`. */
const ADR_FILE = /^(?:adr[-_]?)?(\d{1,4})[-_].*\.md$/i;

/** The ADR number a file name carries, padded to four digits, such as "0012". */
export const adrNumber = (path: string) => ADR_FILE.exec(basename(path))?.[1]?.padStart(4, "0");

/** Every ADR in the project, oldest first. Files that aren't numbered, such as a README, are skipped. */
export function allAdrs(config: ProjectConfig): AdrRef[] {
  const dir = adrDir(config);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => ADR_FILE.test(f))
    .sort((a, b) => Number(adrNumber(a)) - Number(adrNumber(b)) || a.localeCompare(b))
    .map((f) => parseAdr(join(dir, f)));
}

/**
 * The ADRs in force. With `only`, the ADRs a task names, after following
 * supersessions to the current replacement and adding any amendments.
 * Without it, every ADR that isn't superseded or deprecated.
 */
export function loadAdrs(config: ProjectConfig, only?: string[]): AdrRef[] {
  return resolveAdrs(allAdrs(config), only);
}

export function resolveAdrs(adrs: AdrRef[], only?: string[]): AdrRef[] {
  const byId = new Map(adrs.map((a) => [a.id, a]));
  const inForce = (a: AdrRef) => a.status !== "superseded" && a.status !== "deprecated";
  if (!only || only.length === 0) return adrs.filter(inForce);

  const picked = new Set<string>();
  const visit = (id: string, seen: Set<string>) => {
    const adr = byId.get(id);
    if (!adr || seen.has(id)) return;
    seen.add(id);
    const replacement = adr.relations.find((r) => r.kind === "Superseded by");
    if (adr.status === "superseded" && replacement) return visit(replacement.id, seen);
    if (!inForce(adr)) return;
    picked.add(id);
    for (const r of adr.relations) if (r.kind === "Amended by") visit(r.id, seen);
  };
  // Tasks may cite a clause, such as "ADR-0001 clause 3"; the whole ADR comes along.
  for (const id of only) visit(id.match(/ADR-\d{4}/)?.[0] ?? id, new Set());
  return adrs.filter((a) => picked.has(a.id));
}

/**
 * One line per problem: a file that departs from the template, a link to a
 * missing ADR, a relation the other side doesn't record or records with other
 * clauses, an amendment that names no clause or a clause that doesn't exist,
 * a clause reference to nothing, or a status that disagrees with the links.
 */
export function checkAdrs(adrs: AdrRef[]): string[] {
  const byId = new Map(adrs.map((a) => [a.id, a]));
  const problems: string[] = [];
  const sameClauses = (x?: number[], y?: number[]) => (x ?? []).join(",") === (y ?? []).join(",");
  for (const a of adrs) {
    problems.push(...(a.formatProblems ?? []).map((p) => `${a.id}: ${p}`));
    for (const r of a.relations) {
      const other = byId.get(r.id);
      if (!other) {
        problems.push(`${a.id}: "${r.kind} ${r.id}" points at an ADR that doesn't exist`);
        continue;
      }
      if (!other.relations.some((o) => o.kind === INVERSE[r.kind] && o.id === a.id && sameClauses(o.clauses, r.clauses))) {
        problems.push(`${a.id}: "${describeRelation(r)}", but ${r.id} doesn't record "${describeRelation({ ...r, kind: INVERSE[r.kind], id: a.id })}"`);
      }
      if (r.kind === "Amends" || r.kind === "Amended by") {
        const amended = r.kind === "Amends" ? other : a;
        if (!r.clauses?.length) problems.push(`${a.id}: "${r.kind} ${r.id}" names no clause; write "${r.kind} ${r.id} clause N"`);
        for (const n of r.clauses ?? []) {
          if (!amended.clauses.some((c) => c.n === n)) problems.push(`${a.id}: "${describeRelation(r)}", but ${amended.id} has no clause ${n}`);
        }
      }
    }
    for (const c of a.clauses) {
      for (const ref of clauseRefs(c.text)) {
        const target = byId.get(ref.id);
        if (target && !target.clauses.some((t) => t.n === ref.clause)) {
          problems.push(`${a.id} clause ${c.n} cites ${ref.id} clause ${ref.clause}, which doesn't exist`);
        }
      }
    }
    const supersededBy = a.relations.some((r) => r.kind === "Superseded by");
    if (a.status === "superseded" && !supersededBy) problems.push(`${a.id}: status is superseded but no "Superseded by" relation names the replacement`);
    if (supersededBy && a.status !== "superseded") problems.push(`${a.id}: has "Superseded by" but its status is ${a.status}`);
  }
  return problems;
}

/** "Amends ADR-0001 clauses 2, 3", the way a Relations line names a link. */
export function describeRelation(r: AdrRelation): string {
  const clauses = r.clauses?.length ? ` clause${r.clauses.length > 1 ? "s" : ""} ${r.clauses.join(", ")}` : "";
  return `${r.kind} ${r.id}${clauses}`;
}

/** Every "ADR-0001 clause 3" or "ADR-0001 clauses 2 and 3" in a piece of text. */
export function clauseRefs(text: string): { id: string; clause: number }[] {
  return [...text.matchAll(/(ADR-\d{4})\s+clauses?\s+(\d+(?:\s*(?:,|and|&)\s*\d+)*)/gi)].flatMap((m) =>
    numbers(m[2]!).map((clause) => ({ id: m[1]!.toUpperCase(), clause })),
  );
}

const numbers = (s: string) => [...s.matchAll(/\d+/g)].map((m) => Number(m[0]));

export function parseAdr(path: string): AdrRef {
  return parseAdrText(readFileSync(path, "utf8"), path);
}

export function parseAdrText(text: string, path: string): AdrRef {
  const { adr } = readAdr(text, path);
  // An older engine ADR: report the move first, then what the moved file still lacks.
  const problems = legacyLayout(text) ? [LEGACY, ...formatProblems(toFrontMatter(text, path), path)] : formatProblems(text, path);
  return problems.length ? { ...adr, formatProblems: problems } : adr;
}

const LEGACY = 'the metadata is in the body; it belongs in YAML front matter, which "flows doctor --fix adrs" writes';

/** An engine ADR from before front matter: a "# ADR-NNNN" heading and a Status section, with no front matter. */
const legacyLayout = (text: string) => !frontMatter(text).present && !foreign(text) && /^##\s+Status\s*$/m.test(text);

/** The fields of an ADR in any layout, without checking it against the template. */
function readAdr(text: string, path: string) {
  const heading = text.match(/^#\s+(ADR-\d+)[:\s-]*(.*)$/m);
  const num = adrNumber(path) ?? "0000";
  const front = frontMatter(text);
  const date = front.date ?? text.match(/^Date:\s*(\S.*)$/m)?.[1]?.trim();
  const applies = front.appliesTo ?? (text.match(/^Applies to:\s*(\S.*)$/m)?.[1] ?? "").split(/[,\s]+/).map((g) => g.replace(/^`|`$/g, "")).filter(Boolean);
  const decision = section(text, "Decision") || section(text, "Decision Outcome");
  const clauses = parseClauses(decision);
  const adr: AdrRef = {
    id: heading?.[1] ?? `ADR-${num}`,
    // The engine's own heading is the bare title, even one that starts with a number.
    title: heading?.[2]?.trim() ?? (foreign(text) ? foreignTitle(text) : text.replace(FRONT, "").match(/^#\s+(.+)$/m)?.[1]?.trim()) ?? path,
    path,
    date,
    status: parseStatus(front.status || section(text, "Status") || statusLine(text) || (foreign(text) ? "accepted" : "")),
    relations: front.relations ?? parseRelations(section(text, "Relations")),
    ...(applies.length ? { appliesTo: applies } : {}),
    clauses: clauses.length ? clauses : decision ? [{ n: 1, text: decision }] : foreign(text) ? [{ n: 1, text: body(text) }] : [],
  };
  return { adr, decision, clauses };
}

/** Where an ADR file departs from `templates/adr.md`. */
function formatProblems(text: string, path: string): string[] {
  const num = adrNumber(path) ?? "0000";
  const front = frontMatter(text);
  if (front.error) return [`the front matter isn't valid YAML: ${front.error}`];
  const { decision, clauses } = readAdr(text, path);
  const problems: string[] = [];
  if (!front.present) problems.push("no YAML front matter; the file must start with the metadata between two --- lines");
  else {
    for (const key of ["status", "date", "relations"] as const) if (!front[key]) problems.push(`the front matter has no ${key}${key === "relations" ? '; write "relations: []" when there are none' : ""}`);
    if (front.status && !/^(proposed|accepted|superseded|deprecated)$/i.test(front.status)) problems.push(`the status "${front.status}" isn't proposed, accepted, superseded or deprecated`);
    if (front.date && !/^\d{4}-\d{2}-\d{2}$/.test(front.date)) problems.push(`the date "${front.date}" is not YYYY-MM-DD`);
    for (const bad of front.badRelations) problems.push(`relations holds an entry that isn't a relation: ${bad.slice(0, 80)}`);
  }
  const heading = text.replace(FRONT, "").match(/^#\s+(\S.*)$/m)?.[1];
  if (!heading) problems.push('the first heading must be "# <title>"');
  else if (/^ADR-\d+/i.test(heading)) problems.push(`the heading "${heading.slice(0, 40)}" repeats the number; write "# <title>", since the file name gives ADR-${num}`);
  const found = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1]!);
  if (found.join("|") !== SECTIONS.join("|")) problems.push(`sections must be ${SECTIONS.join(", ")}, in that order; found ${found.join(", ") || "none"}`);
  if (!clauses.length) problems.push("the Decision must be a numbered list of clauses");
  else {
    clauses.forEach((c, i) => c.n !== i + 1 && problems.push(`clause ${c.n} is out of order; number clauses 1, 2, 3 and so on`));
    const stray = decision.split("\n").find((l) => l.trim() && !/^\d+\.\s/.test(l) && !/^\s{2,}\S/.test(l));
    if (stray) problems.push(`the Decision holds text outside its numbered clauses: "${stray.trim().slice(0, 60)}"`);
  }
  return problems;
}

/** "1. Rule" lines, each with any indented lines that follow it. */
export function parseClauses(decision: string): AdrClause[] {
  const clauses: AdrClause[] = [];
  for (const line of decision.split("\n")) {
    const m = line.match(/^(\d+)\.\s+(.*)$/);
    if (m) clauses.push({ n: Number(m[1]), text: m[2]!.trim() });
    else if (clauses.length && /^\s{2,}\S/.test(line)) clauses[clauses.length - 1]!.text += ` ${line.trim()}`;
  }
  return clauses;
}

/** Not written by the engine: neither its front matter, which always has `relations`, nor its older "# ADR-NNNN:" heading. */
const foreign = (text: string) => !/^#\s+ADR-\d+/m.test(text) && frontMatter(text).relations === undefined;

/** The first heading without a leading number, such as "Use Postgres" from adr-tools' "# 1. Use Postgres". */
function foreignTitle(text: string): string | undefined {
  return text.match(/^#\s+(.+)$/m)?.[1]?.replace(/^\d+[.:)]?\s+/, "").trim() || undefined;
}

/** A `Status: Accepted` or `* Status: accepted` line, as MADR's older template writes it. */
const statusLine = (text: string) => text.match(/^[*-]?\s*Status:\s*(\S.*)$/im)?.[1]?.trim() ?? "";

/** The YAML front matter block and the text after it, or undefined when the file has none. */
const FRONT = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

type FrontMatter = {
  present: boolean;
  error?: string;
  status?: string;
  date?: string;
  appliesTo?: string[];
  /** Undefined when the front matter has no `relations` key, as in MADR. */
  relations?: AdrRelation[];
  badRelations: string[];
};

/** The metadata in YAML front matter: the engine's keys, and MADR's `status` and `date`. */
function frontMatter(text: string): FrontMatter {
  const m = text.match(FRONT);
  if (!m) return { present: false, badRelations: [] };
  const block = m[1] ?? "";
  let data: unknown;
  try {
    data = YAML.parse(block) ?? {};
  } catch (e: any) {
    return { present: true, error: String(e?.message ?? e).split("\n")[0], badRelations: [] };
  }
  const d = (data && typeof data === "object" && !Array.isArray(data) ? data : {}) as Record<string, unknown>;
  const str = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? undefined : String(v).trim() || undefined);
  const raw = d["applies-to"] ?? d.applies_to ?? d.appliesTo;
  const applies = (Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.replace(/^\[|\]$/g, "").split(/[,\s]+/) : [])
    .map((g) => g.replace(/^`|`$/g, "").trim())
    .filter(Boolean);
  const relations: AdrRelation[] = [];
  const badRelations: string[] = [];
  if (d.relations != null && !Array.isArray(d.relations)) badRelations.push(JSON.stringify(d.relations));
  for (const r of Array.isArray(d.relations) ? d.relations : []) {
    const kind = relationKind((r as any)?.kind);
    const id = String((r as any)?.adr ?? "").toUpperCase();
    if (!kind || !/^ADR-\d{4}$/.test(id)) {
      badRelations.push(JSON.stringify(r));
      continue;
    }
    const c = (r as any).clauses;
    const clauses = (Array.isArray(c) ? c : c == null ? [] : [c]).map(Number).filter(Number.isInteger);
    relations.push({ kind, id, ...(clauses.length ? { clauses } : {}) });
  }
  return {
    present: true,
    status: str(d.status),
    date: str(d.date),
    ...(applies.length ? { appliesTo: applies } : {}),
    ...(d.relations !== undefined ? { relations } : {}),
    badRelations,
  };
}

/** The text after the title, without front matter, for an ADR with no Decision section. */
const body = (text: string) => text.replace(FRONT, "").replace(/^#\s+.*$/m, "").trim();

function section(text: string, name: string): string {
  return text.match(new RegExp(`^##\\s+${name}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|(?![\\s\\S]))`, "m"))?.[1]?.trim() ?? "";
}

function parseStatus(status: string): AdrStatus {
  const word = status.split(/\s/)[0]?.toLowerCase();
  return word === "accepted" || word === "superseded" || word === "deprecated" ? word : "proposed";
}

/** Lines such as "- Amends [ADR-0001](0001-name.md) clause 3: narrows the lint rule." */
export function parseRelations(block: string): AdrRelation[] {
  return relationLines(block).map(({ note: _note, ...r }) => r);
}

/** `parseRelations`, keeping the note after the colon, for moving a Relations section into front matter. */
function relationLines(block: string): (AdrRelation & { note?: string })[] {
  const kinds = [...RELATION_KINDS].sort((a, b) => b.length - a.length).join("|");
  const line = new RegExp(`^[-*]\\s*(${kinds})\\s+\\[?(ADR-\\d{4})\\]?(?:\\([^)]*\\))?\\s*(?:clauses?\\s+(\\d+(?:\\s*(?:,|and|&)\\s*\\d+)*))?(?:\\s*:\\s*(\\S.*))?`, "i");
  return block.split("\n").flatMap((l) => {
    const m = l.trim().match(line);
    if (!m) return [];
    const kind = RELATION_KINDS.find((k) => k.toLowerCase() === m[1]!.toLowerCase())!;
    return [{ kind, id: m[2]!.toUpperCase(), ...(m[3] ? { clauses: numbers(m[3]) } : {}), ...(m[4] ? { note: m[4].trim() } : {}) }];
  });
}

/** "ADR-0006: Title (amends ADR-0001 clause 2)", so a reader knows to take the two together. */
export function adrHeading(a: AdrRef): string {
  const notes = a.relations.filter((r) => r.kind === "Amends" || r.kind === "Amended by").map((r) => describeRelation(r).replace(/^A/, "a"));
  return `${a.id}: ${a.title}${notes.length ? ` (${notes.join("; ")})` : ""}`;
}

/**
 * An ADR as a model reads it: the heading, then each clause by number. A
 * clause another ADR amends says so, so the reader looks there first.
 */
/** Whether `file` matches `glob`: `**` crosses folders, `*` and `?` don't. */
export function globMatch(glob: string, file: string): boolean {
  const re = glob
    .replace(/\/+$/, "/**")
    .split(/(\*\*\/?|\*|\?)/)
    .map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${re}$`).test(file);
}

const inForce = (a: AdrRef) => a.status !== "superseded" && a.status !== "deprecated";

/**
 * The ADRs a step needs in full: the ones the task cites, with what they
 * amend, the ones `text` names, such as a criterion or a finding citing
 * "ADR-0053 clause 9", and the ones whose applies-to globs match a file in
 * `files`. Everything else goes by title through `adrIndex`, so a verifier
 * call no longer carries every decision the repo has: in repo-dashboard that
 * was 54 ADRs on every call.
 */
export function relevantAdrs(all: AdrRef[], x: { cited?: string[]; text?: string; files?: string[] }): AdrRef[] {
  const named = [...new Set((x.text ?? "").match(/\bADR-\d{4}\b/g) ?? [])];
  const ids = new Set([...(x.cited?.length ? resolveAdrs(all, x.cited) : []), ...(named.length ? resolveAdrs(all, named) : [])].map((a) => a.id));
  for (const a of all) if (inForce(a) && a.appliesTo?.some((g) => (x.files ?? []).some((f) => globMatch(g, f)))) ids.add(a.id);
  return all.filter((a) => ids.has(a.id));
}

/** One line per in-force ADR not in `shown`: id, title and path, for a step to open one only when the change touches its subject. */
export function adrIndex(all: AdrRef[], shown: AdrRef[], root?: string): string[] {
  const seen = new Set(shown.map((a) => a.id));
  return all.filter((a) => inForce(a) && !seen.has(a.id)).map((a) => `- ${a.id}: ${a.title}${root ? ` (${a.path.startsWith(root) ? a.path.slice(root.length + 1) : a.path})` : ""}`);
}

export function adrBrief(a: AdrRef): string {
  const amendedBy = (n: number) => a.relations.filter((r) => r.kind === "Amended by" && r.clauses?.includes(n)).map((r) => r.id);
  return [
    adrHeading(a),
    ...a.clauses.map((c) => {
      const by = amendedBy(c.n);
      return `${c.n}. ${c.text}${by.length ? ` [Amended by ${by.join(", ")}; that ADR's clauses take precedence here.]` : ""}`;
    }),
  ].join("\n");
}

// ── Writing ADRs ────────────────────────────────────────────────────────────

/** What a new ADR needs. */
export type NewAdr = {
  id: string;
  title: string;
  date: string;
  /** "proposed" unless given. */
  status?: string;
  relations?: (AdrRelation & { note?: string })[];
  context: string;
  clauses: string[];
  consequences: string;
  /** Globs for the files the decision governs. */
  appliesTo?: string[];
};

/** The ADR template, `templates/adr.md`. */
export const adrTemplate = () => readFileSync(join(ENGINE_ROOT, "templates", "adr.md"), "utf8");

type Meta = { status: AdrStatus; date: string; appliesTo?: string[]; relations: (AdrRelation & { note?: string })[] };

/** Lists of plain values, such as `clauses: [2, 3]`, on one line. */
const flowScalars = (doc: YAML.Document) =>
  YAML.visit(doc, {
    Seq(_key, node) {
      node.flow = node.items.every((i) => YAML.isScalar(i));
    },
  });

/** The front matter for an ADR, without the --- lines: MADR's keys, then the engine's. */
function metaYaml(m: Meta): string {
  const doc = new YAML.Document({
    status: m.status,
    date: m.date,
    ...(m.appliesTo?.length ? { "applies-to": m.appliesTo } : {}),
    relations: m.relations.map(relationNode),
  });
  flowScalars(doc);
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false }).trimEnd();
}

const relationNode = (r: AdrRelation & { note?: string }) => ({
  kind: relationKey(r.kind),
  adr: r.id,
  ...(r.clauses?.length ? { clauses: r.clauses } : {}),
  ...(r.note ? { note: r.note } : {}),
});

/** A new ADR in the project's format, from `templates/adr.md`. */
export function renderAdr(a: NewAdr): string {
  return render(adrTemplate(), {
    frontMatter: metaYaml({ status: parseStatus(a.status ?? "proposed"), date: a.date, appliesTo: a.appliesTo, relations: a.relations ?? [] }),
    title: a.title,
    context: a.context.trim(),
    clauses: a.clauses.map((c, i) => `${i + 1}. ${c.trim()}`).join("\n"),
    consequences: a.consequences.trim(),
  });
}

/** The template with each slot explained, for a coding agent that must write an ADR by hand. */
export function adrTemplateGuide(): string {
  return render(adrTemplate(), {
    frontMatter: [
      "# Name the file NNNN-<slug of the title>.md, with the next free number; the number lives only in the file name.",
      "status: proposed",
      "date: YYYY-MM-DD",
      "applies-to: [src/main/scan/**]  # globs for the files this decision governs; leave the key out when it governs the whole repo",
      "relations:  # [] when there are none",
      "  - kind: amends  # supersedes, superseded-by, amends, amended-by or related-to",
      "    adr: ADR-NNNN",
      "    clauses: [N]  # the amended ADR's clause numbers",
      "    note: <what changes>",
      "# Record each link on both ADRs: the amended ADR gets {kind: amended-by, adr: ADR-MMMM, clauses: [N]} with the same clause numbers.",
    ].join("\n"),
    title: "<the decision, as a short statement>",
    context: "<the forces at play and why a decision is needed>",
    clauses: "1. <one rule a reviewer can check>\n2. <the next rule>",
    consequences: "<what becomes easier or harder>",
  });
}

// ── Editing ADR files ───────────────────────────────────────────────────────

/** A section's heading and text, up to the next `## ` heading or the end. */
const sectionBlock = (name: string) => new RegExp(`^##\\s+${name}\\s*\\n[\\s\\S]*?(?=^##\\s|(?![\\s\\S]))`, "m");

/**
 * An older engine ADR with its metadata moved into front matter: the `Date:`
 * and `Applies to:` lines and the Status and Relations sections become keys,
 * relation notes included, and the rest of the file stays as it was. Any
 * other file comes back unchanged: one with front matter already, or another
 * tool's ADR, which needs `flows doctor --fix adrs` to rewrite it.
 */
export function toFrontMatter(text: string, path = "0000-adr.md"): string {
  if (!legacyLayout(text)) return text;
  const { adr } = readAdr(text, path);
  const status = section(text, "Status");
  const relations = relationLines(section(text, "Relations"));
  // "Superseded by [ADR-0017](...)" under Status names the replacement too.
  for (const r of relationLines(`- ${status}`)) if (!relations.some((o) => o.kind === r.kind && o.id === r.id)) relations.push(r);
  const rest = text
    .replace(/^#\s+ADR-\d+[:\s-]*(.*)$/m, "# $1")
    .replace(/^Date:.*(?:\r?\n|$)/m, "")
    .replace(/^Applies to:.*(?:\r?\n|$)/m, "")
    .replace(sectionBlock("Status"), "")
    .replace(sectionBlock("Relations"), "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const meta = metaYaml({ status: adr.status, date: adr.date ?? "", appliesTo: adr.appliesTo, relations });
  return `---\n${meta}\n---\n\n${rest}\n`;
}

/** Edits the front matter in place, keeping its comments and order. An older ADR moves to front matter first. */
function editFrontMatter(text: string, edit: (doc: YAML.Document) => void): string {
  const moved = toFrontMatter(text);
  const m = moved.match(FRONT);
  if (!m) return moved;
  const doc = YAML.parseDocument(m[1] ?? "");
  if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({}) as never;
  edit(doc);
  flowScalars(doc);
  return `---\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false }).trimEnd()}\n---\n${moved.slice(m[0].length)}`;
}

/** Sets the front matter's `status`, such as "accepted" or "superseded". */
export function setAdrStatusText(text: string, status: AdrStatus): string {
  return editFrontMatter(text, (doc) => doc.set("status", status));
}

/** Adds a link, such as `{kind: "Amended by", id: "ADR-0017", clauses: [2]}`, to the front matter's `relations` as `amended-by`. */
export function addRelationText(text: string, relation: AdrRelation & { note?: string }): string {
  return editFrontMatter(text, (doc) => {
    const seq = doc.get("relations");
    if (!YAML.isSeq(seq)) doc.set("relations", doc.createNode([relationNode(relation)]));
    else seq.add(doc.createNode(relationNode(relation)));
  });
}

/** The ADRs a diff creates in the ADR folder, `docs/adr` unless given, such as "ADR-0011". */
export function adrsAddedBy(diff: string, folder = "docs/adr"): string[] {
  const dir = folder.replace(/^\.\//, "").replace(/\/+$/, "");
  return [...diff.matchAll(/^--- \/dev\/null\n\+\+\+ b\/(.+)$/gm)].flatMap((m) => {
    const path = m[1]!;
    if (!(path === `${dir}/${basename(path)}` || path.endsWith(`/${dir}/${basename(path)}`))) return [];
    const n = adrNumber(path);
    return n ? [`ADR-${n}`] : [];
  });
}
