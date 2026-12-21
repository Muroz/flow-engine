# Configuration

Each project keeps its flow settings in `.flows.yaml`. `loadConfig` in `packages/core/src/config.ts` reads it from the artifacts folder: the repo itself, or the folder you pass with `--artifacts`. Every key is optional. Without the file, every setting takes the default below, from `DEFAULTS` in the same file.

## Example

This file sets every key. Most projects need only a few of them.

```yaml
project: sample-project
# artifacts: ../workspace    # where the documents live, relative to this file
# paths:                      # each document's path; the defaults follow what the repo has
#   adrs: docs/decisions
# tasks:
#   idPattern: '^WEB-\d{4}$'   # ids for ad hoc tasks

models:
  default: anthropic/claude-sonnet-5.5
  planner: anthropic/claude-sonnet-5.5
  implementer: claude-code/opus
  reviewer: openai/gpt-5.5
  judge: openai/gpt-5.4-mini
  verifier: claude-code/opus
  verifierMinor: claude-code/sonnet
  reviewers:
    architecture: claude-code/opus@low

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
  ignore: ["src/generated/**", "*.generated.ts"]
  laterRounds: changed
  verifierShadowRate: 0.2
  categories:
    missingTests: minor
    pii:
      description: personal data logged or sent to a third party
      severity: blocker

delivery:
  agent: claude-code
  maxAttempts: 3
  retryAttempts: 1
  autoApproveRisk: low
  maxCostUsd: { low: 10, medium: 15, high: 25 }
  checks:
    - npm test --silent
  agentTools: [Read, Edit, Write, Glob, Grep, "Bash(npm test --silent)", "Bash(npm exec:*)"]
  copyToWorktree: [.env]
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
| `artifacts` | The folder holding `.flows.yaml` | The folder the document paths below are relative to. A relative path resolves against the folder holding `.flows.yaml`. |
| `paths.adrs` | `docs/flow/adr`; a repo not moved yet keeps `docs/adr`, `.flows/adr` or another tool's ADR folder such as `docs/decisions` | Where ADRs live. The engine reads other tools' formats too, such as adr-tools and MADR; `flows doctor` says which files aren't in its template. An ADR's optional `applies-to` front matter key lists globs for the files it governs; see [ADR disclosure](#adr-disclosure). |
| `paths.prd` | `docs/flow/prd.md`, or `docs/prd.md` or `.flows/prd.md` in a repo not moved yet | The PRD. Optional: planning works from the code and your requests without one. |
| `paths.tasks` | `docs/flow/tasks.yaml`, or `plan/tasks.yaml` or `.flows/tasks.yaml` in a repo not moved yet | The task list, with `tasks.store: file`. Delivery creates it when it first records an ad hoc task. |
| `paths.feedback` | `feedback/` beside the task list, or `plan/` beside `plan/tasks.yaml` | Feedback files and the amend's feedback maps. A map is named after its feedback file with `.map.md`. |
| `tasks.idPattern` | `^A-\d{3}$` | A regular expression for ad hoc task ids, kept apart from the planner's `T-` ids by default, since the planner numbers new tasks on from the highest id in the list. `flows deliver --describe` or `--issue` without `--id` generates a random id that matches it and that no task or run already has. It understands literals, `\d`, `\w`, character classes, groups with `\|` and the quantifiers `{n}`, `{n,m}`, `?`, `+` and `*`. |
| `tasks.store` | `file` | Where tasks live. `file` is the task list in the repo. `github` makes each task one issue in the repo's GitHub remote, labelled `flows:task`, so no task list sits in the repo; see [Tasks as GitHub issues](#tasks-as-github-issues). |

### Models

A model ID picks its backend:

- An OpenRouter slug, such as `openai/gpt-5.5`, goes through OpenRouter. Check the list at [openrouter.ai/models](https://openrouter.ai/models).
- `claude-code/<model>` runs the local `claude` CLI with its own sign-in. The part after the slash goes to `claude --model`: an alias such as `sonnet`, `opus` or `haiku`, or a full model name. `claude-code/default` lets Claude Code pick. A level after `@`, as in `claude-code/opus@low`, goes to `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. Any other level fails the call.

Each role can use either backend, and one run can mix them. `modelFor` in `config.ts` picks a role's model, and falls back as the Default column shows.

| Key | Default | Used by |
|---|---|---|
| `models.default` | `anthropic/claude-sonnet-5.5` | Any role you don't set. |
| `models.planner` | `models.default` | Delivery's plan and walkthrough, every planning node except `compareOptions`, and every amend node. |
| `models.implementer` | `models.default` | The Claude Code agent, when `delivery.agent` is `claude-code`. A `claude-code/<model>` ID sets its `--model`. With an OpenRouter slug, the agent uses `claudeCode.model`. The agent ignores an `@` level. |
| `models.reviewer` | `openai/gpt-5.5` | The review specialists and planning's `compareOptions`. Keep it on a different vendor from the implementer, so the checker isn't grading its own work. |
| `models.reviewers` | none | A model for one review specialist, by id, in place of `models.reviewer`. For example, `architecture: claude-code/opus@low` runs a specialist that rarely finds anything at lower effort. Without an `@` level, Claude Code uses the model's own default, which is `medium` for Opus 5.5. The flows start `claude` without your settings files, so your own `effortLevel` doesn't apply. An entry for a specialist that `review.reviewers` leaves out does nothing. |
| `models.judge` | `openai/gpt-5.4-mini` | The LLM judge. A run calls it only when Jev isn't the judge. |
| `models.verifier` | `models.judge`, then `models.default` | Checks each review finding before the agent sees it. It reads the whole cited file, every ADR and standard, the writing rules and earlier rounds' findings, then calls each finding valid, invalid, a conflict or unseen. An unseen finding rests on code the verifier wasn't shown, and goes on unchecked. In delivery, the verifier can also read and search the task's whole worktree; see [Read tools](../packages/core/README.md#read-tools). A run always calls this model, even when Jev is the judge. |
| `models.verifierMinor` | `models.verifier` | Checks the findings a reviewer rated minor or nit, which never block a merge. A cheaper model fits here, such as `claude-code/sonnet`. Each finding's verdict records the model and tier that gave it, in the run's `verify.jsonl`. |

`createDeps` in `packages/core/src/deps.ts` lists the roles a run will call before it starts: `planner`, `reviewer`, `verifier`, `verifierMinor` when you set it, `judge` when the LLM judge answers, and each specialist in `models.reviewers` that `review.reviewers` runs. `implementer` isn't on that list, because the agent starts `claude` itself. When `OPENROUTER_API_KEY` is missing, the run fails and names the roles that need it.

With `--claude-code`, or `FLOWS_CLAUDE_CODE=1`, `withClaudeCodeModels` moves every role that isn't already on `claude-code/` to `claude-code/<claudeCode.model>`, which is `claude-code/opus` unless you set `claudeCode.model`. That includes the judge and the verifier. `models.verifierMinor` and each entry in `models.reviewers` stay only when they already name a `claude-code/` model. Otherwise minor findings go to the verifier and the specialist runs on `models.reviewer`.

Each Claude Code call runs `claude -p` from the system temp folder with no settings files, no MCP servers and no saved session. Every tool is off, except Read, Grep and Glob on the worktree for a verifier call in delivery. The model sees the node's system prompt and message and nothing else, so a project's `CLAUDE.md` never leaks in. Claude Code has no temperature setting, so the flows can't lower it for judges. The cost the report shows is Claude Code's list-price figure. On a Claude plan, that isn't what you pay.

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
| `review.reviewers` | `[spec, correctness, security, tests, architecture, docs]` | Which specialists run. `spec` only runs with a task that has acceptance criteria. `architecture` only runs when there are ADRs, conventions or a standard listed for it. `docs` only runs when the diff changes docs or adds comments. |
| `review.minConfidence` | `0.6` | Applies only to findings the verifier couldn't check: the judge drops those it is less sure of than this. The verifier decides the rest, dropping invalid findings and sending conflicts to you. |
| `review.escalateAtSeverity` | `blocker` | A finding this severe that the judge is unsure of goes to you instead of being dropped, and so does a conflict with a rule this severe. `major` makes the flow ask you more often. Findings the verifier ruled out never count as unsure. |
| `review.dropSeverities` | `[nit]` | Severities that never reach you. Add `minor` to see only blocking issues. |
| `review.ignore` | `[]` | File patterns that review and walkthroughs skip, added to `DEFAULT_REVIEW_IGNORE`. A pattern without a slash matches the file name in any folder, such as `*.generated.ts`. `**` matches any number of folders. |
| `review.categories` | The built-in table | Changes to the triage table, the kinds of problem the judge picks from and the severity each sets. A severity alone, such as `missingTests: minor`, changes a built-in kind. `{ description, severity }` adds a kind, or replaces a built-in one; the judge reads the description. `other` is reserved. Loading the config fails on a bad entry and names it, and every run prints a warning when the table has more than 15 kinds. See [Severity](../packages/review/README.md#severity). |
| `review.laterRounds` | `changed` | Which reviewers run after a task's first review round. `changed` runs `spec`, the reviewers whose area the round's changes touch, and each reviewer with a finding from the last round. A change to code gets `correctness`, `security` and `tests`, plus `architecture` for a new file or a changed import and `docs` for a new comment. A change to tests only gets `tests`, and a change to docs or comments only gets `docs`. A new or edited ADR gets `architecture` and `docs`. `changed` also shows those reviewers only the files the round changed; the verifier still reads the whole diff. `all` runs every reviewer on the whole diff every round. |
| `review.verifierShadowRate` | `0` | With `models.verifierMinor` set to a different model from `models.verifier`, the share of minor findings that `models.verifier` also checks, from 0 to 1, so you can compare the two models. The minor model's verdict still decides; the other goes beside it in `verify.jsonl`, and `flows report` shows how often they agree. A finding is picked by a hash of its title and file, so a rerun picks the same ones. |

`DEFAULT_REVIEW_IGNORE` in `config.ts` holds the generated files no reviewer can judge:

- Lock files: `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock` and `go.sum`.
- Minified files: `*.min.js` and `*.min.css`.
- Source maps and snapshots: `*.map` and `*.snap`.
- Build output: `**/dist/**`, `**/build/**`, `**/.next/**` and `**/coverage/**`.

The review report names the files it skipped.

### Delivery

| Key | Default | Meaning |
|---|---|---|
| `delivery.agent` | `diff-file` | Who writes the code. `diff-file` replays the diff from `--diff-file`, or `--base...--head`, in a git worktree per task on every attempt, for demos, tests and running a ready-made patch through checks and review. `claude-code` runs Claude Code in a git worktree per task. `--offline` always uses `diff-file`. |
| `delivery.base` | `main` | The branch delivery starts from and merges into when `--base` doesn't name one. `flows doctor --fix config` sets it when the repo has no `main`. |
| `delivery.checksLock` | on | With `false`, runs of the same project may run their checks at the same time. Otherwise they take turns, through a lock file in `runs/<project>/checks.lock`, so one suite's load can't fail another's timing test. The merge gate's checks on a merged result, after a newer base was merged in, take the same lock. A run waiting for the lock says whose checks it waits for. Planning and the agent's work still run side by side. |
| `delivery.rerunChecks` | on | With `false`, a failing check counts at once. Otherwise it runs once more, and a pass on the rerun goes on and is listed as a flaky check in the journal. The merge gate's checks on a merged result also run a failure once more. |
| `delivery.finish` | `merge` | How the merge gate ends a task. `merge` fast-forwards the base to the task's branch. `pr` pushes `flows/<task>` to `origin` and opens a pull request with the walkthrough as its body; the task is done once the pull request merges and `flows tasks --sync` sees it. `flows deliver --finish merge\|pr` and `flows resume <run> --finish` override it for one run. |
| `delivery.issueComments` | on | With `false`, delivery doesn't comment on a task's GitHub issue. Otherwise it comments when work starts, with the task as it will be built, and when the work merges, naming the pull request when one exists for the task's branch. It uses your own `gh` login, and a failed comment never stops a run. |
| `delivery.checks` | `[]` | Shell commands run after each attempt, in the agent's worktree when there is one and in the repo when there isn't. Each has ten minutes. With none, checks count as passed. |
| `delivery.agentTools` | `[Read, Edit, Write, Glob, Grep]` plus one `Bash(<check>:*)` prefix rule per check, so the agent can add arguments such as one test file | The Claude Code tool allow-list, in Claude Code's `--allowedTools` syntax. The agent and the planner both see it. A criterion that needs a command outside it opens the plan gate, and a round where the agent reports `Blocked:` sends a fix verdict to the escalate gate. Allow a script runner such as `Bash(pnpm exec:*)` to let the agent run scripts that use git or node. |
| `delivery.copyToWorktree` | `[]` | Files git doesn't track, such as `.env`, that the agent's worktree needs. Delivery copies each one from the repo into the worktree when the worktree doesn't have it yet, and keeps an existing copy, since the agent may have changed it. |
| `delivery.afterMerge` | `[]` | Shell commands delivery runs in the repo after a merge lands, such as `pnpm install`, so your own checkout matches the merged code. They run in order and stop at the first failure. A failure doesn't undo the merge: the merge note names the command for you to run again. Checks that should block a merge, such as a build, belong in `delivery.checks`. |
| `delivery.maxAttempts` | `3` | The stop rule. After this many failed attempts, the flow asks you. |
| `delivery.retryAttempts` | `1` | Extra attempts you get when you choose `retry` at the escalate gate or `fix` at the merge gate. It raises the attempt limit; the count keeps going. |
| `delivery.autoApproveRisk` | `low` | Plans at or below this risk skip the plan gate, unless a criterion needs a command the agent can't run or the task names a path that doesn't fit the repo. `none` shows you every plan. `medium` only stops for high-risk plans. |
| `delivery.maxCostUsd` | `{ low: 10, medium: 15, high: 25 }` | Model spend in US dollars after which a run stops at the escalate gate and asks you. Give one number for every run, or a limit for each plan risk; a risk you leave out keeps its default. `costLimit` in `config.ts` picks the limit. It counts every call at list price, the Claude Code agent's included, even when your Claude plan covers it. As a guide, in one project's runs a whole low-risk task cost $2 to $9, a medium-risk one $10 to $14 and a high-risk one about $20. A `retry` or `fix` starts the count again. `0` turns the limit off. |

### Claude Code

| Key | Default | Meaning |
|---|---|---|
| `claudeCode.model` | `opus` | The model for local Claude Code when a role doesn't name one: the coding agent, and every role under `--claude-code`. Use an alias such as `opus` or `sonnet`, or a full model name such as `claude-opus-5-5`. `default` lets Claude Code choose. |

### Conventions and standards

| Key | Default | Meaning |
|---|---|---|
| `conventions` | `[]` | Free-text team rules. The architecture reviewer and the verifier check against them, and the Claude Code agent gets them in its prompt. |
| `standards` | `[]` | Project rules files, relative to the artifacts folder. Each entry has a `path` and the `reviewers` that check against it. A plain path is shorthand for `reviewers: [architecture]`. The Claude Code agent reads every file before it starts, the verifier gets them all, and each reviewer gets the text of its own. Commit the files to the base branch, because the agent reads them in its worktree. A missing file prints a warning and is skipped. A `##` section with a `Status: Proposed` line, as `flows doctor --fix standards` writes each drafted convention, reaches no reviewer until you change it to Accepted. |

## Document layout

The engine keeps every document it writes under `docs/flow/`, so none litters the repo's root:

```text
docs/flow/
  prd.md
  adr/0001-*.md
  tasks.yaml          (with tasks.store: file)
  brief.md
  feedback/           feedback files, and each amend's <name>.map.md
  standards/          standards flows doctor --fix standards drafts
```

A repo planned before `docs/flow/` keeps working from its old paths. `flows doctor` lists them, and `flows doctor --fix layout` moves them: it runs `git mv` on each, rewrites every reference to a moved path in the repo's tracked text files, including relative Markdown links, and drops the `paths` keys `.flows.yaml` no longer needs. Add `--dry-run` to see the moves first. It commits nothing.

## ADR disclosure

A step gets in full only the ADRs it needs, and the rest by title, with each one's path:

- **The coding agent and the planner:** the ADRs the task cites or its text names, and the ones whose `applies-to` globs match a path the task names.
- **Reviewers and the verifier:** the same, matched against the files the change touches, plus any ADR a finding cites.
- **Planning and the amend:** every ADR in force, since they check new work against all of them.

An ADR without `applies-to` reaches a review only when the task cites it or its criteria or a finding name it. `flows doctor` counts those ADRs. Planning drafts the key for new ADRs.

## Tasks as GitHub issues

With `tasks.store: github`, each task is an issue in the repo's GitHub remote, through `gh` and your own login:

- **Title:** `<id>: <title>`.
- **Body:** the description, criteria and scope for people to read, then the whole task in a fenced `flows-task` YAML block. The engine reads only that block, so edit it to change a task.
- **Status:** an open issue is todo and a closed one done; `flows:dropped` on a closed issue means dropped, and `flows:in-review` marks a task whose pull request is open.
- **Reading:** each `deliver`, `tasks`, `plan`, `review`, `explain` and `experiment` command first rewrites a cache in `runs/<project>/issue-tasks.yaml` from the issues.
- **Writing:** `flows plan --write` and `flows plan --amend … --write` create and edit the issues and leave no task list in the repo. Without `--write`, `flows tasks --publish <proposed tasks.yaml>` does the same. A merge closes the task's issue, creating it first for an ad hoc task; a pull request closes it when it merges.

`flows doctor` blocks when the repo has no `origin` remote.

## Style experiments

Style experiments find out which way of writing a task gets the best delivery. They are off by default, and while they are off nothing in a live delivery changes. Live tasks are already written in ASD-STE100 with EARS criteria (`prompts/_task-style.md`), so `current` is that style. To turn them on:

```yaml
experiments:
  enabled: true
  styles: [current, ste, ears, gwt]   # current is the task as written
  auto: false        # true runs the shadow deliveries right after a live merge or pull request
  sample: 1          # the share of tasks auto runs them for, picked by task id
  minTasks: 30       # tasks finished in every style before the report names a leader
  judgeRuns: 2       # times the quality judge scores each final diff
```

The styles are `current`, the task as written; `ste`, ASD-STE100 Simplified Technical English; `ears`, criteria in the five EARS patterns; and `gwt`, criteria as Given/When/Then scenarios. Each style's rules live in `prompts/experiments/style-<style>.md`.

With experiments on, a live delivery records the commit its first attempt started from. `flows experiment --repo <dir> --task <id>` then delivers the same task once per style, from that commit, as shadow deliveries:

1. **Rewrite.** A model rewrites the task in the style. A program checks that every criterion, out-of-scope line, backticked term and id survived, and a second model compares the meaning line by line. A rewrite with any problem isn't run, and the report lists it.
2. **Deliver.** The shadow delivery runs the same plan, agent, checks and review loop as a live one, under its own id, such as `T-118--ste`, and its own worktree. It never shapes the task, so it delivers the style's text as written. Its gates answer themselves: it approves the plan and stops at the first escalation, which counts as its result. It never merges, opens a pull request, comments on an issue or writes a walkthrough.
3. **Judge.** A model scores the final diff against the task as written, blind to the style, `judgeRuns` times.

Each style's results go to `runs/<project>/experiments/<task>/<style>/`: the rewritten task, state, diff, review reports, usage log and `metrics.json`. The live delivery is measured too, under `live/`. Every model call in a shadow delivery carries `experiment` and `style` labels in `usage.jsonl`. `metrics.json` covers:

- **Loops:** rounds, fix rounds, escalations and findings that came back.
- **Cost:** the total, the cost after round 1 and the cost by stage. The rewrite and the judge are counted apart, as overhead.
- **Results:** whether the delivery reached the merge gate, whether the checks passed, and the criteria the judge found met.
- **Code quality:** the judge's scores for correctness, tests, simplicity, scope and conventions, out of 25 together, with the spread between its runs; the findings the review sent, by severity; the blocking findings of round 1; the minor findings left open; and the diff's size.
- **Time:** the shadow delivery's wall time, and the agent's, the model calls' and the checks' own time.

A delivery the usage limit stopped, one the agent crashed, or one whose task was reshaped counts as invalid and stays out of the comparison. `--styles ste,ears` runs only those styles. A style with metrics already is skipped unless you pass `--force`. `--base <commit>` names the start commit for a task delivered before experiments were on.

`flows report --repo <dir> --experiment` compares the styles over the tasks every style finished. For each style it shows the share that passed, rounds, cost, cost after round 1, median minutes, quality, criteria met, round 1 blocking findings and findings sent. It then compares each style with `current`, task by task, as better, same or worse on each measure. A quality gap within the judge's own spread counts as the same, as does a cost gap within $0.25 or a time gap within two minutes. It also shows run noise: how far the live delivery and its `current` shadow differ, which is what chance alone moves. It names a leader only once `minTasks` tasks are in. `--json` prints the same as one object.

**Warning:** each style is a full delivery, about what the live one cost. Four styles cost about four times a live delivery for each task. Use `sample` with `auto`, or run `flows experiment` on the tasks you pick.

To stop experimenting, set `enabled: false` or remove the `experiments:` block. The results stay in `runs/<project>/experiments/`, and `flows report --experiment` still reads them.

## Environment variables

The CLI reads `.env` in the engine root. `.env.example` lists the variables.

| Variable | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | Needed when at least one role in the run uses an OpenRouter slug. |
| `TYPESAFE_API_KEY` | Turns on Jev when `judge.engine` is `jev`, or `auto` with no `openrouter.provider.only`. |
| `FLOWS_OFFLINE` | `1` has the same effect as `--offline`. |
| `FLOWS_CLAUDE_CODE` | `1` has the same effect as `--claude-code`. |
| `FLOWS_RUNS_DIR` | Puts runs, worktrees, journals, the checks lock and dashboard job folders in this folder instead of the engine's `runs/`. `pnpm test` sets it to a temporary folder and removes that folder afterwards. |
