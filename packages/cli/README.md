# @flows/cli

The `flows` command. It loads `.env` from the engine root, builds the dependencies for a run, starts a flow and asks you at each gate. The first line of each run that calls models names the judge and the model backends, for example `judge llm · models claude-code`, or `OFFLINE (mocks)`. A warning follows it when the project's triage table has more than 15 kinds; see [Severity](../review/README.md#severity).

From the engine root, run it with `pnpm flows <command>`. To run it from any folder, add an alias to `bin/flows`, a small script that runs the CLI with the engine's `tsx`:

```bash
alias flows='/path/to/flow-engine/bin/flows'
```

Don't alias `pnpm --silent … flows`: with `--silent`, pnpm turns every failing exit code into 1, so `review` can't report 2.

The CLI resolves `--repo`, `--artifacts`, `--diff-file`, `--brief` and `--amend` against the folder you ran the command from. Under pnpm, that folder arrives as `INIT_CWD`; otherwise the CLI uses the current folder.

## Commands

| Command | Calls models | What it does |
|---|---|---|
| `review` | Yes | Reviews a diff and prints the report. With `--task`, the spec reviewer checks the diff against that task's acceptance criteria. |
| `deliver --task <id>` | Yes | Takes one task from plan to merge gate. `--finish merge\|pr` picks how the merge gate ends it for this run, over `delivery.finish`. `delivery.agent` in `.flows.yaml` picks who writes the code. It refuses a task that `docs/flow/tasks.yaml` marks `done` or `dropped`, and, on a live run, a task whose dependencies aren't in `--base` yet. `--run-id <id>` names a new run, for a front end that prints the id before the run starts, such as the repo dashboard's plugin. |
| `plan --brief <file>` | Yes | Turns a brief into a PRD, ADRs and tasks. |
| `plan --amend <file>` | Yes | Turns feedback on a delivered plan into new requirements, ADRs and tasks, written into the existing plan. `--include-follow-ups` adds the follow-ups the reviews left open, from the delivery journal, to the feedback. `plan` takes `--brief` or `--amend`, not both. |
| `tasks` | No | Prints the task list. `✔` marks a done task, `✗` a dropped one, `▶` one ready to start and `·` one still waiting on a dependency. `◐` marks a task whose pull request is open, with its link. `--json` prints the same as one object for the repo dashboard's plugin: `store`, each task's `state` (`done`, `dropped`, `in-review`, `running`, `ready` or `waiting`) with its issue and pull request, `counts` by state, `overlaps`, `pathGaps` and what `--sync` changed in `synced`. It exits 0 even with path gaps, which it reports as data. `--done T-001,T-002` counts those tasks as done for this listing only. `--sync` first marks done, in `docs/flow/tasks.yaml`, every task the delivery journal shows as merged. It then lists paths in open tasks that don't fit the repo, and exits 1 when there are any. It also marks done each task whose pull request merged, and says which closed without merging. |
| `tasks --publish <file>` | No | With `tasks.store: github`, makes the task issues match a task list, such as a plan's proposal: creates, edits, closes and reopens issues. |
| `adrs` | No | Lists the ADRs with their status, date, clause count and relations. Exits 1 if an ADR departs from the template or a link is broken. |
| `explain --task <id>` | Yes | Writes a plain-language walkthrough of a task's changes. It reads the diff from the task's worktree when there is one, and otherwise from `--diff-file` or `--base...--head`. It reuses the plan, review and checks from the task's latest delivery run that wasn't offline. |
| `report` | No | Shows how a project's delivery runs went. See [Reading `flows report`](#reading-flows-report). `--experiment` compares the writing styles of a style experiment instead. |
| `experiment --task <id>` | Yes | Delivers the task again in each writing style of `experiments.styles`, from the commit its live delivery started from, without merging, and measures each one. Needs `experiments.enabled`. `--styles` picks styles, `--base` names the start commit and `--force` runs a measured style again. See [Style experiments](../../docs/configuration.md#style-experiments). |
| `runs` | No | Lists runs that haven't finished: paused, or stopped between gates. Add `--repo <dir>` to list only that project's runs. `--json` prints each as an object for the repo dashboard's plugin: `runId`, `project`, `command`, `task`, `state` (`paused`, `running`, or `stopped` when it's marked running but its process is gone), `gate` (what the gate asks: `gate`, `title`, `summary`, `options` and `detailPath`), `spentUsd`, `updatedAt` and `events`, the path of its event log. |
| `resume <run id>` | Yes | Picks a run up where it stopped. `--finish merge\|pr` changes how its merge gate ends. It needs no other option: `run.json` holds the command, the options and the folder you ran it from. `--answer <choice> [--notes <text>]` answers the waiting gate without asking and pauses at the next one, for a front end. A choice the gate doesn't offer leaves the run waiting there and exits 1. A choice such as `reject` asks for no confirmation. |

`plan` writes its proposal under `proposed/` in the run folder unless you pass `--write`. With `tasks.store: github`, `--write` sends the tasks to the issues instead of the repo.

> **Warning:** `flows plan --write` writes `docs/flow/prd.md`, `docs/flow/adr/*.md` and `docs/flow/tasks.yaml` straight into the artifacts folder and replaces files with the same names. Run without `--write` first and read the proposal.

Every command except `runs` and `resume` needs `--repo <dir>`. These options apply wherever they make sense:

| Option | Default | Meaning |
|---|---|---|
| `--repo <dir>` | none | The code checkout. |
| `--artifacts <dir>` | `--repo` | Reads `.flows.yaml`, `docs/` and `plan/` from a separate workspace, for client repos that shouldn't carry your files. |
| `--base <ref>` | `main` | The base branch for `review`, `deliver` and `explain`. Delivery branches from it and merges into it. |
| `--head <ref>` | `HEAD` | With `--base`, the diff `review` and `explain` read: `git diff <base>...<head>`. |
| `--diff-file <file>` | none | Reads the diff from a file instead of git. The `diff-file` agent replays it on every attempt. |
| `--offline` | off | Swaps every model and judge for mocks. `FLOWS_OFFLINE=1` does the same. |
| `--claude-code` | off | Runs every model role on your local Claude Code, so the run needs no OpenRouter key. `FLOWS_CLAUDE_CODE=1` does the same. |
| `--yes` | off | Picks the first option at every gate. |

## Answering gates

At each gate, the CLI prints what the run has spent on model calls so far, a short summary and a numbered list of choices. Type a choice or its number. An empty line never counts as an answer, so a stray Enter does nothing.

- **`back`** reopens the previous gate. Everything after it runs again, so its model calls cost again. In delivery, the code the agent already wrote stays in the worktree.
- **`pause`** saves the run and exits. `flows resume <run id>` picks it up at the same gate, even after a restart.
- **`discard`, `reject` and `abort`** ask you to confirm with `y` or `yes`. Any other answer shows the choices again.
- **`revise` and `adjust`** need notes and ask until you give some.
- **Every other choice** asks for optional notes. That is how notes on `retry` or `fix` reach the agent.
- **`--yes`** picks the first option at every gate, without confirming. At the escalate gate that is `abort`, so an unattended `deliver --yes` that gets stuck ends the run.

### Piped answers

The CLI reads answers one line at a time from standard input and queues lines that arrive early, so you can pipe a whole run's answers in. Each gate reads, in order:

1. The choice, by name or number. Empty lines before it are skipped.
2. For `discard`, `reject` and `abort`, the confirmation.
3. Except for `back` and `pause`, the notes. An empty line means no notes.

For example, for a medium-risk task whose plan gate opens, this approves the plan and merges, both with no notes:

```bash
printf 'approve\n\nmerge\n\n' | flows deliver --repo . --task T-001
```

When input runs out before a gate's answer is whole, the run pauses at that gate, so `flows resume` can pick it up. Only optional notes may be left out: `printf 'approve\n'` approves with no notes.

### Pause and resume

`deliver` and `plan` save every step to `runs/checkpoints.db`, and keep `run.json` in the run folder with the command, its options, the folder you ran it from and the run's status: `running`, `paused` or `done`. A paused run also records its gate and the earlier gates `back` can reopen.

`flows resume <run id>` rebuilds the command from `run.json` and carries on. A paused run reopens its gate. A run that stopped between gates, for example after a crash, carries on from its last saved step. `flows runs` lists both kinds.

### Progress

While a flow runs, the CLI prints one line per finished step, with its time, cost and a short note. Some steps add up to ten detail lines below: each check's result, the notes an attempt is addressing, or the findings a review kept. Review steps that delivery runs print indented. While the coding agent works, the CLI prints one line per tool it uses. On a terminal, a counter shows how long the current step has been running. `flows review` prints the same progress lines.

## Run files

Each run writes to `runs/<project>/<run id>/` in the engine, where the run id is the start time and the flow, such as `2026-12-02T12-41-14-513Z-deliver-T-056`. `runs/` is git-ignored, and the flows never write run output into your project.

| File | Written by | What it holds |
|---|---|---|
| `run.json` | The CLI, for `deliver` and `plan` | What `resume` needs, and the run's status. |
| `state.json` | The CLI, when `deliver` or `plan` ends | The final state, including `log`, every node with its model, cost and note. Delivery's state also holds `ledger`, each blocking finding sent, declined or escalated, by round. An amend run leaves out the loaded plan. |
| `usage.jsonl` | `RecordingModelClient`, on live runs of every command that calls models | One line per model call: node, model, tokens, cost and time. See [Usage log](../core/README.md#usage-log). |
| `review.md` | The CLI | For `review`, the report. For `deliver`, the last round's report. |
| `review-<n>.md` | Delivery's `runReview` | Round `n`'s review report. |
| `verify.jsonl` | Delivery's `runReview` | One line per finding per round: `round`, `reviewer`, `title`, `file`, `severity`, `judgedSeverity`, `tier`, `model`, `verdict` (`valid`, `invalid`, `conflict`, `unchecked` or `none`), `anchor`, `maxSeverity`, `shadow` and `kept`. |
| `agent-<n>.json` | Delivery's `implement`, with the Claude Code agent | Attempt `n`'s final result, with its reply in `result` and its tokens in `usage`. |
| `agent-<n>.jsonl` | Delivery's `implement` | Every event the agent streamed in attempt `n`. |
| `agent-<n>.log` | Delivery's `implement` | The error, when the agent failed to run. |
| `walkthrough.md` | Delivery's `explainWork`, or `flows explain` | The plain-language account of the change. |
| `scope.md`, `architecture.md`, `plan.md` | Planning's gates | The full text each gate links to. |
| `amend-questions.md`, `changes.md` | The amend gates | The full text each gate links to. `emitAmend` writes `changes.md` again with the final changes. |
| `proposed/` | Planning's `emit` and `emitAmend`, without `--write` | The proposed `docs/` and `plan/` files. |

Other files sit beside the run folders:

| Path | Written by | What it holds |
|---|---|---|
| `runs/checkpoints.db` | The CLI | Every gated run's saved steps. |
| `runs/<project>/journal.md` | Delivery's `approveMerge` | One entry per merged task, with its walkthrough's summary and any follow-ups the review left open. Offline runs skip it. |
| `runs/<project>/triage-gaps.md` | Review's `triage` | Findings the triage table didn't fit. |
| `runs/<project>/worktrees/<task>/` | Delivery | The task's git worktree on branch `flows/<task>`, removed once its merge lands. |

## Reading `flows report`

`flows report` reads only the run folders, so it costs nothing and needs no keys:

```bash
flows report --repo /path/to/project --since 2026-12-02T12
```

| Option | Effect |
|---|---|
| none | The last 20 delivery runs. |
| `--since <date or run id>` | Every delivery run whose id sorts at or after the value, such as `2026-12-02`, `2026-12-02T12` or a whole run id. `--since 0` takes every run. |
| `--task <id>` | Every delivery run of one task, in detail. |
| `--json` | The same runs as JSON, for other tools. |

It reads these files in each delivery run folder: `state.json` for the log and the ledger, `agent-<n>.json` for the agent's tokens, `usage.jsonl` for every other call's tokens, `verify.jsonl` for each finding's verifier model and verdict, and `run.json` for a run without `state.json`. A paused run shows as `paused at <gate>`, and a run that stopped between gates as `running`. Neither has a cost yet.

This sample comes from five runs of one project:

```
task   outcome  rounds  cost    after round 1  tokens  repeated  unchecked  escalations
T-053  merged   2       $4.85   $2.08          2.5M*   0         0          0
T-054  merged   1       $2.96   $0.00          2.7M*   0         0          0
T-055  merged   1       $5.84   $0.00          6.1M*   0         0          0
T-056  merged   3       $12.08  $4.59          8.1M*   0         0          0
T-057  merged   1       $3.96   $0.00          2.7M*   0         0          0

5 run(s), $29.69 in all, $6.67 (22%) after round 1.
Where it went: plan $0.32 (1%), agent $13.95 (47%), reviewers $7.31 (25%), verifier $6.94 (23%), walkthrough $1.16 (4%).
Tokens: 22.1M (450 input, 189k output, 21.1M cache reads, 744k cache writes). * = the agent's tokens only: the run predates usage.jsonl.

Worth a look:
  T-056 (2026-12-02T12-41-14-513Z-deliver-T-056): 3 rounds
```

The table has one row per run, oldest first:

| Column | Meaning |
|---|---|
| `task` | The task id. |
| `outcome` | `merged`, `rejected` or `escalated` for a finished run; `paused at <gate>`, `running` or `no state` for one that isn't. |
| `rounds` | How many times the agent ran. |
| `cost` | Every node's cost from the log, at list price. |
| `after round 1` | What the rounds after the first cost: the price of the loops. |
| `tokens` | All tokens. A `*` means the run has the agent's tokens only, because it has no `usage.jsonl`. `-` means none are known. |
| `repeated` | Blocking findings, major or blocker, sent to the agent in more than one round, matched on their title. |
| `unchecked` | Findings the verifier couldn't check, over all rounds. |
| `escalations` | How many times the escalate gate opened. |

Below the table come these lines:

- **Totals:** the number of runs, their cost and the share spent after round 1.
- **Where it went:** cost by stage. `shape` is shaping a task that lacked context: the context check and the research. `plan` is delivery's plan and risk steps, `agent` the coding agent, `reviewers` the review specialists, `verifier` the verifier, `walkthrough` the walkthrough and `other` everything else, such as an LLM judge. Stages that cost nothing are left out.
- **Tokens:** the total, then input, output, cache reads and cache writes. It appears only when some run has tokens.
- **Verifier models:** one line per model and tier, from `verify.jsonl`: findings checked, how many were valid, invalid, a conflict or unchecked, and, for sampled minor findings, how often the main verifier agreed. It appears only when some run has `verify.jsonl`. An offline run prints lines like these:

  ```
  Verifier models:
    mock:openai/gpt-5.4-mini (minor): 8 finding(s), 8 valid, 0 invalid, 0 conflict, 0 unchecked
    mock:openai/gpt-5.4-mini (major): 12 finding(s), 12 valid, 0 invalid, 0 conflict, 0 unchecked
  ```

- **Worth a look:** each run with three rounds or more, a repeated finding, an unchecked finding or an escalation, and which of those it had.

`--task` prints each run of that task: its outcome, rounds, cost, cost after round 1 and tokens, then cost by stage, then each round's blocking findings with the file they cite and the verifier's verdicts, then the findings sent more than once:

```
T-056 (2026-12-02T12-41-14-513Z-deliver-T-056): merged, 3 round(s), $12.08, $4.59 after round 1, 8.1M tokens (agent only).
Where it went: plan $0.10, agent $5.29, reviewers $3.77, verifier $2.56, walkthrough $0.36.
Round 1: 1 blocking finding(s) sent back
  [blocker] Match site-scoped helpers with git's own URL rules (src/git/remoteUrl.ts)
Round 2: 2 blocking finding(s) sent back
  [major] Run the credential lookup for ordinary https:// URLs (src/git/remoteUrl.ts)
  [major] Don't drop the lookup for every URL with a percent-escape (src/git/remoteUrl.ts)
Round 3: nothing blocking
```

`--json` prints `{ "deliveries": [...], "planning": [...] }`. Each entry in `deliveries` has `runId`, `task`, `outcome`, `rounds`, `costUsd`, `extraUsd` (the cost after round 1), `stages` (cost by stage), `tokens` (when known), `tokensComplete` (false when only the agent's tokens are known), `repeated`, `blockingPerRound` (the blocking findings sent, one list per round), `unchecked`, `escalations` and `verify` (the run's `verify.jsonl` lines). Each entry in `planning` is a `plan` or `amend` run, filtered by `--since` alone: `runId`, `kind`, `outcome`, `costUsd`, `byNode` (cost per node) and `tokens` when the run has a usage log. With `--task`, `planning` is empty. The [flow-report skill](../../docs/skills.md#flow-report) reads this output.

## Files

| File | What it does |
|---|---|
| `src/index.ts` | Parses arguments, loads the config, picks the flow and writes run output. |
| `src/drive.ts` | Runs a checkpointed graph to the end and prints progress. At each `interrupt()`, it shows the `GateRequest`, reads your decision and resumes the graph with `Command({ resume })`. It handles `back` by forking the run from the previous gate's checkpoint. With `--yes`, it picks the first option. An `answer` function answers every gate instead, as shadow deliveries do. |
| `src/runs.ts` | Reads and writes `run.json`, lists unfinished runs, builds `flows runs --json` and opens the checkpoint database. |
| `src/events.ts` | Writes and reads each gated run's `events.jsonl`: one numbered event per line, `log` for each progress line, `decision` when the run waits at a gate, `done` with its outcome and `failed` on an error. The numbers go on across resumes, so a reader asks for the events after the last one it saw. |
| `src/report.ts` | Builds `flows report` from the run folders. |
| `src/experiment.ts` | Runs style experiments: rewrites a task in each style, checks the rewrite, runs the shadow deliveries, judges each final diff and builds `flows report --experiment`. |

`drive` is the only part that knows about the terminal. To answer gates from Slack or a phone instead, replace `drive` and leave the graphs alone. [docs/wiring.md](../../docs/wiring.md#4-persistent-runs-and-gates-away-from-the-terminal) sketches how.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The command finished. For `review`, the verdict was `pass`. `deliver` and `plan` exit 0 whatever you chose at the gates, including `reject`, `abort` and `discard`: the outcome is in the last line and in `state.json`. |
| 1 | Bad arguments, a missing task, an error, an ADR that departs from the template or a broken link for `adrs`, or a path that doesn't fit the repo for `tasks`. |
| 2 | `review` only: the verdict was `fix` or `escalate`. |

## Tests

`test/drive.test.ts` covers how the CLI reads gate answers: an empty line, choosing by number, confirmation and required notes. `test/report.test.ts` covers a report row's rounds, cost after round 1, repeated and unchecked findings and escalations, and how tokens add up and verifier models compare. Run them with `pnpm test` from the engine root.
