/**
 * Checks that the file paths a plan names match the repo. A planner that
 * never saw the repo guesses paths: T-032 in repo-dashboard asked to extend
 * `test/integration/offline.integration.test.ts`, which never existed, and
 * the review sent that criterion back to the agent for twelve rounds.
 */
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

/** The files git tracks at `ref`, or in the index when no ref is given. Empty when git can't answer. */
export function repoFiles(repoDir: string, ref?: string): string[] {
  try {
    const args = ref ? ["ls-tree", "-r", "--name-only", ref] : ["ls-files"];
    return execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** A repo-relative path in backticks, with at least one folder, such as `src/main/index.ts`. */
const PATH = /`((?:[\w@.-]+\/)+[\w@.-]+)`/g;
/** A test file, by folder or by name. */
export const TEST_PATH = /(^|\/)(tests?|e2e|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
/** Words next to a path that say the file is already there. */
const AS_EXISTING = /\b(extend(?:s|ed|ing)?|existing|already|set up by|update[sd]?)\b/i;

/** Each backticked path in `text`, and whether the words around it treat the file as existing. */
export function namedPaths(text: string): { path: string; asExisting: boolean }[] {
  return [...text.matchAll(PATH)].map((m) => {
    const at = m.index ?? 0;
    const near = text.slice(Math.max(0, at - 30), at + m[0].length + 25);
    return { path: m[1]!, asExisting: AS_EXISTING.test(near) };
  });
}

/**
 * The repo-relative file paths a text mentions, in backticks or not, such as
 * test/unit/fetchHelp.test.ts. A task that creates a file often names it in
 * plain prose, so counting only backticked paths as planned flagged a test
 * file its task clearly created, and every retry redrafted the ADRs for it.
 */
export function mentionedPaths(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|[\s(`'"])((?:[\w@.-]+\/)+[\w@-][\w@.-]*\.[A-Za-z]\w*)(?=[\s)`'",.;:]|$)/g)].map((m) => m[1]!.replace(/\.$/, "")))];
}

/** The folders that hold at least one test file, shortest first. */
export function testFolders(files: string[]): string[] {
  return [...new Set(files.filter((f) => TEST_PATH.test(f)).map((f) => dirname(f)))].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export type PathGapOptions = {
  /** Paths another task in the plan creates, so naming them as existing is fine. */
  planned?: Iterable<string>;
  /** Also flag a missing test file that nothing plans to create, whatever the words around it. For ADR text. */
  strictTests?: boolean;
};

/**
 * One line per path in `texts` that doesn't fit the repo:
 * - a missing file the text treats as existing ("is extended", "the existing")
 * - a new test file in a folder that holds no tests, when the repo keeps its tests elsewhere
 *
 * Returns nothing when `files` is empty, since then nothing is known about the repo.
 */
export function pathGaps(texts: string[], files: string[], opts: PathGapOptions = {}): string[] {
  if (!files.length) return [];
  const have = new Set(files);
  const folders = new Set(files.flatMap((f) => f.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  const planned = new Set(opts.planned ?? []);
  const tests = testFolders(files);
  const where = `This repo's tests live in ${tests.slice(0, 6).map((d) => `\`${d}/\``).join(", ") || "no folder yet"}.`;
  const out = new Map<string, string>();
  for (const text of texts) {
    for (const { path, asExisting } of namedPaths(text)) {
      if (out.has(path) || have.has(path) || folders.has(path.replace(/\/$/, ""))) continue;
      const isTest = TEST_PATH.test(path);
      if (asExisting && !planned.has(path)) {
        out.set(path, `\`${path}\` doesn't exist, but the text treats it as an existing file.${isTest ? ` ${where}` : ""}`);
      } else if (isTest && tests.length && !tests.includes(dirname(path))) {
        out.set(path, `\`${path}\` is a new test in \`${dirname(path)}/\`, where no test lives. ${where}`);
      } else if (isTest && opts.strictTests && !planned.has(path)) {
        out.set(path, `\`${path}\` doesn't exist, and no task creates it. ${where}`);
      }
    }
  }
  return [...out.values()];
}

/** Paths a planner never needs to see: lockfiles, ADRs and the plan itself. */
const NOISE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|^docs\/adr\/|^plan\//;

/**
 * The repo's files for a planner's prompt, one per line, with the folders
 * that hold tests first. Past `max` files it lists each folder with its file
 * count instead, so a large repo doesn't fill the prompt.
 */
export function layoutText(files: string[], max = 500): string {
  const shown = files.filter((f) => !NOISE.test(f));
  if (!shown.length) return "(not known)";
  const tests = testFolders(shown);
  const head = `Folders that hold tests: ${tests.map((d) => `${d}/`).join(", ") || "(none yet)"}`;
  if (shown.length <= max) return `${head}\n\n${shown.join("\n")}`;
  const counts = new Map<string, number>();
  for (const f of shown) counts.set(dirname(f), (counts.get(dirname(f)) ?? 0) + 1);
  return `${head}\n\n${[...counts].sort().map(([d, n]) => `${d}/ (${n} files)`).join("\n")}`;
}

/**
 * `pathGaps` for every todo task in a plan, as "T-033: ..." lines. A path
 * another todo task creates counts as planned, since that task merges first.
 */
export function planPathGaps(tasks: { id: string; status?: string; description?: string; acceptanceCriteria: string[] }[], files: string[]): string[] {
  const todo = tasks.filter((t) => (t.status ?? "todo") === "todo");
  const textOf = (t: (typeof todo)[number]) => [t.description ?? "", ...t.acceptanceCriteria];
  return todo.flatMap((t) => {
    const planned = todo.filter((o) => o.id !== t.id).flatMap((o) => textOf(o).flatMap((c) => namedPaths(c).filter((p) => !p.asExisting).map((p) => p.path)));
    return pathGaps(textOf(t), files, { planned }).map((g) => `${t.id}: ${g}`);
  });
}
