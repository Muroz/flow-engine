/**
 * The doctor's fixes that need a model: conventions drafted from the code
 * into a standards file, and ADRs from other tools rewritten in the
 * engine's template. Both only propose. Each drafted convention is marked
 * `Status: Proposed`, and reviewers enforce it only once you change that to
 * Accepted (see `acceptedText` in @flows/core). Converted ADRs go to a
 * proposal folder unless you pass `--write`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";
import { allAdrs, loadPrompt, modelFor, parseAdrText, parseJsonReply, parseRelations, render, renderAdr, toFrontMatter, withRepoMap, type FlowDeps } from "@flows/core";

/** Where drafted conventions go when `.flows.yaml` lists no standards yet. */
export const CONVENTIONS_PATH = "docs/flow/standards/conventions.md";
/** The reviewers a drafted convention file goes to. */
export const CONVENTION_REVIEWERS = ["architecture", "correctness"];

export type Convention = { name: string; rule: string; evidence: string[] };

/** Markdown files under `docs/` whose names suggest they state conventions, such as `docs/code-style.md`. */
export function conventionDocs(repoDir: string): string[] {
  const dir = join(repoDir, "docs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".md") && /(style|convention|standard|guideline|architecture|quality|agents|contributing)/i.test(f))
    .map((f) => `docs/${f}`)
    .sort();
}

/** The conventions file: one section per convention, each `Status: Proposed` until you accept it. */
export function conventionsText(conventions: Convention[], date: string): string {
  return [
    "# Conventions",
    "",
    `Drafted by flows doctor on ${date} from the code. A convention binds reviewers only once its status says Accepted; edit or delete the rest.`,
    "",
    ...conventions.flatMap((c) => [`## ${c.name}`, "", "Status: Proposed", "", c.rule, "", "Evidence:", ...c.evidence.map((e) => `- ${e}`), ""]),
  ].join("\n");
}

/** `.flows.yaml` with the conventions file listed under `standards`, for its reviewers. */
export function withConventionsListed(existing: string | undefined): string {
  const doc = YAML.parseDocument(existing ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as never;
  if (!doc.hasIn(["standards"])) doc.setIn(["standards"], doc.createNode([]));
  (doc.getIn(["standards"]) as YAML.YAMLSeq).add(doc.createNode({ path: CONVENTIONS_PATH, reviewers: CONVENTION_REVIEWERS }));
  return doc.toString();
}

/**
 * Generative, with read access to the repo. The conventions the code
 * already keeps, each with evidence. Existing docs that state conventions
 * are cited rather than restated.
 */
export async function draftConventions(deps: FlowDeps): Promise<{ conventions: Convention[]; costUsd?: number }> {
  const research = withRepoMap(deps, { toolTags: ["doctor.standards"] });
  const docs = conventionDocs(deps.config.repoDir);
  const res = await research.model.complete({
    tag: "doctor.standards",
    model: modelFor(deps.config, "planner"),
    json: true,
    system: "You are a senior engineer writing down the conventions a codebase already follows, after reading it.",
    user: render(loadPrompt("doctor/standards"), {
      docs: docs.length ? docs.join("\n") : "(none)",
      checks: deps.config.delivery.checks.join("\n") || "(none configured)",
    }),
  });
  const r = parseJsonReply<{ conventions?: unknown }>(res.text, {});
  const conventions = (Array.isArray(r.conventions) ? r.conventions : []).flatMap((c: any): Convention[] => {
    const evidence = Array.isArray(c?.evidence) ? c.evidence.map(String).filter(Boolean) : [];
    return typeof c?.name === "string" && typeof c?.rule === "string" && evidence.length ? [{ name: c.name.trim(), rule: c.rule.trim(), evidence }] : [];
  });
  return { conventions, costUsd: res.costUsd };
}

export type ConvertedAdr = { id: string; path: string; text: string };

/**
 * Each ADR that departs from the engine's template, rewritten in it with the
 * same decision: numbered clauses a reviewer can cite. An older engine ADR
 * whose only problem is metadata in the body moves it into front matter with
 * no model call. Any other ADR is generative: a model rewrites it. The file
 * name and number stay. ADRs already in the template are left alone.
 */
export async function convertAdrs(deps: FlowDeps, today: string): Promise<{ converted: ConvertedAdr[]; costUsd: number }> {
  let costUsd = 0;
  const converted: ConvertedAdr[] = [];
  const adrs = allAdrs(deps.config).filter((a) => a.formatProblems?.length);
  for (const a of adrs) {
    const text = readFileSync(a.path, "utf8");
    const moved = toFrontMatter(text, a.path);
    if (moved !== text && !parseAdrText(moved, a.path).formatProblems) {
      converted.push({ id: a.id, path: relative(deps.config.artifactsDir, a.path), text: moved });
      continue;
    }
    const res = await deps.model.complete({
      tag: "doctor.adr",
      model: modelFor(deps.config, "planner"),
      json: true,
      system: "You rewrite architecture decision records into a fixed template without changing what they decide.",
      user: render(loadPrompt("doctor/adr"), { path: relative(deps.config.repoDir, a.path), text, date: a.date ?? today }),
    });
    costUsd += res.costUsd ?? 0;
    const r = parseJsonReply<{ title?: string; date?: string; status?: string; relations?: string; context?: string; clauses?: unknown; consequences?: string }>(res.text, {});
    const clauses = Array.isArray(r.clauses) ? r.clauses.map(String).filter((c) => c.trim()) : [];
    if (!clauses.length) continue;
    converted.push({
      id: a.id,
      path: relative(deps.config.artifactsDir, a.path),
      text: renderAdr({
        id: a.id,
        title: r.title?.trim() || a.title,
        date: r.date?.trim() || a.date || today,
        appliesTo: a.appliesTo,
        status: r.status?.trim() || "accepted",
        relations: a.relations.length ? a.relations : parseRelations(r.relations ?? ""),
        context: r.context?.trim() || "None recorded.",
        clauses,
        consequences: r.consequences?.trim() || "None recorded.",
      }),
    });
  }
  return { converted, costUsd };
}
