/**
 * Prompts live in /prompts as versioned markdown files, one per node, so you
 * can diff and eval them independently of the graph code.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_ROOT } from "./artifacts";

const cache = new Map<string, string>();

/** Shared rule files that `loadPrompt` fills in for their placeholder in any prompt. */
const FRAGMENTS: Record<string, string> = { hardware_safety: "_hardware", task_style: "_task-style" };

/** Load `prompts/<name>.md`, e.g. loadPrompt("review/security"). */
export function loadPrompt(name: string): string {
  if (!cache.has(name)) {
    let text = readFileSync(join(ENGINE_ROOT, "prompts", `${name}.md`), "utf8");
    if (!Object.values(FRAGMENTS).includes(name)) {
      for (const [key, file] of Object.entries(FRAGMENTS)) text = text.replace(`{{${key}}}`, () => loadPrompt(file).trim());
    }
    cache.set(name, text);
  }
  return cache.get(name)!;
}

/**
 * The language every task is written in: the title and description in
 * ASD-STE100 Simplified Technical English, and each acceptance criterion as
 * one EARS requirement. A prompt includes it with `{{task_style}}`.
 */
export function taskStyle(): string {
  return loadPrompt("_task-style").trim();
}

/**
 * The rule that keeps agents from loading the user's machine: load, timing
 * and hardware conditions are emulated, never produced. A prompt includes it
 * with `{{hardware_safety}}`, which `loadPrompt` fills in.
 */
export function hardwareSafety(): string {
  return loadPrompt("_hardware").trim();
}

/** Replace {{var}} placeholders. Unknown placeholders are left visible on purpose. */
export function render(template: string, vars: Record<string, string | undefined>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => vars[key] ?? m);
}

/** The shared writing rules, for the project owner (walkthroughs) or for developers (repo docs and comments). */
export function writingRules(audience: "owner" | "developer"): string {
  return render(loadPrompt("_writing"), { audience: loadPrompt(`_audience-${audience}`).trim() });
}
