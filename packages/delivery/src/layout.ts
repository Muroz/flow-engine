/**
 * Deterministic. Moves a repo's engine documents into `docs/flow/`, so they
 * don't litter its root: the PRD, the ADR folder, the task list, feedback
 * files and their maps, the brief and drafted standards. It moves them with
 * `git mv`, so history follows, rewrites every reference to a moved path in
 * the repo's tracked text files, and points `.flows.yaml` at the new places.
 * It commits nothing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { FLOW_PATHS, type ProjectConfig } from "@flows/core";
import YAML from "yaml";

export type Move = { from: string; to: string };
export type LayoutResult = { moves: Move[]; rewritten: string[]; config: string[] };

const FLOW = "docs/flow";

/** What moves where, from the repo's current paths. Paths are relative to the repo, with forward slashes. */
export function layoutMoves(repo: string, paths: ProjectConfig["paths"], exists: (p: string) => boolean = (p) => existsSync(join(repo, p)), list: (dir: string) => string[] = (d) => safeList(join(repo, d))): Move[] {
  const moves: Move[] = [];
  const add = (from: string, to: string) => {
    if (from !== to && exists(from) && !exists(to) && !moves.some((m) => m.from === from)) moves.push({ from, to });
  };
  add(paths.prd, FLOW_PATHS.prd);
  add(paths.adrs, FLOW_PATHS.adrs);
  add(paths.tasks, FLOW_PATHS.tasks);
  // Feedback files, and the amend's maps, which the engine kept in plan/. A
  // map takes a .map.md name, since its feedback file often has the same one.
  for (const dir of new Set([paths.feedback, "plan", "qa", ".flows/feedback"])) {
    if (dir === FLOW_PATHS.feedback) continue;
    for (const name of list(dir)) {
      if (!/^feedback\b.*\.md$/i.test(name) || /\.map\.md$/i.test(name)) {
        if (/\.map\.md$/i.test(name)) add(`${dir}/${name}`, `${FLOW_PATHS.feedback}/${name}`);
        continue;
      }
      add(`${dir}/${name}`, `${FLOW_PATHS.feedback}/${dir === "plan" ? name.replace(/\.md$/i, ".map.md") : name}`);
    }
  }
  add("brief.md", `${FLOW}/brief.md`);
  add(".flows/standards", `${FLOW}/standards`);
  return moves;
}

/** The new path for `path` when a move covers it, or undefined. */
export function movedTo(path: string, moves: Move[]): string | undefined {
  for (const m of moves) {
    if (path === m.from) return m.to;
    if (path.startsWith(`${m.from}/`)) return m.to + path.slice(m.from.length);
  }
  return undefined;
}

/**
 * `text` from the repo file `file`, with references to moved paths rewritten:
 * repo-relative paths such as `docs/adr/0001-x.md` anywhere in the text, and
 * relative Markdown links that resolved to a moved path, such as
 * `../adr/0001-x.md` from `docs/standards/`. `fileTo` is where the file
 * itself ends up, when it moves too.
 */
export function rewriteReferences(text: string, file: string, moves: Move[], fileTo = file): string {
  let out = text;
  for (const m of [...moves].sort((a, b) => b.from.length - a.from.length)) {
    const from = m.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(^|[^\\w./-])${from}(?=$|[^\\w.-]|\\.(?![\\w]))`, "gm"), (_all, lead: string) => `${lead}${m.to}`);
  }
  if (!/\.mdx?$/i.test(file)) return out;
  return out.replace(/(\]\()([^)\s#]+)([^)]*\))/g, (all, open: string, target: string, rest: string) => {
    if (/^[a-z]+:|^\/|^#/i.test(target) || !target.includes("/") && !target.endsWith(".md")) return all;
    const resolved = posix.normalize(posix.join(posix.dirname(file), target));
    if (resolved.startsWith("..")) return all;
    const to = movedTo(resolved, moves) ?? (fileTo !== file ? resolved : undefined);
    if (!to) return all;
    const rel = posix.relative(posix.dirname(fileTo), to) || ".";
    return `${open}${rel}${rest}`;
  });
}

/** Moves the documents, rewrites references and updates `.flows.yaml`. With `dryRun`, says what it would do and changes nothing. */
export function moveLayout(repo: string, config: ProjectConfig, dryRun = false): LayoutResult {
  const moves = layoutMoves(repo, config.paths);
  const result: LayoutResult = { moves, rewritten: [], config: [] };
  if (!moves.length) return result;
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  // Every tracked text file, read before the moves, so a moved file's own links are fixed too.
  const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
  const updates: { path: string; text: string }[] = [];
  for (const file of tracked) {
    if (file === ".flows.yaml" || /(^|\/)(node_modules|dist|out)\//.test(file) || /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/.test(file)) continue;
    const abs = join(repo, file);
    if (!existsSync(abs) || statSync(abs).size > 2_000_000) continue;
    const text = readFileSync(abs, "utf8");
    if (text.includes("\0")) continue;
    const to = movedTo(file, moves) ?? file;
    const next = rewriteReferences(text, file, moves, to);
    if (next !== text) updates.push({ path: to, text: next });
  }
  result.rewritten = updates.map((u) => u.path);
  result.config = configUpdates(repo, moves, true);
  if (dryRun) return result;

  for (const m of moves) {
    execFileSync("mkdir", ["-p", dirname(join(repo, m.to))]);
    git("mv", m.from, m.to);
  }
  for (const u of updates) writeFileSync(join(repo, u.path), u.text);
  configUpdates(repo, moves, false);
  for (const m of moves) removeEmptyParents(repo, dirname(m.from));
  return result;
}

/** Points `.flows.yaml`'s paths and standards at moved files. Returns a line per change. */
function configUpdates(repo: string, moves: Move[], dryRun: boolean): string[] {
  const file = join(repo, ".flows.yaml");
  if (!existsSync(file)) return [];
  const doc = YAML.parseDocument(readFileSync(file, "utf8"));
  const changes: string[] = [];
  for (const key of ["adrs", "prd", "tasks", "feedback"]) {
    const value = doc.getIn(["paths", key]);
    const to = typeof value === "string" ? movedTo(value.replace(/\/+$/, ""), moves) : undefined;
    if (to) {
      // docs/flow is the default, so the key can go.
      doc.deleteIn(["paths", key]);
      changes.push(`paths.${key}: ${value} removed, now the default ${to}`);
    }
  }
  const paths = doc.get("paths") as YAML.YAMLMap | undefined;
  if (paths && YAML.isMap(paths) && !paths.items.length) doc.delete("paths");
  const standards = doc.get("standards");
  if (YAML.isSeq(standards)) {
    for (const item of standards.items) {
      const node = YAML.isMap(item) ? item : undefined;
      const value = node ? node.get("path") : YAML.isScalar(item) ? item.value : undefined;
      const to = typeof value === "string" ? movedTo(value, moves) : undefined;
      if (!to) continue;
      if (node) node.set("path", to);
      else (item as YAML.Scalar).value = to;
      changes.push(`standards: ${value} is now ${to}`);
    }
  }
  if (!dryRun && changes.length) writeFileSync(file, doc.toString());
  return changes;
}

function removeEmptyParents(repo: string, dir: string): void {
  let d = dir;
  while (d && d !== "." && d !== FLOW && !FLOW.startsWith(d)) {
    const abs = join(repo, d);
    if (!existsSync(abs) || readdirSync(abs).length) return;
    rmdirSync(abs);
    d = posix.dirname(d);
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Whether the repo still keeps engine documents outside `docs/flow/`. */
export const oldLayout = (repo: string, paths: ProjectConfig["paths"]) => layoutMoves(repo, paths).map((m) => relative(".", m.from));
