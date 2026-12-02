/**
 * Read-only access to one folder for a model call: read a file, search the
 * files and list them. Claude Code has its own Read, Grep and Glob tools;
 * these are the same three for models reached through OpenRouter, run here
 * and confined to the folder.
 *
 * A reviewer or verifier that is handed a fixed set of files can't settle a
 * finding that rests on any other file. In repo-dashboard, "add postcss to
 * package.json" went three rounds in T-051 because nobody could read
 * package.json, which already listed it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/** Most characters one tool result returns. */
export const TOOL_RESULT_LIMIT = 20_000;

/** The tools, in the OpenAI function-calling form OpenRouter takes. */
export const READ_TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file in the repo, by its path relative to the repo root. Lines are numbered.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer", description: "First line to return, from 1." },
          end_line: { type: "integer", description: "Last line to return." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description: "Search the repo's files for a regular expression. Returns matching lines as path:line:text.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "An extended regular expression." },
          path: { type: "string", description: "Only search under this folder or file." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List the repo's files, optionally only those under a folder.",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
] as const;

/** A path inside `root`, or undefined for one that leaves it, including through a symlink. */
export function insideRoot(root: string, path: string): string | undefined {
  if (!path || isAbsolute(path)) return undefined;
  const full = join(root, path);
  const realRoot = realpathSync(root);
  if (!existsSync(full)) return relative(root, full).startsWith("..") ? undefined : full;
  const real = realpathSync(full);
  return real === realRoot || real.startsWith(realRoot + sep) ? full : undefined;
}

const cap = (text: string) => (text.length > TOOL_RESULT_LIMIT ? `${text.slice(0, TOOL_RESULT_LIMIT)}\n… (cut at ${TOOL_RESULT_LIMIT} characters)` : text);

const git = (root: string, args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });

/** Runs one tool call and returns its result as text. Errors come back as text too, so the model can try again. */
export function runReadTool(root: string, name: string, args: Record<string, unknown>): string {
  try {
    if (name === "read_file") {
      const full = insideRoot(root, String(args.path ?? ""));
      if (!full) return `error: ${String(args.path)} is outside the repo`;
      if (!existsSync(full) || !statSync(full).isFile()) return `error: no file ${String(args.path)}`;
      const lines = readFileSync(full, "utf8").split("\n");
      const from = Math.max(1, Number(args.start_line) || 1);
      const to = Math.min(lines.length, Number(args.end_line) || lines.length);
      return cap(lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n"));
    }
    if (name === "search") {
      const under = args.path ? insideRoot(root, String(args.path)) : root;
      if (!under) return `error: ${String(args.path)} is outside the repo`;
      // Tracked and untracked files, skipping ignored ones such as node_modules.
      try {
        const out = git(root, ["grep", "-n", "-I", "-E", "--untracked", "-e", String(args.pattern ?? ""), "--", relative(root, under) || "."]);
        return cap(out || "(no matches)");
      } catch (e: any) {
        return e.status === 1 ? "(no matches)" : `error: ${String(e.stderr || e.message).split("\n")[0]}`;
      }
    }
    if (name === "list_files") {
      const under = args.path ? insideRoot(root, String(args.path)) : root;
      if (!under) return `error: ${String(args.path)} is outside the repo`;
      const out = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "--", relative(root, under) || "."]);
      return cap(out || "(no files)");
    }
    return `error: unknown tool ${name}`;
  } catch (e: any) {
    return `error: ${String(e?.message ?? e).split("\n")[0]}`;
  }
}
