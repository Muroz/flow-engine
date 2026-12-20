/**
 * The generative model layer. Every node that *creates* something calls
 * `ModelClient.complete`; which model and which provider is config, not code.
 *
 * A model ID picks its backend. `claude-code/<model>` runs the local Claude
 * Code CLI; anything else is an OpenRouter slug. Roles can mix the two.
 */
import { tmpdir } from "node:os";
import { READ_TOOL_SPECS, runReadTool } from "./read-tools";
import { spawnLimited } from "./limits";

export type CompletionRequest = {
  model: string;
  system: string;
  user: string;
  /** Ask for a JSON object back (OpenRouter `response_format`). */
  json?: boolean;
  temperature?: number;
  /**
   * Identifies the calling node ("review.security", "planning.requirements").
   * Used for tracing, and by the mock client to pick an offline response.
   */
  tag: string;
  /**
   * A folder the model may read and search while it answers, such as the
   * worktree under review. Claude Code gets its Read, Grep and Glob tools on
   * it; an OpenRouter model gets the same three through function calling.
   * Without it, the model sees only the prompt.
   */
  readRoot?: string;
  /** Labels for the usage log only, such as the verifier's tier. The model never sees them. */
  labels?: Record<string, string>;
};

/** Most tool rounds one OpenRouter call with `readRoot` may take before it must answer. */
export const MAX_TOOL_TURNS = 12;

export type CompletionResult = {
  text: string;
  model: string;
  costUsd?: number;
  /** Tokens the call used, when the provider reports them. */
  tokens?: TokenUsage;
};

/** Tokens one call used. Cache reads and writes are part of the input, counted apart because they're priced apart. */
export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export const addTokens = (a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined =>
  !a ? b : !b ? a : { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };

/** OpenRouter's `usage`, in the OpenAI form. */
export function openRouterTokens(usage: any): TokenUsage | undefined {
  if (typeof usage?.prompt_tokens !== "number") return undefined;
  return { input: usage.prompt_tokens, output: usage.completion_tokens ?? 0, cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: 0 };
}

/** Claude Code's `usage`, in the Anthropic form. */
export function claudeTokens(usage: any): TokenUsage | undefined {
  if (typeof usage?.input_tokens !== "number") return undefined;
  return { input: usage.input_tokens, output: usage.output_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 };
}

export interface ModelClient {
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

// ── OpenRouter ──────────────────────────────────────────────────────────────

export type RetryOptions = {
  /** Retries after the first call. */
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Told about each wait, so a long one doesn't look like a hang. */
  onRetry?: (note: string) => void;
};

/** Waits OpenRouter asks for can be long, but never longer than this. */
const MAX_WAIT_MS = 180_000;

export class OpenRouterClient implements ModelClient {
  private readonly retries: Required<RetryOptions>;

  constructor(
    private readonly apiKey: string,
    /** Forwarded as OpenRouter's `provider` routing object (data policy, allow-lists). */
    private readonly provider?: Record<string, unknown>,
    private readonly baseUrl = "https://openrouter.ai/api/v1",
    retries: RetryOptions = {},
  ) {
    this.retries = {
      maxRetries: retries.maxRetries ?? 3,
      fetch: retries.fetch ?? ((...args) => fetch(...args)),
      sleep: retries.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      onRetry: retries.onRetry ?? ((note) => console.error(`      ${note}`)),
    };
  }

  /**
   * Rate limits (429), server errors (5xx) and a 402 for the in-flight
   * budget clear up on their own, so they retry: after OpenRouter's
   * Retry-After when it gives one, else 5, 10 and 20 seconds. A 402 for
   * no credit, and any other 4xx, fails at once.
   */
  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.readRoot) return this.completeWithTools(req, req.readRoot);
    const body: any = await this.call(req, this.messages(req));
    return {
      text: body.choices?.[0]?.message?.content ?? "",
      model: body.model ?? req.model,
      costUsd: typeof body.usage?.cost === "number" ? body.usage.cost : undefined,
      ...(openRouterTokens(body.usage) ? { tokens: openRouterTokens(body.usage) } : {}),
    };
  }

  /**
   * A call that may read the repo: the model asks for tool calls, they run
   * here against `root`, and the results go back until it answers or the
   * turns run out. A model with no tool support answers from the prompt
   * alone, as without `readRoot`.
   */
  private async completeWithTools(req: CompletionRequest, root: string): Promise<CompletionResult> {
    const messages: any[] = this.messages(req);
    let cost: number | undefined;
    let tokens: TokenUsage | undefined;
    let model = req.model;
    for (let turn = 0; ; turn++) {
      const last = turn >= MAX_TOOL_TURNS;
      let body: any;
      try {
        body = await this.call(req, messages, last ? undefined : READ_TOOL_SPECS);
      } catch (e: any) {
        // OpenRouter answers 404 "No endpoints found that support tool use" for such a model.
        if (turn === 0 && /tool/i.test(String(e?.message))) return this.complete({ ...req, readRoot: undefined });
        throw e;
      }
      if (typeof body.usage?.cost === "number") cost = (cost ?? 0) + body.usage.cost;
      tokens = addTokens(tokens, openRouterTokens(body.usage));
      model = body.model ?? model;
      const message = body.choices?.[0]?.message ?? {};
      const calls: any[] = message.tool_calls ?? [];
      if (!calls.length || last) return { text: message.content ?? "", model, costUsd: cost, ...(tokens ? { tokens } : {}) };
      messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls });
      for (const call of calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function?.arguments || "{}");
        } catch {}
        messages.push({ role: "tool", tool_call_id: call.id, content: runReadTool(root, String(call.function?.name), args) });
      }
      if (turn === MAX_TOOL_TURNS - 1) messages.push({ role: "user", content: "That was your last tool call. Answer now." });
    }
  }

  private messages(req: CompletionRequest): any[] {
    return [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
  }

  /** One request, retried as `retryAfterMs` says. Resolves with the response body. */
  private async call(req: CompletionRequest, messages: any[], tools?: readonly unknown[]): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.send(req, messages, tools);
      if (res.ok) return res.json();
      const text = await res.text();
      const wait = attempt < this.retries.maxRetries ? retryAfterMs(res, text, attempt) : undefined;
      if (wait === undefined) throw new Error(`OpenRouter ${res.status} for ${req.tag}: ${text}`);
      this.retries.onRetry(`OpenRouter ${res.status} for ${req.tag}, retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${this.retries.maxRetries})`);
      await this.retries.sleep(wait);
    }
  }

  private send(req: CompletionRequest, messages: any[], tools?: readonly unknown[]): Promise<Response> {
    return this.retries.fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "flow-engine",
      },
      body: JSON.stringify({
        model: req.model,
        messages,
        temperature: req.temperature ?? 0.2,
        // Some providers refuse a JSON response format together with tools; the prompt asks for JSON anyway.
        ...(tools ? { tools } : req.json ? { response_format: { type: "json_object" } } : {}),
        ...(this.provider ? { provider: this.provider } : {}),
        usage: { include: true }, // returns cost so every node can log it
      }),
    });
  }

}

/** How long to wait before retrying a failed call, or undefined when a retry won't help. */
function retryAfterMs(res: Response, text: string, attempt: number): number | undefined {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {}
  const transient =
    res.status === 429 ||
    res.status >= 500 ||
    (res.status === 402 && body?.error?.metadata?.reason === "in_flight_budget_exhausted");
  if (!transient) return undefined;
  const told = Number(res.headers.get("retry-after") ?? body?.error?.metadata?.headers?.["Retry-After"]);
  const ms = Number.isFinite(told) && told > 0 ? told * 1000 : 5_000 * 2 ** attempt;
  return Math.min(ms, MAX_WAIT_MS);
}

// ── Claude Code ─────────────────────────────────────────────────────────────

/** Model IDs with this prefix run on the local Claude Code CLI instead of OpenRouter. */
export const CLAUDE_CODE_PREFIX = "claude-code/";

/** The effort levels `claude --effort` takes. */
export const CLAUDE_CODE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * A Claude Code model ID split into the `--model` alias and an optional
 * `--effort` level: `claude-code/opus@low` is Opus at low effort. Without a
 * level, Claude Code uses the model's own default.
 */
export function claudeCodeModel(model: string): { alias: string; effort?: string } {
  const [alias = "", effort] = model.slice(CLAUDE_CODE_PREFIX.length).split("@");
  if (effort !== undefined && !(CLAUDE_CODE_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error(`Unknown effort "${effort}" in ${model}. Use one of: ${CLAUDE_CODE_EFFORTS.join(", ")}.`);
  }
  return { alias, effort };
}

export function isClaudeCodeModel(model: string): boolean {
  return model.startsWith(CLAUDE_CODE_PREFIX);
}

/** Runs `claude` with these arguments, writes `input` to its stdin and resolves with stdout. */
export type ClaudeRunner = (args: string[], input: string) => Promise<string>;

/**
 * The local Claude Code CLI as a plain completion model. It uses whatever
 * sign-in `claude` already has, so it needs no key of its own.
 *
 * Each call is a fresh headless session with no settings files, no MCP
 * servers and no saved session: the model sees the system prompt and the
 * user message. Every tool is off, except Read, Grep and Glob on
 * `readRoot` when the request gives one. The part after the
 * prefix goes to `--model` (`sonnet`, `opus` or a full model name), and a
 * level after `@` goes to `--effort`, as in `claude-code/opus@low`;
 * `claude-code/default` leaves the choice to Claude Code. There is no
 * temperature setting, so `temperature` is ignored.
 */
export class ClaudeCodeClient implements ModelClient {
  constructor(private readonly run: ClaudeRunner = runClaudeCli) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const { alias, effort } = claudeCodeModel(req.model);
    const system = req.json ? `${req.system}\n\nReply with a single JSON object and nothing else.` : req.system;
    const args = [
      "-p",
      "--output-format", "json",
      // Only Read, Grep and Glob, and only with a folder to read: never a tool that writes or runs.
      ...(req.readRoot ? ["--tools", "Read,Grep,Glob", "--allowedTools", "Read", "Grep", "Glob", "--add-dir", req.readRoot] : ["--tools", ""]),
      "--system-prompt", system,
      "--setting-sources", "",
      "--strict-mcp-config",
      "--no-session-persistence",
      ...(alias && alias !== "default" ? ["--model", alias] : []),
      ...(effort ? ["--effort", effort] : []),
    ];

    const out = await this.run(args, req.user);
    let body: any;
    try {
      body = JSON.parse(out);
    } catch {
      throw new Error(`Claude Code returned no JSON for ${req.tag}: ${out.slice(0, 500)}`);
    }
    if (body.is_error) throw new Error(`Claude Code failed for ${req.tag}: ${body.result ?? body.subtype ?? "unknown error"}`);

    const used = Object.keys(body.modelUsage ?? {})[0];
    return {
      text: String(body.result ?? ""),
      model: used ? `${CLAUDE_CODE_PREFIX}${used}` : req.model,
      costUsd: typeof body.total_cost_usd === "number" ? body.total_cost_usd : undefined,
      ...(claudeTokens(body.usage) ? { tokens: claudeTokens(body.usage) } : {}),
    };
  }
}

/**
 * The most output tokens one reply may have. Claude Code's own default is
 * 32k, and an amendment's task list ran past it: the JSON was cut off, read
 * as nothing, and the amend reported 0 tasks. `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
 * in your environment still wins.
 */
export const CLAUDE_CODE_MAX_OUTPUT = "64000";

/**
 * Spawns `claude` from the system temp folder, so it never picks up a
 * project's CLAUDE.md. Async, so fan-out nodes run their calls in parallel.
 */
export const runClaudeCli: ClaudeRunner = (args, input) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? CLAUDE_CODE_MAX_OUTPUT };
    const { child, stopped } = spawnLimited("claude", args, { cwd: tmpdir(), env, stdio: ["pipe", "pipe", "pipe"], timeoutMs: 10 * 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new Error("claude-code models need the Claude Code CLI on your PATH.") : e),
    );
    child.on("close", (code) => {
      // A failed session still prints its JSON result; let the caller report it.
      if (code === 0 || stdout.trim().startsWith("{")) resolve(stdout);
      else if (/No such file or directory/.test(stderr)) reject(new Error("claude-code models need the Claude Code CLI on your PATH."));
      else reject(new Error(`claude ${stopped() ?? `exited with ${code}`}: ${(stderr || stdout).slice(0, 500)}`));
    });
    child.stdin!.end(input);
  });

// ── Routing ─────────────────────────────────────────────────────────────────

/** Sends each request to Claude Code or OpenRouter by its model ID. */
export class RoutingModelClient implements ModelClient {
  constructor(private readonly routes: { openrouter?: ModelClient; claudeCode?: ModelClient }) {}

  complete(req: CompletionRequest): Promise<CompletionResult> {
    const cc = isClaudeCodeModel(req.model);
    const client = cc ? this.routes.claudeCode : this.routes.openrouter;
    if (!client) throw new Error(`No ${cc ? "Claude Code" : "OpenRouter"} client for ${req.model} (${req.tag}).`);
    return client.complete(req);
  }
}

// ── Offline mock ────────────────────────────────────────────────────────────

/** Returns the canned text for a request, or undefined to fall through. */
export type MockResponder = (req: CompletionRequest) => string | undefined;

/**
 * Deterministic stand-in for offline runs and tests. Each flow registers
 * responders for its own tags, so the whole graph can run with no network.
 */
export class MockModelClient implements ModelClient {
  private responders: MockResponder[] = [];

  register(responder: MockResponder): this {
    this.responders.push(responder);
    return this;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    for (const r of this.responders) {
      const text = r(req);
      if (text !== undefined) return { text, model: `mock:${req.model}`, costUsd: 0 };
    }
    return {
      text: req.json ? "{}" : `[mock output for ${req.tag}]`,
      model: `mock:${req.model}`,
      costUsd: 0,
    };
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Pull the first JSON object out of a model reply (tolerates ```json fences and prose). */
/**
 * Why a JSON reply can't be read, or undefined when it can. A reply cut off
 * at the output limit has an opening brace and no closing one; say so, so
 * a step that gets nothing back can tell an empty answer from a broken one.
 */
export function unreadableReply(text: string): string | undefined {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const size = `${text.length} characters`;
  if (start === -1) return `the reply holds no JSON object (${size})`;
  try {
    JSON.parse(candidate.slice(start, end + 1));
    return undefined;
  } catch {
    return `the reply's JSON doesn't parse (${size}), most likely cut off at the output limit; it ends: ${JSON.stringify(text.slice(-120))}`;
  }
}

export function parseJsonReply<T>(text: string, fallback: T): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return fallback;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return fallback;
  }
}
