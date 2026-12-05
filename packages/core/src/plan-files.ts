/**
 * Text edits to a project's plan files that keep everything they don't
 * touch byte for byte. Parsing `tasks.yaml` and writing it back reflows
 * every folded string, so a one-line status change would rewrite hundreds of
 * lines; these helpers edit the text instead and leave the rest alone.
 *
 * Tasks sit in `tasks.yaml` as `  - id: T-001` list items, two spaces in.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { ENGINE_ROOT } from "./artifacts";
import type { ProjectConfig } from "./config";
import type { PlannedTask, TaskStatus } from "./types";

const ITEM = /^  - id: (\S+)\s*$/gm;

/** Where each task's list item starts and ends in the file's text. */
function taskSpans(text: string): Map<string, { start: number; end: number }> {
  const starts = [...text.matchAll(ITEM)].map((m) => ({ id: m[1]!.replace(/^["']|["']$/g, ""), start: m.index! }));
  return new Map(starts.map((s, i) => [s.id, { start: s.start, end: starts[i + 1]?.start ?? text.length }]));
}

/** Sets a task's `status`, as the line after its `id`. Throws when the task isn't there. */
export function setTaskStatusText(text: string, id: string, status: TaskStatus): string {
  const span = taskSpans(text).get(id);
  if (!span) throw new Error(`no task ${id} in tasks.yaml`);
  const block = text.slice(span.start, span.end);
  const next = /^    status: .*$/m.test(block)
    ? block.replace(/^    status: .*$/m, `    status: ${status}`)
    : block.replace(/^(  - id: .*\n)/, `$1    status: ${status}\n`);
  return text.slice(0, span.start) + next + text.slice(span.end);
}

/** One task as a `tasks.yaml` list item, `status` after `id`. */
export function taskItemText(task: PlannedTask): string {
  const { id, status, ...rest } = task;
  const ordered = { id, ...(status ? { status } : {}), ...rest };
  // Optional fields go when empty; dependsOn stays, as `[]`, so a task with none says so.
  const clean = Object.fromEntries(Object.entries(ordered).filter(([k, v]) => v !== undefined && v !== "" && !(k === "outOfScope" && Array.isArray(v) && !v.length)));
  return YAML.stringify([clean])
    .split("\n")
    .map((l) => (l ? `  ${l}` : l))
    .join("\n");
}

/** Replaces a task's whole list item. Throws when the task isn't there. */
export function replaceTaskText(text: string, task: PlannedTask): string {
  const span = taskSpans(text).get(task.id);
  if (!span) throw new Error(`no task ${task.id} in tasks.yaml`);
  return text.slice(0, span.start) + taskItemText(task) + text.slice(span.end);
}

/** Replaces the task's list item when the file has it, or adds it at the end. */
export function upsertTaskText(text: string, task: PlannedTask): string {
  return taskSpans(text).has(task.id) ? replaceTaskText(text, task) : appendTasksText(text, [task]);
}

/** Each task's list item in the file's text, by id, with its status (`todo` when the item has none). */
export function taskItems(text: string): Map<string, { text: string; status: string }> {
  return new Map(
    [...taskSpans(text)].map(([id, span]) => {
      const item = text.slice(span.start, span.end);
      return [id, { text: item, status: /^    status: (\S+)/m.exec(item)?.[1] ?? "todo" }];
    }),
  );
}

/**
 * Brings changes made to the task list after `loaded` was read into `built`,
 * a new version written from `loaded`. A task whose status changed since,
 * such as one a merge marked done, keeps its new status unless `built`
 * changes it too, and a task added since, such as an ad hoc one, is kept.
 * An amend that ran while merges landed wrote its old copy back and set two
 * merged tasks to todo. Returns the text and one note per change.
 */
export function carryOverTasks(built: string, loaded: string, current: string): { text: string; notes: string[] } {
  const was = taskItems(loaded);
  const now = taskItems(current);
  let text = built;
  const notes: string[] = [];
  for (const [id, item] of now) {
    const before = was.get(id);
    const ours = taskItems(text).get(id);
    if (!before) {
      if (!ours) {
        text = `${text.replace(/\n*$/, "\n")}${item.text.replace(/\n*$/, "\n")}`;
        notes.push(`kept ${id}, added since the plan was read`);
      }
      continue;
    }
    if (ours && item.status !== before.status && ours.status === before.status) {
      text = setTaskStatusText(text, id, item.status as TaskStatus);
      notes.push(`kept ${id} ${item.status}, set since the plan was read`);
    }
  }
  return { text, notes };
}

/** Adds tasks at the end of the list. */
export function appendTasksText(text: string, tasks: PlannedTask[]): string {
  const base = text.trim() ? text.replace(/\n*$/, "\n") : "tasks:\n";
  return base + tasks.map(taskItemText).join("");
}

// ── Journal ─────────────────────────────────────────────────────────────────

/** The delivery journal, one entry per merged task (see `appendJournal` in @flows/delivery). */
export const journalPath = (config: ProjectConfig) => join(ENGINE_ROOT, "runs", config.project, "journal.md");

export type JournalEntry = { taskId: string; followUps: string[] };

/** Each `## T-001: title (date)` entry, with the follow-ups the review left open. */
export function parseJournal(text: string): JournalEntry[] {
  return text
    .split(/^(?=## )/m)
    .flatMap((part) => {
      const id = part.match(/^## (T-\d+):/)?.[1];
      if (!id) return [];
      const open = part.split(/^Follow-ups the review left open:\s*$/m)[1] ?? "";
      const followUps = [...open.matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
      return [{ taskId: id, followUps }];
    });
}

export function loadJournal(config: ProjectConfig): JournalEntry[] {
  const path = journalPath(config);
  return existsSync(path) ? parseJournal(readFileSync(path, "utf8")) : [];
}
