/**
 * A run's event log: `events.jsonl` in its run folder, one JSON object per
 * line, each with a `seq` that counts on across resumes. The terminal shows
 * the same lines as it prints them; a front end such as the repo dashboard's
 * plugin reads the file from the last `seq` it saw.
 *
 * Kinds: `log` (a progress line), `decision` (the run waits at a gate),
 * `done` (the run finished, with its outcome) and `failed` (it stopped on an
 * error).
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GateRequest } from "@flows/core";

export type RunEvent =
  | { seq: number; at: string; kind: "log"; line: string }
  | { seq: number; at: string; kind: "decision"; request: GateRequest; spentUsd?: number }
  | { seq: number; at: string; kind: "done"; outcome: string; summary?: string }
  | { seq: number; at: string; kind: "failed"; error: string };

type Body<K extends RunEvent["kind"]> = Omit<Extract<RunEvent, { kind: K }>, "seq" | "at">;

/** Reads every event in a run folder, or those after `after`. A torn last line is skipped. */
export function readEvents(dir: string, after = 0): RunEvent[] {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as RunEvent];
      } catch {
        return [];
      }
    })
    .filter((e) => e.seq > after);
}

/** Appends events to a run folder's log, numbering on from the last one there. */
export function eventLog(dir: string) {
  let seq = readEvents(dir).at(-1)?.seq ?? 0;
  // A run that crashed mid-write leaves a torn last line; start on a fresh one so the next event isn't glued to it.
  const file = join(dir, "events.jsonl");
  let torn = existsSync(file) && !readFileSync(file, "utf8").endsWith("\n") && readFileSync(file, "utf8").length > 0;
  const add = <K extends RunEvent["kind"]>(body: Body<K> & { kind: K }) => {
    seq += 1;
    try {
      appendFileSync(file, `${torn ? "\n" : ""}${JSON.stringify({ seq, at: new Date().toISOString(), ...body })}\n`);
      torn = false;
    } catch {
      // A full disk or a removed folder must not stop the run.
    }
  };
  return {
    log: (line: string) => add({ kind: "log", line }),
    decision: (request: GateRequest, spentUsd?: number) => add({ kind: "decision", request, ...(spentUsd !== undefined ? { spentUsd } : {}) }),
    done: (outcome: string, summary?: string) => add({ kind: "done", outcome, ...(summary ? { summary } : {}) }),
    failed: (error: string) => add({ kind: "failed", error }),
  };
}
