/**
 * A short, deterministic summary of what a repo holds, for planning prompts.
 * Planning used to see only the documents, so in a repo it didn't create it
 * guessed paths: one task asked to extend a test file that never existed,
 * and review sent it back for twelve rounds. The map names the folders and
 * files that exist, the commands the repo defines, where its tests live and
 * its decisions, so a plan names real paths. It is built from git's file
 * list, never from file contents beyond the manifests named here.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allAdrs } from "./adrs";
import { docPaths, type ProjectConfig } from "./config";
import type { CompletionRequest, ModelClient } from "./models";
import { repoFiles, testFolders } from "./paths";

/** Folders deeper than this collapse into their parent's count. */
const MAX_DEPTH = 3;
/** A folder with at most this many files lists them by name. */
const LIST_FILES_UP_TO = 8;
/** The map stops after this many tree lines and says how many it left out. */
const MAX_TREE_LINES = 160;

/** The folder tree as indented lines: each folder with its file count, and the files of small folders. */
export function treeLines(files: string[]): string[] {
  const counts = new Map<string, number>();
  const direct = new Map<string, string[]>();
  for (const f of files) {
    const parts = f.split("/");
    for (let d = 1; d < parts.length && d <= MAX_DEPTH; d++) {
      const dir = parts.slice(0, d).join("/");
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
    const parent = parts.slice(0, -1).join("/");
    if (parts.length - 1 <= MAX_DEPTH) direct.set(parent, [...(direct.get(parent) ?? []), parts.at(-1)!]);
  }
  const lines: string[] = [];
  const walk = (dir: string, depth: number) => {
    const own = (direct.get(dir) ?? []).sort();
    const subdirs = [...counts.keys()].filter((d) => d.split("/").length === depth + 1 && (dir ? d.startsWith(`${dir}/`) : true)).sort();
    const indent = "  ".repeat(depth);
    if (own.length && (own.length <= LIST_FILES_UP_TO || depth === 0)) for (const f of own) lines.push(`${indent}${f}`);
    else if (own.length) lines.push(`${indent}(${own.length} files)`);
    for (const sub of subdirs) {
      lines.push(`${indent}${sub.split("/").at(-1)}/ (${counts.get(sub)} file${counts.get(sub) === 1 ? "" : "s"})`);
      if (depth + 1 < MAX_DEPTH) walk(sub, depth + 1);
    }
  };
  walk("", 0);
  return lines;
}

/** The commands a repo defines in the manifests the engine knows, as `name: command` lines. */
export function repoCommands(repoDir: string): string[] {
  const read = (name: string) => {
    const path = join(repoDir, name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  const lines: string[] = [];
  const pkg = read("package.json");
  if (pkg) {
    try {
      const scripts = JSON.parse(pkg).scripts ?? {};
      for (const [name, command] of Object.entries(scripts)) lines.push(`package.json ${name}: ${String(command)}`);
    } catch {
      lines.push("package.json: not valid JSON");
    }
  }
  const make = read("Makefile");
  if (make) for (const m of make.matchAll(/^([A-Za-z][\w-]*):(?!=)/gm)) lines.push(`make ${m[1]}`);
  if (read("Cargo.toml")) lines.push("Cargo.toml: cargo build, cargo test");
  if (read("go.mod")) lines.push("go.mod: go build ./..., go test ./...");
  if (read("pyproject.toml")) lines.push("pyproject.toml present");
  return lines;
}

/**
 * The repo map planning prompts carry, or "" when the repo tracks no files
 * yet, as for a project planned from a brief before any code exists.
 */
export function repoMap(config: ProjectConfig, files: string[] = repoFiles(config.repoDir)): string {
  if (!files.length) return "";
  const tree = treeLines(files);
  const shown = tree.slice(0, MAX_TREE_LINES);
  const commands = repoCommands(config.repoDir);
  const tests = testFolders(files).slice(0, 12);
  const adrs = allAdrs(config);
  const paths = docPaths(config);
  return [
    "Repository map: what the repo holds today, from git's file list. Name only paths that exist here, or that a task creates and says so.",
    `Files (${files.length} tracked):\n${shown.join("\n")}${tree.length > shown.length ? `\n(${tree.length - shown.length} more lines left out)` : ""}`,
    commands.length ? `Commands the repo defines:\n${commands.map((c) => `- ${c}`).join("\n")}` : "",
    tests.length ? `Test folders: ${tests.join(", ")}` : "No test files yet.",
    adrs.length
      ? `Decisions in ${paths.adrs}:\n${adrs.map((a) => `- ${a.id}: ${a.title} [${a.status}]`).join("\n")}`
      : `No decision records in ${paths.adrs}.`,
    config.standards.length ? `Standards: ${config.standards.map((s) => s.path).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * `deps` with every model call carrying the repo map after its prompt, and,
 * for the tags in `toolTags`, the repo tools too (Read, Grep and Glob on the
 * repo, through `readRoot`). The map is built once, on the first call.
 * Planning steps that decide product, such as requirements, get the map
 * alone; steps whose output names files and current behaviour, such as
 * amend's task drafting, also get the tools.
 */
export function withRepoMap<D extends { config: ProjectConfig; model: ModelClient }>(deps: D, opts: { toolTags?: string[] } = {}): D {
  let map: string | undefined;
  const inner = deps.model;
  const model: ModelClient = {
    complete(req: CompletionRequest) {
      map ??= repoMap(deps.config);
      const tools = opts.toolTags?.includes(req.tag) && !req.readRoot ? { readRoot: deps.config.repoDir } : {};
      return inner.complete({ ...req, ...tools, user: map ? `${req.user}\n\n${map}` : req.user });
    },
  };
  return { ...deps, model };
}
