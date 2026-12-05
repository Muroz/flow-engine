import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeCodeClient, OpenRouterClient, RoutingModelClient, runReadTool, type ClaudeRunner, type ModelClient } from "../src";

/** A fake `claude` that records its arguments and replies with a canned JSON result. */
function fakeClaude(reply: Record<string, unknown>) {
  const calls: { args: string[]; input: string }[] = [];
  const run: ClaudeRunner = async (args, input) => {
    calls.push({ args, input });
    return JSON.stringify(reply);
  };
  return { calls, run };
}

const req = { tag: "review.security", system: "Be strict.", user: "the diff", json: true };

test("ClaudeCodeClient runs a tool-less session, passes the model and returns text and cost", async () => {
  const claude = fakeClaude({ result: '{"findings":[]}', total_cost_usd: 0.002, modelUsage: { "claude-opus-5-5": {} } });
  const res = await new ClaudeCodeClient(claude.run).complete({ ...req, model: "claude-code/opus" });

  const { args, input } = claude.calls[0]!;
  assert.equal(input, "the diff");
  const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--model"), "opus");
  assert.match(flag("--system-prompt"), /^Be strict\.\n\nReply with a single JSON object/);
  assert.deepEqual(res, { text: '{"findings":[]}', model: "claude-code/claude-opus-5-5", costUsd: 0.002 });
});

test("claude-code/default leaves the model to Claude Code", async () => {
  const claude = fakeClaude({ result: "ok" });
  await new ClaudeCodeClient(claude.run).complete({ ...req, json: false, model: "claude-code/default" });
  assert.ok(!claude.calls[0]!.args.includes("--model"));
});

test("ClaudeCodeClient reports a failed session", async () => {
  const claude = fakeClaude({ is_error: true, result: "Not logged in" });
  await assert.rejects(new ClaudeCodeClient(claude.run).complete({ ...req, model: "claude-code/sonnet" }), /Not logged in/);
});

test("RoutingModelClient sends claude-code/ IDs to Claude Code and everything else to OpenRouter", async () => {
  const named = (name: string): ModelClient => ({ complete: async (r) => ({ text: name, model: r.model }) });
  const router = new RoutingModelClient({ openrouter: named("or"), claudeCode: named("cc") });
  assert.equal((await router.complete({ ...req, model: "claude-code/sonnet" })).text, "cc");
  assert.equal((await router.complete({ ...req, model: "openai/gpt-5.5" })).text, "or");
  assert.throws(() => new RoutingModelClient({}).complete({ ...req, model: "openai/gpt-5.5" }), /No OpenRouter client/);
});

// ── OpenRouter retries ──────────────────────────────────────────────────────

const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }], model: "m", usage: { cost: 0.01 } }), { status: 200 });
const inFlight = (retryAfter?: string) =>
  new Response(
    JSON.stringify({ error: { code: 402, message: "in flight", metadata: { reason: "in_flight_budget_exhausted", headers: { "Retry-After": "120" } } } }),
    { status: 402, headers: retryAfter ? { "Retry-After": retryAfter } : {} },
  );

/** An OpenRouter client whose fetch replays `replies` in order and whose sleep only records the wait. */
function fakeOpenRouter(replies: (() => Response)[]) {
  const waits: number[] = [];
  const notes: string[] = [];
  let calls = 0;
  const client = new OpenRouterClient("key", undefined, undefined, {
    fetch: async () => replies[calls++]!(),
    sleep: async (ms) => void waits.push(ms),
    onRetry: (note) => notes.push(note),
  });
  return { client, waits, notes, calls: () => calls };
}

test("OpenRouter: a 402 for in-flight budget waits as long as it's told, then retries", async () => {
  const f = fakeOpenRouter([() => inFlight("30"), ok]);
  const res = await f.client.complete({ ...req, model: "openai/gpt-5.5" });
  assert.equal(res.text, "hi");
  assert.deepEqual(f.waits, [30_000]);
  assert.equal(f.calls(), 2);
  assert.match(f.notes[0]!, /402 for review\.security, retrying in 30s/);
});

test("OpenRouter: Retry-After inside the error body counts when the header is missing", async () => {
  const f = fakeOpenRouter([() => inFlight(), ok]);
  await f.client.complete({ ...req, model: "openai/gpt-5.5" });
  assert.deepEqual(f.waits, [120_000]);
});

test("OpenRouter: 429 and 5xx retry with backoff, and give up after three retries", async () => {
  const busy = () => new Response("busy", { status: 503 });
  const f = fakeOpenRouter([busy, () => new Response("slow down", { status: 429 }), busy, busy]);
  await assert.rejects(f.client.complete({ ...req, model: "openai/gpt-5.5" }), /OpenRouter 503 for review\.security/);
  assert.equal(f.calls(), 4);
  assert.deepEqual(f.waits, [5_000, 10_000, 20_000]);
});

test("OpenRouter: a 402 that means no credit left, and other 4xx errors, fail at once", async () => {
  const noCredit = () => new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }), { status: 402 });
  const f = fakeOpenRouter([noCredit]);
  await assert.rejects(f.client.complete({ ...req, model: "openai/gpt-5.5" }), /OpenRouter 402 for review\.security: .*Insufficient credits/);
  assert.equal(f.calls(), 1);
  const g = fakeOpenRouter([() => new Response("bad request", { status: 400 })]);
  await assert.rejects(g.client.complete({ ...req, model: "openai/gpt-5.5" }), /OpenRouter 400/);
  assert.equal(g.calls(), 1);
});

test("an @effort suffix on a Claude Code model goes to --effort", async () => {
  const { ClaudeCodeClient, claudeCodeModel } = await import("../src");
  let seen: string[] = [];
  const run = async (args: string[]) => ((seen = args), JSON.stringify({ result: "{}", total_cost_usd: 0 }));
  await new ClaudeCodeClient(run).complete({ tag: "t", model: "claude-code/opus@low", system: "s", user: "u" });
  assert.deepEqual(seen.slice(seen.indexOf("--model"), seen.indexOf("--model") + 4), ["--model", "opus", "--effort", "low"]);
  await new ClaudeCodeClient(run).complete({ tag: "t", model: "claude-code/opus", system: "s", user: "u" });
  assert.equal(seen.includes("--effort"), false, "no suffix leaves the model's default");
  assert.throws(() => claudeCodeModel("claude-code/opus@lowest"), /Unknown effort "lowest"/);
});

// ── Reading the repo ────────────────────────────────────────────────────────

function repoWithPackageJson(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "read-tools-"));
  const outside = mkdtempSync(join(tmpdir(), "read-tools-out-"));
  t.after(() => [root, outside].forEach((d) => rmSync(d, { recursive: true, force: true })));
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "package.json"), '{\n  "devDependencies": {\n    "postcss": "^8.5.34"\n  }\n}\n');
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts", "check.mts"), "import postcss from 'postcss';\n");
  writeFileSync(join(outside, "secret.txt"), "token\n");
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  return root;
}

test("the read tools read, search and list inside the repo, and nothing outside it", (t) => {
  const root = repoWithPackageJson(t);
  assert.equal(runReadTool(root, "read_file", { path: "package.json", start_line: 3, end_line: 3 }), '3\t    "postcss": "^8.5.34"');
  assert.match(runReadTool(root, "search", { pattern: "postcss" }), /package\.json:3:.*postcss[\s\S]*scripts\/check\.mts:1:/);
  assert.equal(runReadTool(root, "search", { pattern: "nothing-matches-this" }), "(no matches)");
  assert.match(runReadTool(root, "list_files", { path: "scripts" }), /^scripts\/check\.mts$/m);
  assert.match(runReadTool(root, "read_file", { path: "../etc/passwd" }), /outside the repo/);
  assert.match(runReadTool(root, "read_file", { path: "/etc/passwd" }), /outside the repo/);
  assert.match(runReadTool(root, "read_file", { path: "link.txt" }), /outside the repo/, "a symlink out of the repo");
});

test("OpenRouter with readRoot runs the model's tool calls in the repo until it answers, and adds up the cost", async (t) => {
  const root = repoWithPackageJson(t);
  const bodies: any[] = [];
  const replies = [
    { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"package.json"}' } }] } }], usage: { cost: 0.01 } },
    { choices: [{ message: { content: '{"verdicts":[{"id":1,"verdict":"invalid"}]}' } }], model: "m", usage: { cost: 0.02 } },
  ];
  const client = new OpenRouterClient("key", undefined, undefined, {
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200 });
    },
  });
  const res = await client.complete({ ...req, model: "openai/gpt-5.5", readRoot: root });
  assert.equal(res.text, '{"verdicts":[{"id":1,"verdict":"invalid"}]}');
  assert.ok(Math.abs(res.costUsd! - 0.03) < 1e-9);
  assert.deepEqual(bodies[0].tools.map((x: any) => x.function.name), ["read_file", "search", "list_files"]);
  assert.equal(bodies[0].response_format, undefined, "tools and a JSON response format don't mix on every provider");
  const result = bodies[1].messages.at(-1);
  assert.equal(result.role, "tool");
  assert.match(result.content, /"postcss": "\^8\.5\.34"/);
});

test("OpenRouter with readRoot falls back to a plain call for a model without tool support", async (t) => {
  const root = repoWithPackageJson(t);
  const bodies: any[] = [];
  const client = new OpenRouterClient("key", undefined, undefined, {
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return bodies.length === 1
        ? new Response('{"error":{"message":"No endpoints found that support tool use"}}', { status: 404 })
        : new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    },
  });
  assert.equal((await client.complete({ ...req, model: "x/y", readRoot: root })).text, "{}");
  assert.equal(bodies[1].tools, undefined);
  assert.deepEqual(bodies[1].response_format, { type: "json_object" });
});

test("ClaudeCodeClient with readRoot turns on Read, Grep and Glob for that folder only", async () => {
  const claude = fakeClaude({ result: "{}" });
  await new ClaudeCodeClient(claude.run).complete({ ...req, model: "claude-code/opus", readRoot: "/repo/worktree" });
  const { args } = claude.calls[0]!;
  const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
  assert.equal(flag("--tools"), "Read,Grep,Glob");
  assert.equal(flag("--add-dir"), "/repo/worktree");
  assert.deepEqual(args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--allowedTools") + 4), ["Read", "Grep", "Glob"]);
});

test("every call through the recording client lands in the run's usage log, with tokens, labels and errors", async (t) => {
  const { RecordingModelClient, setUsageLog } = await import("../src");
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "usage-"));
  t.after(() => {
    setUsageLog(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "run", "usage.jsonl");
  setUsageLog(file);
  const tokens = { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 };
  const inner: ModelClient = { complete: async (r) => (r.tag === "bad" ? Promise.reject(new Error("401 expired\nmore")) : { text: "ok", model: "claude-code/claude-sonnet-5-5", costUsd: 0.01, tokens }) };
  const client = new RecordingModelClient(inner);
  await client.complete({ ...req, model: "claude-code/sonnet", labels: { tier: "minor" }, readRoot: "/repo" });
  await assert.rejects(client.complete({ ...req, tag: "bad", model: "x/y" }), /401/);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map(({ at, ms, ...rest }) => rest),
    [
      { tag: "review.security", requested: "claude-code/sonnet", readRepo: true, labels: { tier: "minor" }, model: "claude-code/claude-sonnet-5-5", tokens, costUsd: 0.01 },
      { tag: "bad", requested: "x/y", model: "x/y", error: "401 expired" },
    ],
  );
});

test("unreadableReply tells a reply cut off mid-JSON from a readable or empty one", async () => {
  const { unreadableReply } = await import("../src/models");
  assert.equal(unreadableReply('{"added": []}'), undefined);
  assert.equal(unreadableReply('Here it is:\n```json\n{"added": [1]}\n```'), undefined);
  assert.match(unreadableReply('{"added": [{"id": "T-new-1", "title": "Plugin regis')!, /doesn't parse \(\d+ characters\), most likely cut off at the output limit; it ends: ".*Plugin regis"/);
  assert.match(unreadableReply("I drafted the tasks above.")!, /holds no JSON object/);
});

test("the Claude Code CLI gets a higher per-reply output limit unless the environment sets one", async () => {
  const { CLAUDE_CODE_MAX_OUTPUT } = await import("../src/models");
  assert.equal(CLAUDE_CODE_MAX_OUTPUT, "64000");
});
