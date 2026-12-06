/**
 * One line per model call in a run's `usage.jsonl`: which node asked, which
 * model answered, the tokens, the cost and how long it took. Node logs carry
 * cost but not tokens, and not every call of a node; this file has both, so
 * `flows report` can total tokens and compare models, such as the verifier
 * on Opus against Sonnet.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CompletionRequest, CompletionResult, ModelClient, TokenUsage } from "./models";

export type UsageLine = {
  at: string;
  /** The calling node, such as "review.verify". */
  tag: string;
  /** The model asked for, and the one that answered when the provider says. */
  requested: string;
  model: string;
  tokens?: TokenUsage;
  costUsd?: number;
  ms: number;
  /** The call read the repo with tools. */
  readRepo?: boolean;
  /** Extra labels the caller sets, such as the verifier's tier. */
  labels?: Record<string, string>;
  error?: string;
};

let usageFile: string | undefined;
let runLabels: Record<string, string> | undefined;

/** Labels added to every line from now on, such as a style experiment's `style`. Undefined clears them. */
export function setUsageLabels(labels: Record<string, string> | undefined): void {
  runLabels = labels && Object.keys(labels).length ? { ...labels } : undefined;
}

/** Where calls from now on are logged. The CLI sets it once it knows the run. */
export function setUsageLog(path: string | undefined): void {
  usageFile = path;
  if (path) mkdirSync(dirname(path), { recursive: true });
}

/** Wraps a model client so every call is logged to the current usage file, if one is set. */
export class RecordingModelClient implements ModelClient {
  constructor(private readonly inner: ModelClient) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const started = Date.now();
    const base = { at: new Date(started).toISOString(), tag: req.tag, requested: req.model, ...(req.readRoot ? { readRepo: true } : {}), ...(req.labels || runLabels ? { labels: { ...runLabels, ...req.labels } } : {}) };
    try {
      const res = await this.inner.complete(req);
      record({ ...base, model: res.model, ...(res.tokens ? { tokens: res.tokens } : {}), ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}), ms: Date.now() - started });
      return res;
    } catch (e: any) {
      record({ ...base, model: req.model, ms: Date.now() - started, error: String(e?.message ?? e).split("\n")[0]!.slice(0, 300) });
      throw e;
    }
  }
}

function record(line: UsageLine): void {
  if (!usageFile) return;
  try {
    appendFileSync(usageFile, `${JSON.stringify(line)}\n`);
  } catch {
    // A full disk or a removed run folder must not fail the flow.
  }
}
