# Configuration

Each project keeps its flow settings in `.flows.yaml`. `loadConfig` in `packages/core/src/config.ts` reads it from the artifacts folder: the repo itself, or the folder you pass with `--artifacts`. Every key is optional. Without the file, every setting takes the default below.

## Example

```yaml
project: sample-project

models:
  default: anthropic/claude-sonnet-5.5
  reviewer: openai/gpt-5.5
  judge: openai/gpt-5.4-mini

openrouter:
  provider:
    data_collection: deny

judge:
  engine: auto

claudeCode:
  model: opus

review:
  reviewers: [spec, correctness, security, tests, architecture, docs]
  minConfidence: 0.6
  escalateAtSeverity: blocker
  dropSeverities: [nit]
  ignore: ["src/generated/**"]
  categories:
    missingTests: minor
    pii:
      description: personal data logged or sent to a third party
      severity: blocker

delivery:
  maxAttempts: 3
  autoApproveRisk: low
  agent: diff-file
  maxCostUsd: { low: 10, medium: 15, high: 25 }
  retryAttempts: 1
  checks:
    - npm test --silent
  afterMerge:
    - npm install

standards:
  - path: docs/standards/modules.md
    reviewers: [architecture, correctness]
  - docs/standards/naming.md

conventions:
  - Route handlers live in src/routes and stay thin; logic goes in src/services.
```

## Settings

### Project and paths

| Key | Default | Meaning |
|---|---|---|
| `project` | The repo folder's name | Names the run folder, `runs/<project>/`, and the worktree folder. Keep it unique across projects. |
| `artifacts` | The folder holding `.flows.yaml` | Where `docs/prd.md`, `docs/adr/` and `plan/tasks.yaml` live. A relative path resolves against the folder holding `.flows.yaml`. |

### Models

A model ID picks its backend:

- An OpenRouter slug, such as `openai/gpt-5.5`, goes through OpenRouter. Check the list at [openrouter.ai/models](https://openrouter.ai/models).
- `claude-code/<model>` runs the local `claude` CLI with its own sign-in. The part after the slash goes to `claude --model`: an alias such as `sonnet`, `opus` or `haiku`, or a full model name. `claude-code/default` lets Claude Code pick.

Each role can use either backend, and one run can mix them.

| Key | Default | Used by |
|---|---|---|
| `models.default` | `anthropic/claude-sonnet-5.5` | Any role you don't set. |
| `models.planner` | `models.default` | Delivery's plan and walkthrough, and every planning node except `compareOptions`. |
| `models.implementer` | `models.default` | The Claude Code agent, when `delivery.agent` is `claude-code`. A `claude-code/<model>` ID sets its `--model`. With an OpenRouter slug, the agent uses `claudeCode.model`. |
| `models.reviewer` | `openai/gpt-5.5` | The review specialists and planning's `compareOptions`. Keep it on a different vendor from the implementer, so the checker isn't grading its own work. |
| `models.judge` | `openai/gpt-5.4-mini` | The LLM judge. Only used when Jev isn't. |
| `models.verifier` | `models.judge` | Checks each review finding before the agent sees it. It reads the whole file, every ADR and standard, and earlier rounds' findings, then calls the finding valid, invalid, a conflict or unseen. An unseen finding rests on code the verifier wasn't shown, and goes on unchecked. It always calls this model, even when Jev is the judge. |
| `models.verifierMinor` | `models.verifier` | Checks the findings a reviewer rated minor or nit, which never block a merge. A cheaper model fits here, such as `claude-code/sonnet`. Each finding's verdict records the model and tier that gave it, in the run's `verify.jsonl`. |
| `models.reviewers` | none | A model for one review specialist, by id, in place of `models.reviewer`, for example `architecture: claude-code/opus@low` to run a specialist that rarely finds anything at lower effort. A level after `@` on a `claude-code/` model goes to `claude --effort` (`low`, `medium`, `high`, `xhigh` or `max`); without one, Claude Code uses the model's default, which is `medium` for Opus 5.5. flow-engine starts `claude` without your settings files, so your own `effortLevel` doesn't apply. With `--claude-code`, a specialist keeps its own model only when that is a `claude-code/` model; otherwise it runs on `models.reviewer`. |

`createDeps` in `packages/core/src/deps.ts` checks the roles a run will call before it starts. It fails with the list of roles that need `OPENROUTER_API_KEY` when the key is missing. With `--claude-code`, or `FLOWS_CLAUDE_CODE=1`, it moves every role that isn't already on `claude-code/` to `claude-code/<claudeCode.model>`, which is `claude-code/opus` unless you set `claudeCode.model`. That includes the judge and the verifier.

Each Claude Code call runs `claude -p` from the system temp folder with every tool off, no settings files, no MCP servers and no saved session. The model sees the node's system prompt and message and nothing else, so a project's `CLAUDE.md` never leaks in. Claude Code has no temperature setting, so the flows can't lower it for judges. The cost the report shows is Claude Code's list-price figure. On a Claude plan, that isn't what you pay.

Claude Code sends prompts straight to Anthropic, so `openrouter.provider` can't restrict it. A project whose `openrouter.provider.only` list leaves out `anthropic` refuses `claude-code/` models and `--claude-code`.

### OpenRouter and judge

| Key | Default | Meaning |
|---|---|---|
| `openrouter.provider` | `{ data_collection: deny }` | Sent to OpenRouter as its `provider` routing object. Use it to follow a client's AI policy, for example `only: [anthropic]`. It covers every OpenRouter call, but not Jev or Claude Code. An `only` list without `anthropic` also keeps Claude Code models out. |
| `judge.engine` | `auto` | `jev` uses Jev and fails without `TYPESAFE_API_KEY`. `llm` uses `models.judge` on its backend. `auto` uses Jev when the key is set and `openrouter.provider.only` isn't, and the LLM judge otherwise. |

Jev calls go straight to TypeSafe, not through OpenRouter, so `openrouter.provider` can't restrict them. Review triage sends Jev each finding with its file's diff and the task's title and acceptance criteria. Delivery sends it the task and plan. Planning sends it the brief, and the task list with the text of each requirement it checks. Setting `openrouter.provider.only` marks a project as having an AI policy: under `auto`, its judges then use the LLM judge, which follows that policy. Set `judge.engine: jev` on such a project only once the client has approved TypeSafe.

### Review

| Key | Default | Meaning |
|---|---|---|
| `review.reviewers` | All six | Which specialists run. `spec` only runs with a task that has acceptance criteria. `architecture` only runs when there are ADRs, conventions or a standard listed for it. `docs` only runs when the diff changes docs or adds comments. |
| `review.minConfidence` | `0.6` | Applies only to findings the verifier couldn't check: the judge drops those it is less sure of than this. The verifier decides the rest, dropping invalid findings and sending conflicts to you. |
| `review.escalateAtSeverity` | `blocker` | A finding this severe that the judge is unsure of goes to you instead of being dropped, and so does a conflict with a rule this severe. `major` makes the flow ask you more often. Findings the verifier ruled out never count as unsure. |
| `review.dropSeverities` | `[nit]` | Severities that never reach you. Add `minor` to see only blocking issues. |
| `review.categories` | The built-in table | Changes to the triage table, the kinds of problem the judge picks from and the severity each sets. A severity alone, such as `missingTests: minor`, changes a built-in kind. `{ description, severity }` adds a kind, or replaces a built-in one; the judge reads the description. `other` is reserved. Loading the config fails on a bad entry and names it, and every run prints a warning when the table has more than 15 kinds. See [Severity](../packages/review/README.md#severity). |
| `review.laterRounds` | `changed` | Which reviewers run after a task's first review round. `changed` runs `spec`, the reviewers whose area the round's changes touch, and each reviewer with a finding from the last round. A change to code gets `correctness`, `security` and `tests`, plus `architecture` for a new file or a changed import and `docs` for a new comment; a change to tests only gets `tests`; a change to docs or comments only gets `docs`; a new or edited ADR gets `architecture` and `docs`. `changed` also shows those reviewers only the files the round changed. `all` runs every reviewer on the whole diff every round. |
| `review.verifierShadowRate` | `0` | With `models.verifierMinor` set, the share of minor findings that `models.verifier` also checks, from 0 to 1, so you can compare the two models. The minor model's verdict still decides; the other is recorded beside it, and `flows report` shows how often they agree. A finding is picked by its title and file, so a rerun picks the same ones. |
| `review.ignore` | `[]` | File patterns that review and walkthroughs skip, added to the built-in list of lockfiles, build output, source maps and snapshots. A pattern without a slash matches the file name in any folder, such as `*.generated.ts`. `**` matches any number of folders. |

### Delivery

| Key | Default | Meaning |
|---|---|---|
| `delivery.agent` | `diff-file` | Who writes the code. `diff-file` replays the diff from `--diff-file`, or `--base...--head`, in a git worktree per task on every attempt, for demos, tests and running a ready-made patch through checks and review. `claude-code` runs Claude Code in a git worktree per task. `--offline` always uses `diff-file`. |
| `delivery.agentTools` | Read and edit tools, plus one `Bash(<check>)` rule per check | The Claude Code tool allow-list, in Claude Code's `--allowedTools` syntax. The agent and the planner both see it. A criterion that needs a command outside it opens the plan gate, and a round where the agent reports `Blocked:` sends a fix verdict to the escalate gate. Allow a script runner such as `Bash(pnpm exec:*)` to let the agent run scripts that use git or node. |
| `delivery.afterMerge` | `[]` | Shell commands delivery runs in the repo after a merge lands, such as `pnpm install`, so your own checkout matches the merged code. They run in order and stop at the first failure. A failure doesn't undo the merge: the merge note names the command for you to run again. Checks that should block a merge, such as a build, belong in `delivery.checks`. |
| `delivery.copyToWorktree` | `[]` | Files git doesn't track, such as `.env`, that the agent's worktree needs. Delivery copies each one from the repo into the worktree when the worktree doesn't have it yet, and keeps an existing copy, since the agent may have changed it. |
| `delivery.checks` | `[]` | Shell commands run after each attempt, in the agent's worktree when there is one and in the repo when there isn't. Each has ten minutes. With none, checks count as passed. |
| `delivery.maxAttempts` | `3` | The stop rule. After this many failed attempts, the flow asks you. |
| `delivery.autoApproveRisk` | `low` | Plans at or below this risk skip the plan gate, unless a criterion needs a command the agent can't run or the task names a path that doesn't fit the repo. `none` shows you every plan. `medium` only stops for high-risk plans. |
| `delivery.maxCostUsd` | `{ low: 10, medium: 15, high: 25 }` | Model spend in US dollars after which a run stops and asks you. Give one number for every run, or a limit for each plan risk; a risk you leave out keeps its default. It counts every call at list price, the Claude Code agent's included, even when your Claude plan covers it. In the repo-dashboard runs a whole low-risk task cost $2 to $9, a medium-risk one $10 to $14 and a high-risk one about $20. A `retry` or `fix` starts the count again. `0` turns the limit off. |
| `delivery.retryAttempts` | `1` | Extra attempts you get when you choose `retry` at the escalate gate or `fix` at the merge gate. It raises the attempt limit; the count keeps going. |

### Claude Code

| Key | Default | Meaning |
|---|---|---|
| `claudeCode.model` | `opus` | The model for local Claude Code when a role doesn't name one: the coding agent, and every role under `--claude-code`. Use an alias such as `opus` or `sonnet`, or a full model name such as `claude-opus-5-5`. `default` lets Claude Code choose. |

### Conventions and standards

| Key | Default | Meaning |
|---|---|---|
| `conventions` | `[]` | Free-text team rules. The architecture reviewer checks against them, and the Claude Code agent gets them in its prompt. |
| `standards` | `[]` | Project rules files, relative to the artifacts folder. Each entry has a `path` and the `reviewers` that check against it. A plain path is shorthand for `reviewers: [architecture]`. The Claude Code agent is told to read every file before it starts; each reviewer gets the text of its own. Commit the files to the base branch, because the agent reads them in its worktree. A missing file prints a warning and is skipped. |

## Environment variables

The CLI reads `.env` in the engine root. `.env.example` lists the variables.

| Variable | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | Needed when at least one role in the run uses an OpenRouter slug. |
| `TYPESAFE_API_KEY` | Turns on Jev when `judge.engine` is `jev`, or `auto` with no `openrouter.provider.only`. |
| `FLOWS_OFFLINE` | `1` has the same effect as `--offline`. |
| `FLOWS_CLAUDE_CODE` | `1` has the same effect as `--claude-code`. |
