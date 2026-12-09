# @flows/core

Core holds everything the flows share. It has no LangGraph code, so every flow can use it and you can test it on its own.

| File | What it holds |
|---|---|
| `types.ts` | The contracts between flows: `PlannedTask`, `Finding`, `Verification`, `TriagedFinding`, `PriorFinding`, `Verdict` and `LogEntry`. `PriorFinding` is how delivery passes earlier rounds' findings back into review. |
| `config.ts` | `loadConfig`, which reads `.flows.yaml` and fills in defaults, `modelFor` and `reviewerModel`, which pick the model for a role, `costLimit`, which picks the cost limit for a plan's risk, and `DEFAULT_REVIEW_IGNORE`. [docs/configuration.md](../../docs/configuration.md) lists every setting. |
| `categories.ts` | The triage table review uses to set a finding's severity from its kind. `DEFAULT_CATEGORIES` is the built-in table, and `parseCategories` merges a project's `review.categories` over it and rejects bad entries. `categoryWarnings` warns when the table grows past `CATEGORY_WARN_AT` kinds, and `appendTriageGaps` writes `runs/<project>/triage-gaps.md`. See [Severity](../review/README.md#severity). |
| `deps.ts` | `createDeps`, which builds the model client and judge once per run and checks that every role it will call has a backend. Nodes get them through `FlowDeps` and never read environment variables or build clients themselves. `rolesInUse` lists the roles a run calls, `withClaudeCodeModels` moves every role to Claude Code for `--claude-code`, and `assertClaudeCodeAllowed` refuses Claude Code on a project whose `openrouter.provider.only` leaves out `anthropic`. |
| `models.ts` | The model layer: `CompletionRequest`, `CompletionResult`, `TokenUsage`, `OpenRouterClient`, `ClaudeCodeClient`, `RoutingModelClient`, `MockModelClient` and `parseJsonReply`. See [Model layer](#model-layer). |
| `read-tools.ts` | The three read tools an OpenRouter model gets when a call names a folder to read. See [Read tools](#read-tools). |
| `usage.ts` | `RecordingModelClient` and `setUsageLog`, which write one line per model call to the run's `usage.jsonl`. See [Usage log](#usage-log). |
| `judge.ts` | The judge interface and its three engines: `JevJudge`, `LlmJudge` and `MockJudge`. |
| `artifacts.ts` | Reads tasks, standards, the PRD and diffs, drops ignored files from a diff with `filterDiff`, and writes run output under `runs/` with `runDir` and `writeRunFile`. |
| `plan-files.ts` | Text edits to `docs/flow/tasks.yaml` that leave every other line as it was, such as `setTaskStatusText`, and `loadJournal`, which reads `runs/<project>/journal.md`. |
| `paths.ts` | `repoFiles` lists the files git tracks, and `planPathGaps` finds paths in open tasks that don't fit the repo, for `flows tasks` and delivery's plan gate. `layoutText` lists the repo's files for a planner's prompt. |
| `adrs.ts` | Reads ADRs with their status, relations and numbered clauses, resolves the ADRs a task needs, writes new ADRs from `templates/adr.md`, and checks each file against the template and each link on both sides. See [ADR format](#adr-format). |
| `prompts.ts` | `loadPrompt` reads `prompts/<name>.md`, and `render` fills in `{{placeholders}}`. `writingRules(audience)` returns the shared writing rules for the project owner or for developers. Walkthroughs, the Claude Code agent, the `docs` reviewer and the verifier use it. |
| `gates.ts` | `GateRequest` and `GateDecision`, the shapes a gate sends and gets back. |
| `log.ts` | `logEntry` and `totalCost`. |

## Judges

A judge answers small typed questions about one piece of state. It never writes prose, so code, not a model, decides what happens with the answer.

```ts
import { choice, noul } from "@flows/core";

const a = await deps.judge.ask(
  { finding, code },
  {
    real: noul("Is this a real problem introduced by this change?"),
    kind: choice("Which kind of problem is this?", { bug: "a bug in code that runs", security: "a security hole" }),
  },
);
// a.real.p is a probability; a.kind.choice is "bug" or "security".
```

There are three question types:

- `noul(instructions)` asks yes or no and returns `{ p }`, the probability of yes.
- `choice(instructions, options)` picks one option and returns `{ choice, confidence, probabilities }`. Jev gives a probability for every option in the same answer, at no extra cost. The LLM judge leaves `probabilities` out.
- `score(instructions, levels)` places the state on an ordered scale and returns `{ level, index, confidence }`.

`judgeEngine` in `deps.ts` picks the engine. `jev` and `llm` are explicit. `auto` picks Jev when `TYPESAFE_API_KEY` is set and the project has no `openrouter.provider.only` list, because Jev calls go straight to TypeSafe and that list can't restrict them. See [docs/configuration.md](../../docs/configuration.md#openrouter-and-judge).

## Model layer

Every generative node calls `deps.model.complete(request)` and gets a result back. The model ID in the request picks the backend, so nodes never know which one answered.

A `CompletionRequest` has these fields:

| Field | Meaning |
|---|---|
| `model` | The model ID, from `modelFor(config, role)` or `reviewerModel(config, id)`. |
| `system`, `user` | The system prompt and the message. |
| `json` | Asks for one JSON object back. OpenRouter gets `response_format`, unless the call has tools; Claude Code gets a line added to the system prompt. |
| `temperature` | OpenRouter only. The default is 0.2. |
| `tag` | The calling node, such as `review.security` or `delivery.plan`. Errors, the usage log and the mock client use it. |
| `readRoot` | A folder the model may read and search while it answers. See [Read tools](#read-tools). Without it, the model sees only the prompt. |
| `labels` | Extra labels for the usage log only, such as the verifier's tier. The model never sees them. |

A `CompletionResult` holds `text`, the `model` that answered, `costUsd` when the provider reports it and `tokens` when the provider reports them. `TokenUsage` counts `input`, `output`, `cacheRead` and `cacheWrite` tokens. Cache reads and writes are part of the input, counted apart because they are priced apart. `addTokens` adds two counts, `openRouterTokens` reads OpenRouter's `usage` and `claudeTokens` reads Claude Code's.

### Roles

`modelFor(config, role)` gives a role's model. `planner`, `implementer`, `reviewer` and `judge` fall back to `models.default`. `verifier` falls back to `models.judge`, then `models.default`. `verifierMinor` falls back to the verifier's model. `reviewerModel(config, id)` gives one specialist's model: its entry in `models.reviewers`, or the `reviewer` role's model.

### Clients

On a live run, `deps.model` is a `RecordingModelClient` around a `RoutingModelClient`. The router sends IDs that start with `claude-code/` to `ClaudeCodeClient` and everything else to `OpenRouterClient`, and fails a call whose backend the run didn't set up. The LLM judge uses the same client, so `models.judge` can sit on either backend.

`OpenRouterClient` posts to OpenRouter's chat completions endpoint with `openrouter.provider` and asks for the cost in the response. It retries a call that fails for a reason that clears up on its own: a rate limit (429), a server error (5xx) or a 402 for the in-flight credit budget. It waits as long as OpenRouter's `Retry-After` says, at most three minutes, or else 5, 10 and 20 seconds, and gives up after three retries. It prints a line for each wait. A 402 for no credit left, and any other 4xx, fails at once.

`ClaudeCodeClient` runs `claude -p` once per call, from the system temp folder, and reads the reply from its JSON output. It passes these flags:

| Flag | Value |
|---|---|
| `--output-format` | `json` |
| `--tools` | `""`, which turns every tool off. With `readRoot`, `Read,Grep,Glob` instead. |
| `--allowedTools`, `--add-dir` | Only with `readRoot`: `Read`, `Grep` and `Glob`, and the folder to read. |
| `--system-prompt` | The request's system prompt. |
| `--setting-sources` | `""`, so no settings file applies. |
| `--strict-mcp-config` | No MCP servers. |
| `--no-session-persistence` | No saved session. |
| `--model` | The part after `claude-code/`, left out for `default`. |
| `--effort` | The level after `@`, when there is one. |

The reply's `modelUsage` names the model that answered, `total_cost_usd` gives the cost and `usage` gives the tokens. A reply with `is_error` set fails the call. `ClaudeCodeClient` takes a `ClaudeRunner`, so tests can swap in a fake `claude`, as `test/models.test.ts` does.

`MockModelClient` returns canned answers; see [Mocks](#mocks).

To add another backend, implement `ModelClient`, give it a prefix and add a route in `RoutingModelClient` and `createDeps`.

## Read tools

A request with `readRoot` lets the model read the folder while it answers. Delivery's verifier uses it on the task's worktree, so it can settle a finding that rests on a file nobody showed it, such as `package.json`.

Claude Code gets its own Read, Grep and Glob tools on the folder. An OpenRouter model gets three tools of the same kind through function calling, defined in `READ_TOOL_SPECS` and run by `runReadTool` in `read-tools.ts`:

| Tool | Arguments | What it returns |
|---|---|---|
| `read_file` | `path`, and optionally `start_line` and `end_line` | The file's lines, numbered. |
| `search` | `pattern`, an extended regular expression, and optionally `path` | Matching lines as `path:line:text`, from `git grep -n -I -E --untracked`. It searches tracked and untracked files and skips ignored ones, such as `node_modules`. |
| `list_files` | Optionally `path` | The files under the folder, from `git ls-files --cached --others --exclude-standard`. |

`insideRoot` keeps every tool inside the folder. It refuses an absolute path, a path that climbs out with `..`, and a path whose real location, after following symlinks, lies outside the folder. A refused or failed call comes back as an `error:` line, so the model can try again. Each result stops at `TOOL_RESULT_LIMIT`, 20,000 characters, with a note that it was cut.

The model gets at most `MAX_TOOL_TURNS`, 12, rounds of tool calls. After the last one, the client tells it to answer and sends the next request without tools. The cost and tokens of every round add up into one result. When OpenRouter refuses tools for the model on the first turn, the client answers from the prompt alone, as without `readRoot`.

## Usage log

`RecordingModelClient` writes one JSON line per model call to the file `setUsageLog(path)` names. The CLI points it at `usage.jsonl` in each run folder once it knows the run id. Before that, or with no file set, it writes nothing. A failed write never fails the flow. Offline runs use the mock client directly, so they write no usage log.

| Field | Meaning |
|---|---|
| `at` | When the call started, as an ISO time. |
| `tag` | The calling node, such as `review.verify`. |
| `requested` | The model ID the node asked for. |
| `model` | The model that answered, when the provider names it. |
| `tokens` | The call's `TokenUsage`, when the provider reports it. |
| `costUsd` | The call's cost, when the provider reports it. |
| `ms` | How long the call took. |
| `readRepo` | `true` when the call had `readRoot`. |
| `labels` | The request's labels. The verifier sets `tier` to `major`, `minor` or `mixed`, and `shadow` to `1` for a call that only samples the minor model's work. |
| `error` | The first line of the error, at most 300 characters, when the call failed. |

`flows report` adds up these lines for each run's tokens.

## ADR format

`adrs.ts` reads `docs/flow/adr/NNNN-*.md` in the artifacts folder and skips other files, such as a README. Every ADR follows Nygard's structure, filled from `templates/adr.md`, with its metadata in YAML front matter, as [MADR's ADR-0013](https://adr.github.io/madr/decisions/0013-use-yaml-front-matter-for-meta-data.html) lays it out, so tools can sort and query it:

```markdown
---
status: accepted
date: 2026-11-15
applies-to: [src/main/scan/**]
relations:
  - kind: amends
    adr: ADR-0001
    clauses: [2]
    note: allows reading config files to find filter drivers
---

# Scanned repos are untrusted

## Context
Why a decision is needed.

## Decision
1. One rule a reviewer can check.
2. The next rule.

## Consequences
What becomes easier or harder.
```

- **File name:** `NNNN-<slug of the title>.md`. The number lives only here, and the engine calls the ADR `ADR-NNNN`.
- **Title:** the `# <title>` heading, the only line before Context. It doesn't repeat the number.
- **status:** `proposed`, `accepted`, `superseded` or `deprecated`.
- **date:** the day the ADR was written, as `YYYY-MM-DD`.
- **applies-to:** optional globs for the files the decision governs. Leave it out when the decision governs the whole repo.
- **relations:** `[]`, or one entry per link with `kind`, `adr`, and `clauses` and `note` when they apply. The kinds are `supersedes`, `superseded-by`, `amends`, `amended-by` and `related-to`. Each relation is recorded on both ADRs. `status`, `date` and the body follow MADR; `applies-to` and `relations` are the engine's own keys, and MADR's optional ones, such as `decision-makers` and `tags`, may sit beside them.
- **Decision:** a numbered list of clauses, each one rule. A clause can wrap onto lines indented by two spaces or more. Anything else in the section is a format problem.

Tasks, findings and other ADRs cite a clause as `ADR-0001 clause 2`, or `ADR-0001 clauses 2 and 3`. An accepted ADR's body never changes. To change part of a decision, write a new ADR with an `amends` relation to ADR-0001 clause 2, and add an `amended-by` relation to ADR-0006 with the same clause to ADR-0001. To replace a whole decision, use `supersedes` and set the old ADR's status to `superseded`.

Older engine ADRs kept the metadata in the body: an `# ADR-NNNN: <title>` heading, a `Date:` line, an `Applies to:` line and Status and Relations sections. The engine still reads them, and `flows doctor` reports each one. `flows doctor --fix adrs` moves their metadata into front matter without a model call; it needs a model only for ADRs in another tool's format. `toFrontMatter` does the move, and `setAdrStatusText` and `addRelationText` call it before they edit a file, so an amendment that touches an older ADR moves it too.

`loadAdrs(config, ids)` follows the links when it gathers a task's ADRs. It swaps a superseded ADR for its replacement, adds any ADRs that amend one it returns, and skips deprecated ones. An id can name a clause, such as `ADR-0001 clause 2`; the whole ADR comes back. Without `ids`, it returns every ADR in force.

`adrBrief` renders an ADR for a model: the heading, then each clause by number, with a note on each clause another ADR amends. Every flow uses it, so the planner, the coding agent, the reviewers and the verifier all see the same numbering.

`renderAdr` writes a new ADR from the template, with the front matter's keys in a fixed order, and `adrTemplateGuide` fills the template with instructions for a coding agent that has to write one by hand.

`checkAdrs` lists format problems, one-sided links, links whose clauses differ between the two sides, amendments that name no clause or a clause that doesn't exist, clause citations that point at nothing, and statuses that disagree with their relations. `flows adrs` prints the ADRs and those problems.

## Mocks

`MockModelClient` and `MockJudge` return canned answers. Each flow registers its own in `mocks.ts`, keyed on the `tag` a node sends with each model call, such as `review.security` or `delivery.plan`. A request that no responder handles gets an empty JSON object or a placeholder string.

## Tests

`test/adrs.test.ts` covers relations and clause numbers, the template, format problems, moving an older ADR into front matter, how a task's ADRs follow supersessions and amendments, and `checkAdrs`. `test/deps.test.ts` covers how the judge engine and backends are picked, `rolesInUse`, per-specialist models, `--claude-code` and the Anthropic guard. `test/judge.test.ts` covers how Jev scores map to levels. `test/models.test.ts` covers `ClaudeCodeClient` with and without `readRoot`, `--effort`, `RoutingModelClient`, the OpenRouter retries, the read tools and their containment, the OpenRouter tool loop and its fallback, and the usage log. `test/categories.test.ts` covers the triage table. `test/paths.test.ts` covers path gaps and the repo layout. `test/plan-files.test.ts` covers text edits to `tasks.yaml` and to an ADR's front matter, ready tasks and the journal. `test/standards.test.ts` covers project standards and `writingRules`. Run them with `pnpm test` from the engine root.
