/**
 * The Run doctor fixes job. It lists the fixes `flows doctor --fix` offers for
 * the repo and waits for you to pick one. A worker then drafts that fix
 * without writing anything and waits at a second decision that shows the
 * draft. Write saves exactly what it showed, and only if the files it would
 * change are as they were when it drafted them.
 *
 * A repo without a `.flows.yaml` gets one choice, Set up flows: the other
 * fixes read the config it writes.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createDeps, loadConfig, type ProjectConfig } from "@flows/core";
import { CONVENTIONS_PATH, conventionsText, convertAdrs, diagnose, draftConfig, draftConventions, moveLayout, registerDeliveryMocks, withConventionsListed, type Finding } from "@flows/delivery";

export type FixId = "set-up-flows" | "add-config-keys" | "draft-standards" | "convert-adrs" | "move-docs";

/** The `flows doctor --fix` argument behind each choice. */
const FIX_ARG: Record<string, FixId> = { config: "add-config-keys", standards: "draft-standards", adrs: "convert-adrs", layout: "move-docs" };

/** Choices whose labels the decision can't spell from the id alone. */
export const FIX_LABELS: Record<string, string> = { "convert-adrs": "Convert ADRs", "move-docs": "Move docs under docs/flow" };

/** The fixes that may ask a model, and so spend model calls. */
export const USES_MODEL = new Set<FixId>(["draft-standards", "convert-adrs"]);

export type Fix = { id: FixId; findings: Finding[] };

/** A file a fix would write: its path from the artifacts folder (the repo, unless `artifacts:` moves it), its new text, and a hash of what is there now, or null for a new file. */
export type FileChange = { path: string; text: string; before: string | null };

/** What a fix would do, kept so Write applies exactly that. */
export type FixDraft = { fix: FixId; root: string; files: FileChange[]; moves?: { from: string; to: string }[]; costUsd: number };

const hash = (file: string) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null);
const setUp = (repo: string) => existsSync(join(repo, ".flows.yaml"));
const baseOf = (config: ProjectConfig) => config.delivery.base ?? "main";

/** The fixes the doctor offers for the repo now, each with the findings it answers, in the order the doctor found them. */
export function availableFixes(repo: string): { fixes: Fix[]; findings: Finding[] } {
  const config = loadConfig(repo);
  const findings = diagnose(config, baseOf(config)).findings;
  if (!setUp(repo)) return { fixes: [{ id: "set-up-flows", findings: findings.filter((f) => /--fix config\b/.test(f.fix ?? "")) }], findings };
  const fixes: Fix[] = [];
  for (const f of findings) {
    const id = FIX_ARG[f.fix?.match(/flows doctor --fix (\w+)/)?.[1] ?? ""];
    if (!id) continue;
    const fix = fixes.find((x) => x.id === id);
    if (fix) fix.findings.push(f);
    else fixes.push({ id, findings: [f] });
  }
  return { fixes, findings };
}

const fileChange = (root: string, path: string, text: string): FileChange => ({ path, text, before: hash(join(root, path)) });

/**
 * Drafts one fix without writing to the repo. Draft standards and Convert
 * ADRs may call a model; the rest read the repo only.
 */
export async function draftFix(repo: string, fix: FixId, opts: { claudeCode: boolean; offline: boolean; today: string }): Promise<FixDraft> {
  const config = loadConfig(repo);
  const root = config.artifactsDir;
  const configFile = join(root, ".flows.yaml");
  const existing = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
  if (fix === "set-up-flows" || fix === "add-config-keys") {
    if (fix === "set-up-flows" && existing !== undefined) throw new Error("The repo already has a .flows.yaml.");
    const report = diagnose(config, baseOf(config));
    const draft = draftConfig(existing, config, report.detected, report.suggestedBase);
    return { fix, root, files: draft.added.length || existing === undefined ? [fileChange(root, ".flows.yaml", draft.text)] : [], costUsd: 0 };
  }
  if (fix === "move-docs") {
    const r = moveLayout(root, config, true);
    return { fix, root, files: [], moves: r.moves.map((m) => ({ from: m.from, to: m.to })), costUsd: 0 };
  }
  const deps = createDeps(config, { offline: opts.offline, claudeCode: opts.claudeCode });
  registerDeliveryMocks(deps);
  if (fix === "draft-standards") {
    if (existsSync(join(root, CONVENTIONS_PATH))) throw new Error(`${CONVENTIONS_PATH} already exists. Edit it there, or delete it to draft it again.`);
    const { conventions, costUsd } = await draftConventions(deps);
    if (!conventions.length) return { fix, root, files: [], costUsd: costUsd ?? 0 };
    return { fix, root, files: [fileChange(root, CONVENTIONS_PATH, conventionsText(conventions, opts.today)), fileChange(root, ".flows.yaml", withConventionsListed(existing))], costUsd: costUsd ?? 0 };
  }
  const { converted, costUsd } = await convertAdrs(deps, opts.today);
  return { fix, root, files: converted.map((c) => fileChange(root, c.path, c.text)), costUsd };
}

const SHOWN = 6000;

/** The second decision's text: what Write would change, with as much of the new text as fits on one screen. */
export function draftSummary(draft: FixDraft): string {
  const spent = draft.costUsd > 0 ? ` The draft cost $${draft.costUsd.toFixed(2)} in model calls.` : "";
  if (draft.moves) {
    return `Write moves ${draft.moves.length} path(s) and rewrites the links to them. It commits nothing.${spent}\n\n${draft.moves.map((m) => `- ${m.from} to ${m.to}`).join("\n")}`;
  }
  const lead = `Write changes ${draft.files.length} file(s) and commits nothing:${spent}\n\n${draft.files.map((f) => `- ${f.path}${f.before ? "" : " (new)"}`).join("\n")}`;
  let room = SHOWN;
  const parts = [lead];
  for (const f of draft.files) {
    if (f.text.length > room) {
      parts.push(`The rest is too long to show here. Write saves it all; review it with git diff after.`);
      break;
    }
    parts.push(`${f.path}:\n\n\`\`\`${f.path.endsWith(".yaml") ? "yaml" : "markdown"}\n${f.text.trimEnd()}\n\`\`\``);
    room -= f.text.length;
  }
  return parts.join("\n\n");
}

/** Applies a draft, or refuses when a file it would change has changed since. Returns what it did. */
export function applyFix(repo: string, draft: FixDraft): string {
  const root = draft.root;
  if (draft.moves) {
    const config = loadConfig(repo);
    const now = moveLayout(root, config, true).moves.map((m) => `${m.from}>${m.to}`);
    if (now.join("\n") !== draft.moves.map((m) => `${m.from}>${m.to}`).join("\n")) throw new Error("The docs changed since the draft, so nothing moved. Run doctor fixes again.");
    const r = moveLayout(root, config, false);
    return `Moved ${r.moves.length} path(s) and rewrote links in ${r.rewritten.length} file(s). Nothing is committed: review with git status and git diff.`;
  }
  const changed = draft.files.filter((f) => hash(join(root, f.path)) !== f.before);
  if (changed.length) throw new Error(`${changed.map((f) => f.path).join(", ")} changed since the draft, so nothing was written. Run doctor fixes again.`);
  for (const f of draft.files) {
    const file = resolve(root, f.path);
    if (!file.startsWith(`${resolve(root)}/`)) throw new Error(`${f.path} is outside the repo.`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, f.text);
  }
  return `Wrote ${draft.files.map((f) => f.path).join(", ")}. Nothing is committed: review with git diff.`;
}
