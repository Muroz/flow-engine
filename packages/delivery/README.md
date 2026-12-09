# @flows/delivery

The delivery flow takes one planned task from plan to merge. It writes a plan, decides whether you need to see it, has an agent write the code in its own git worktree, runs your checks and runs the review flow. It loops until the work passes or a stop rule hands it to you, then writes a walkthrough and asks you to merge.

You start it with `flows deliver`:

```bash
pnpm flows deliver --repo /path/to/repo --task T-003 [--base main] [--diff-file change.diff]
```

`pnpm deliver:sample --yes` runs the whole flow offline against the sample project, with mock models.

## How a task moves through it

1. **Shape, when the task lacks context.** A judge asks whether the task says what to change, where, and how to tell it's done. A task that doesn't, an ad hoc request from `--describe` or `--issue`, or any task with `--shape`, goes through `shapeTask`: a model reads the code, judges feasibility, asks you what the code can't answer and drafts the task. See [Shaping a task](#shaping-a-task).
2. **Plan.** A model reads the task from the task list, its acceptance criteria and the ADRs it links to, and writes a short numbered plan.
3. **Risk.** A judge rates how risky the plan is to carry out without a person reading it first. It never rates lower than the risk the planning flow gave the task. A plan above `delivery.autoApproveRisk` waits for you to approve it.
4. **Implement.** A coding agent writes the code in a git worktree on branch `flows/<task>`, so your checkout never changes.
5. **Checks.** Your own commands, such as tests, lint and a build, run in the worktree. A failure goes back to the agent as a note, and the flow returns to step 4.
6. **Review.** Once the checks pass, the [review flow](../review/README.md) reads the change. If it asks for fixes, they go back to the agent as notes, and the flow returns to step 4.
7. **Stop rule.** The flow stops and asks you when it runs out of attempts or budget, when the review wants a person or when another round can't change the answer.
8. **Walkthrough.** A model writes a plain-language account of the work.
9. **Merge gate.** You read the walkthrough, the checks and the review, then choose `merge`, `fix` or `reject`.

## flows doctor

`flows doctor` in `src/doctor.ts` reads a repo and its config and changes nothing. `diagnose` returns findings, each with a stable id, a cost (`blocks` delivery, `weakens` review, or `info`) and the fix when there is one. Nothing runs but git and `which`; the checks themselves never run.

| Finding | Cost |
|---|---|
| Not a git repo, or no base branch | blocks |
| No `.flows.yaml`, or no `delivery.checks` | blocks |
| A check, or the test script, that starts a watcher, such as `vitest` without `run` | blocks |
| `delivery.agent` isn't `claude-code`, or `claude` isn't on PATH | blocks |
| `delivery.agentTools` doesn't allow a check | blocks |
| ADRs outside the engine's template | weakens |
| No standards, or a listed one missing | weakens |
| No ADRs, PRD or task list | info |

`--run-checks` also runs `delivery.checks` once on the base, in a scratch worktree that `runBaseChecks` removes afterwards, with the files `delivery.copyToWorktree` names. It stops at the first check that fails, and reports it as blocking with its last lines of output. A check that fails before any change fails every attempt. It runs the repo's own code, so it is never on by default.

`detectChecks` drafts checks from the repo's manifests: `package.json` scripts with the package manager its lockfile names, `Cargo.toml`, `go.mod`, `pyproject.toml` with uv or poetry, and a `Makefile` when nothing else is found. A test script in watch mode runs once instead. `--fix config` writes them, the agent and a `delivery.base` when the repo has no `main` into `.flows.yaml` with `draftConfig`, which keeps every key and comment the file already has.

The two fixes in `src/doctor-fixes.ts` call a model and only propose. `--fix standards` reads the repo, with tools, for conventions it keeps in at least two places, citing docs that already state them, such as `docs/code-style.md`, and writes each to `.flows/standards/conventions.md` with `Status: Proposed`. Reviewers see only the sections you change to Accepted. `--fix adrs` rewrites each ADR outside the template, keeping its number and decision, into a proposal folder under `runs/`, or in place with `--write`.

## Before a run

The CLI in `packages/cli/src/index.ts` checks three things before it starts a delivery run:

1. The task named by `--task` exists in the task list, `paths.tasks`. An ad hoc task from `--describe` or `--issue` skips this and the next check.
2. The task's `status` is `todo`. A task with no `status` counts as `todo`. The CLI refuses a task that is `done` or `dropped`, since there is nothing to deliver.
3. Every task in its `dependsOn` is already in the base branch, `--base`, which defaults to `main`. `unmetDependencies` in `src/agents/claude-code.ts` decides this for each dependency, in this order:
   - Its worktree exists and holds uncommitted work: it blocks.
   - Its `flows/<task>` branch exists: it counts as in the base when the branch is merged into the base, that is, the branch is an ancestor of the base.
   - It has no branch: it counts as in the base when `tasks.yaml` marks it `done` or the journal records its merge. A dependency that was never started has none of these, so it blocks.

The CLI stops with one line per blocking dependency. `flows resume` and `--offline` runs skip the status and dependency checks.

It also warns, without stopping, when the task shares a file with a task in flight, that is, a task still `todo` whose worktree exists. `src/overlap.ts` takes a task's files from the paths its description and acceptance criteria name, and for a task in flight adds every file its worktree changed against the base. Two tasks that share a file conflict at the second merge, and each conflict costs a fix round and a stop at the merge gate. `flows tasks` lists the same overlaps among the tasks in flight and the ready ones, so you can deliver each pair one after the other.

## Graph

```
START ─► assessContext ─┬─ has context ──────────────────────────────────► makePlan
                        └─ lacks context, or --shape ─► researchTask

researchTask ─┬─ questions or a conflict, within two question rounds ─► clarifyTask
              └─ otherwise ───────────────────────────────────────────► applyShape ─► makePlan

clarifyTask (gate) ─┬─ answered ───────► researchTask
                    ├─ proceed anyway ─► applyShape
                    └─ reject ─────────► END

makePlan ─► assessRisk ─┬─ at or below autoApproveRisk, no gaps ─► implement
                                 └─ otherwise ───────────────────────────► approvePlan

approvePlan (gate) ─┬─ approve ─► implement
                    ├─ revise ──► makePlan
                    └─ reject ──► END

implement ─┬─ empty diff, online run ─► escalate
           └─ otherwise ──────────────► runChecks

runChecks ─┬─ every check passed ───────────────► runReview
           ├─ a check failed, attempts and budget left ─► implement
           └─ a check failed, otherwise ────────► escalate

runReview ─┬─ pass ─────────────────────────────────────────────► explainWork
           ├─ fix, attempts and budget left, no early escalation ─► implement
           └─ otherwise ────────────────────────────────────────► escalate

escalate (gate) ─┬─ retry ──► implement
                 ├─ accept ─► explainWork
                 └─ abort ──► END

explainWork ─► approveMerge (gate) ─┬─ fix ───────────────────────► implement
                                    ├─ merge that didn't land ────► approveMerge (gate)
                                    └─ merge that landed, reject ─► END
```

`buildDeliveryGraph` in `src/graph.ts` builds it. The flow has four gates, that is, points where the run pauses for you: questions about a task being shaped, only when the research left some; the plan, only when it is risky or has gaps; an escalation, only when the flow is stuck; and the merge. `revise`, `retry` and `fix` can bring you back to a gate.

The CLI's driver, `packages/cli/src/drive.ts`, adds two options to every gate: `back` reopens the previous gate and runs everything after it again, and `pause` saves the run for `flows resume`. `reject` and `abort` ask you to confirm. `revise` needs notes; the other options take optional notes. With `--yes`, the driver picks each gate's first option without asking: `approve`, `abort` and `merge`.

> **Warning:** with `--yes`, a run that reaches the escalate gate aborts. Run without `--yes` when you want to retry or accept stuck work.

## Routing

Plain code in `src/nodes/routing.ts` picks every branch, and `test/routing.test.ts` tests it with hand-built states. In the table, "attempts left" means `attempts` is below the attempt limit: `delivery.maxAttempts`, raised by each `retry` or `fix`. "Budget left" means the model spend since the last `retry` or `fix` is below the cost limit for the plan's risk, or the limit is 0.

| After | Condition | Goes to | Function |
|---|---|---|---|
| `assessContext` | The task lacks context, or `--shape` | `researchTask` | `afterContext` |
| `assessContext` | Otherwise | `makePlan` | `afterContext` |
| `researchTask` | Questions, or a conflict with the code, and at most two question rounds so far | `clarifyTask` | `afterResearch` |
| `researchTask` | Otherwise | `applyShape` | `afterResearch` |
| `clarifyTask` | `reject` | END | `afterClarify` |
| `clarifyTask` | `proceed anyway`, or no notes | `applyShape` | `afterClarify` |
| `clarifyTask` | `answered` with notes | `researchTask` | `afterClarify` |
| `assessRisk` | The plan has a tool gap or a path gap | `approvePlan` | `afterRisk` |
| `assessRisk` | The plan's risk is above `delivery.autoApproveRisk` | `approvePlan` | `afterRisk` |
| `assessRisk` | Otherwise | `implement` | `afterRisk` |
| `approvePlan` | `reject` | END | `afterPlanGate` |
| `approvePlan` | `revise` | `makePlan` | `afterPlanGate` |
| `approvePlan` | `approve` | `implement` | `afterPlanGate` |
| `implement` | The agent hit its usage limit, or the diff is empty in an online run | `escalate` | `afterImplement` |
| `implement` | Otherwise | `runChecks` | `afterImplement` |
| `runChecks` | Every check passed, and the agent declined every blocking note the last review sent | `escalate` | `afterChecks` |
| `runChecks` | Every check passed, otherwise | `runReview` | `afterChecks` |
| `runChecks` | A check failed, and the agent reported a blocked note or declined the failure | `escalate` | `afterChecks` |
| `runChecks` | A check failed, with attempts and budget left | `implement` | `afterChecks` |
| `runChecks` | A check failed, otherwise | `escalate` | `afterChecks` |
| `runReview` | `pass` | `explainWork` | `afterReview` |
| `runReview` | Any [early-escalation reason](#early-escalation) holds | `escalate` | `afterReview` |
| `runReview` | `fix`, with attempts and budget left | `implement` | `afterReview` |
| `runReview` | Otherwise: `escalate`, or `fix` without attempts or budget | `escalate` | `afterReview` |
| `escalate` | `abort` | END | `afterEscalate` |
| `escalate` | `accept` | `explainWork` | `afterEscalate` |
| `escalate` | `retry` | `implement` | `afterEscalate` |
| `approveMerge` | A `merge` that landed, or `reject` | END | `afterMerge` |
| `approveMerge` | A `merge` that didn't land (`mergeProblem` set) | `approveMerge` | `afterMerge` |
| `approveMerge` | `fix` | `implement` | `afterMerge` |

Rows for the same node apply in order, so the first that holds wins. The risk scale runs `none`, `low`, `medium`, `high`, and the judge never rates `none`, so `autoApproveRisk: none` shows you every plan. Every edge the table leaves out is static: START to `makePlan`, `makePlan` to `assessRisk` and `explainWork` to `approveMerge`.

### Early escalation

`afterReview` sends a review that isn't `pass` to the escalate gate, even with attempts and budget left, when another round can't change the answer. `afterChecks` does the same for failing checks when the agent was blocked:

- **Blocked:** `blocked.items` is not empty. The agent reported work it couldn't do, because a command it needed was denied or because it needs a decision, or it declined to fix the failing check (`checkDeclines`). The next round would answer the same. In repo-dashboard, T-112 ran three more rounds after its agent wrote "Someone needs to decide which task owns that wiring".
- **Unchanged:** `review.unchanged` is set. The agent changed nothing since the last review.
- **Recurring:** `review.recurring` is not empty. `recurringFindings` in `src/nodes/shared.ts` lists each blocking finding, that is, one the judge rated `major` or `blocker`, that came back with nothing it rests on changed. A finding recurs when the review sent it last round and the files it cites, from last round's entry and this finding, are all absent from `touchedFiles` of the delta since the last review. It also recurs when the review sent it in each of the two rounds before, whatever changed. This test doesn't depend on what the agent wrote.
- **Stuck:** `stuckFindings` finds a blocking finding that matches one the agent declined in an earlier round. The agent gave its reason and the reviewer raised it again, so only you can settle it.
- **Declined:** the checks passed, but the agent declined every blocking note the last review sent (`declinedAllBlocking`), so another review would raise them again. The agent's prompt says that keeping its own approach is a decline, not a fix. In repo-dashboard, T-128's agent kept a copied schema against a valid major finding and called it fixed, and the next review, about $2, raised it again.

Findings match by title through `similarTitle`: the words the two titles share make up at least half of all the distinct words in both. Reviewers reword titles between rounds, so an exact match would miss them.

## Nodes

Each node lives in its own file under `src/nodes/`. Every node adds at least one entry to `log`, the run's provenance list, which the CLI prints as one line per step.

### Shaping a task

Four nodes in `src/nodes/shape-task.ts` turn a task that lacks context into one an agent can build and a reviewer can check. A planned task with clear criteria passes through `assessContext` and nothing else.

- **`assessContext` (judge):** a task with no acceptance criteria, as every `--describe` or `--issue` task starts, or a run with `--shape`, is shaped without asking. Otherwise the judge says how likely it is that the task names what to change, where, and how to tell it's done; below 0.6 it is shaped. Writes `shape.needed`.
- **`researchTask` (generative, with repo tools):** the model gets the repo map and Read, Grep and Glob on the repo, through `withRepoMap` in @flows/core. It also gets `delivery.checks` and the commands the agent may run, and a criterion that a command passes may name only one of those. A rule the repo has no runnable check for becomes a criterion about the change itself. Following `prompts/delivery/shape.md`, it finds the code involved, gives a feasibility verdict (`possible`, `prerequisite` or `conflict`), asks only what the code can't answer, each question with a recommended answer, and drafts the title, description, criteria, scope, risk and files, assuming its recommendations. Your answers from earlier rounds win over them.
- **`clarifyTask` (gate):** shows the verdict, what the research found, the questions and the draft. `answered` sends your notes to another research round; `proceed anyway` takes the draft; `reject` ends the run. Two question rounds at most: the research after your second answers drafts the task and asks nothing more.
- **`applyShape`:** the draft replaces the task's title, description, criteria, scope and risk. The id, dependencies, ADR links and issue stay, and the risk never drops below what the task came in with. The plan gate then says the task was shaped.

At the merge, `recordDone` writes a shaped or ad hoc task into the task list whole, creating the list when there is none, and marks it done.

### Ad hoc tasks and issues

`flows deliver --describe "<request>"` or `--issue <n>` makes a task no plan holds. `adHocTask` in `src/issues.ts` takes the request's first sentence, or the issue's title, as its title and the rest as its description; shaping writes the criteria. It starts at low risk, a placeholder that the drafted risk and the judge may raise, so a small ad hoc task can pass the plan gate. `--id` names it, after `taskIdProblem` checks it isn't taken and matches `tasks.idPattern`. Without `--id`, `generateTaskId` in @flows/core makes a random id that matches the pattern and no task or run uses. The id is saved with the run, so `flows resume` keeps it.

An issue is read with `gh issue view` in the repo, so it uses your own GitHub login. Unless `delivery.issueComments` is `false`, delivery comments on it twice: when the first attempt starts, with the task's criteria as it will build them, and when the merge lands, with the commit and any pull request `gh pr list` finds for `flows/<task>`. A comment that fails goes in the run's log and never stops the run.

### makePlan

Generative. `src/nodes/make-plan.ts`.

- **Reads:** `task` (title, description, acceptance criteria, out-of-scope list and ADR references), and on a revision `plan` and `planFeedback`. Config: `models.planner`, `delivery.agent`, `delivery.agentTools`, `delivery.checks`.
- **Writes:** `plan` with `summary`, `steps` and `risk`, which starts as the task's risk, plus `toolGaps` and `pathGaps` when there are any. It clears `planFeedback`. Log entry `delivery.plan` with the step count and the gaps.

It fills `prompts/delivery/plan.md` with the task, the criteria, the out-of-scope list, the ADRs by clause, your notes on the last plan and the commands the coding agent may run. The model answers in JSON.

A tool gap is an acceptance criterion the agent can't meet with its allowed commands, with the command it would need. The planner lists them only when `delivery.agent` is `claude-code` and the run is online, since only Claude Code runs commands. A path gap is a path the task's description or criteria name that doesn't fit the files on the base branch, from `pathGaps` in core. Online runs check paths; offline runs skip it. Either kind of gap opens the plan gate, since no round of coding can close it.

### assessRisk

Judge. `src/nodes/assess-risk.ts`.

- **Reads:** `task` and `plan`.
- **Writes:** `plan.risk`. Log entry `delivery.assessRisk` with the judge's name, its rating and the result, such as `llm: low → medium`.

The judge rates `low`, `medium` or `high`, weighing data migrations, auth, payments, public API changes and irreversible operations. The result is the higher of the judge's rating and the task's risk, so the judge can raise the risk but never lower it. The plan's risk then picks the cost limit.

### approvePlan

Gate. `src/nodes/approve-plan.ts`.

- **Reads:** `task` and `plan`.
- **Writes:** on `approve`, `planNotes` holding your notes, if any; on `revise`, `planFeedback`; on `reject`, `outcome: "rejected"`. Log entry `delivery.approvePlan` with your choice.

The gate opens when `afterRisk` sends the run here. It shows the tool gaps with a hint to add the command to `delivery.agentTools`, the path gaps with a hint to correct the task, the plan's summary and numbered steps and the acceptance criteria. Options: `approve`, `revise` and `reject`.

### implement

Agent. `src/nodes/implement.ts`.

- **Reads:** `task`, `plan`, `planNotes`, `fixNotes`, `ledger`, `base`, `attempts`, `attemptLimit`, `runId` and `diffSource`. Config: `delivery.agent`, `delivery.agentTools`, `delivery.checks`, `delivery.copyToWorktree`, `models.implementer`, `claudeCode.model`, `standards`, `conventions` and the journal.
- **Writes:** `attempts` (one more, unless the usage limit stopped the round), `workdir`, `diff`, `tree`, `agentNote`, `blocked` and `limited`, plus `ledger` entries for notes the agent declined, found already done or couldn't finish. Run files `agent-<n>.json` and `agent-<n>.jsonl`, or `agent-<n>.log` when the agent fails. Log entry `delivery.implement` with the round, the attempt, the agent's list price and the counts of declines, denied commands and blocked notes. Its details hold one line per note addressed and per decline.

`<n>` is the round: the count of `delivery.implement` log entries so far, which keeps growing across retries.

With `delivery.agent: claude-code`, the node makes or reuses the task's worktree (see [Worktrees](#worktrees)), builds the prompt with `agentPrompt` and runs Claude Code headless there. Each round adds to the worktree, so a later round fixes the code an earlier one left. When Claude Code fails, the node logs `agent failed` with the first line of the error, keeps the error as `agentNote` and carries on: checks and review decide what happens next.

After the agent finishes, `worktreeDiff` stages everything in the worktree except files the checks wrote and diffs it from `diffBase`: the commit the task's branch shares with the base, not the base as it is now. Measured from a base that moved on, other tasks merged since showed as deleted, and a README-only task drew a blocking finding for "removing" another task's guards. While the merge gate's fix is merging the base in, the base itself is the starting point. `snapshotTree` records the staged tree as `tree`, so later steps can tell what changed between rounds. An empty diff sends the run to the escalate gate.

When the agent's whole reply is a usage-limit message, such as "You've hit your 5-hour limit · resets 7pm", `usageLimit` reads it into `limited`. That round uses no attempt, and `afterImplement` sends it to the escalate gate, which shows the message: retry once the limit resets.

With `delivery.agent: diff-file`, or offline, the node replays a fixed diff instead. See [Agents](#agents).

#### The agent's prompt

`agentPrompt` builds one prompt per attempt, from these sections in order. Sections with nothing to say are left out.

1. **Task:** the id, title and description.
2. **Acceptance criteria.**
3. **Out of scope:** what not to build, even when a note asks for it; the agent declines that note instead.
4. **Plan:** the plan's steps.
5. **Standards:** the paths of the project's `standards` files, to read before it starts.
6. **ADRs:** each ADR the task cites or its text names, and each whose `applies-to` globs match a path the task names, by clause, from `taskAdrs`. The rest follow as an index of titles and paths, for the agent to read when its change touches one. The agent never edits an existing ADR's Context, Decision or Consequences. When the task can't be built within a clause, it writes a new ADR in the artifacts folder's `docs/flow/adr/` that amends the clause, from the template, adds the matching `amended-by` entry to the old ADR's `relations` and says so in its reply. You approve it at the merge gate.
7. **Conventions:** the project's `conventions`.
8. **Inherited follow-ups:** the follow-ups the journal lists for each task in `dependsOn`, each prefixed with that task's id. The agent fixes one when its change touches that code and the fix is small, and leaves the rest. See [The journal](#the-journal).
9. **Commands:** the tools and shell commands from `delivery.agentTools`, and the first allowed package runner that can run a script file, such as `pnpm exec`. Claude Code denies every other command, and nobody can approve one during a headless run. The agent runs one command per call, since the allow-list matches the start of the command line, and uses Read, Glob and Grep to look at files. It deletes any scratch file before it finishes. When no listed command can do what a note or criterion needs, it doesn't fake the result: it ends its reply with a line `Blocked: <note title or criterion> — <the command that was denied and what it was for>`.
10. **Your plan notes:** when you approved the plan with notes, they come here in every round, as instructions to follow.
11. **Follow-up round:** only when `fixNotes` holds notes. See [Follow-up rounds](#follow-up-rounds).
12. **Scope:** build only what the criteria, ADRs and standards ask for, add or update tests and don't commit. Files the checks write stay out of the change on their own, so the agent neither deletes nor commits them.
13. **No plan task ids:** no ids such as `T-012` in code, comments or test names, since readers of the code don't have the plan and the docs reviewer flags each one. The agent may cite an ADR.
14. **Check your own work:** name the test behind each acceptance criterion; make sure a test reaches each error path and branch it added; make sure some test fails when any one term of a compound condition is dropped; test the real wiring between parts, not a copy of it built in the test; and check each ADR clause against the code.
15. **Run the checks last:** run every check again after the last edit, including the type checker, and report only what that last run printed.
16. **Writing rules:** `prompts/_writing.md` for the developer audience, for any docs or comments it writes.

#### Follow-up rounds

When `fixNotes` holds notes from failed checks, a review, or your notes from the escalate or merge gate, the prompt says this is a follow-up round and lists the notes. It tells the agent to:

- **Fix the whole class:** when a note shows one input the code mishandles, find and handle the other inputs of the same kind, with one table-driven test for the class. Each fix comes with a test that fails without it.
- **Show ordinary input still works:** when a fix makes the code reject or treat differently more input than before, the same table shows that ordinary input still works. For example, a fix that tightens a URL check must not also refuse every plain `https://` URL.
- **Pick the smallest fix:** when a note offers more than one fix, choose the smallest that solves the problem, since the next review reads every added line.
- **Weigh "beyond the task" notes:** apply one only when the fix is small and local; otherwise decline it, and you decide.
- **Decline what contradicts a rule:** leave alone a note that contradicts an ADR, a project standard, an acceptance criterion or a change an earlier round asked for.
- **Leave met notes alone:** change nothing for a note the code already meets, and cite the file and line that shows it.
- **Change nothing else:** touch nothing the notes don't call for.

#### The answer block

A follow-up reply ends with a JSON code block that answers every note:

```json
{"notes": [{"title": "<the note's title>", "status": "fixed|declined|already-done|blocked", "evidence": "<file:line, or the reason>"}]}
```

`parseNoteAnswers` reads the last fenced block in the reply whose JSON holds a `notes` list. It drops answers with no title or an unknown status, and strips `*` and backticks from titles. Delivery reads decisions from this block, not from prose, so a reply that says "no change was needed" can't hide a decline. Then:

- **`fixed`:** delivery records nothing; the next review checks it.
- **`declined`:** `answeredDeclines` records a ledger entry with `status: "declined"` and the reason as its note.
- **`already-done`:** recorded the same way, as a decline whose note reads `already done: <evidence>`.
- **`blocked`:** joins `blocked.items`, and when it answers a note the review sent, the ledger records a decline whose note reads `blocked: <reason>`.

Delivery also still reads `Declined: <title> — <reason>` and `Blocked: <title> — <reason>` lines, with an em dash, en dash, `--` or `-` as the separator, through `parseDeclines` and `parseBlocked`. Where a JSON answer and a line answer the same note, the JSON answer wins. Each decline matches the latest `sent` ledger entry with the same title, ignoring case and punctuation, or one title starting with the other. Delivery records a decline that matches no entry with reviewer `unknown` and severity `minor`. The next review, the escalate gate and the merge gate all see the declines.

`blocked.denied` holds the commands Claude Code denied, from `permission_denials` in its result event.

### runChecks

Runs of the same project take turns running their checks: `withChecksLock` in `src/checks-lock.ts` holds `runs/<project>/checks.lock` for the length of the suite, and a run that finds it taken waits, saying whose checks it waits for. A lock whose process is gone, or that is older than an hour, is taken over. Four suites at once made repo-dashboard's 100-repo timing test miss by a few hundred milliseconds, and three tasks each spent two rounds on it. `delivery.checksLock: false` turns it off. `flows doctor --run-checks` takes the same lock.

Deterministic. `src/nodes/run-checks.ts`.

- **Reads:** `workdir`. Config: `delivery.checks`.
- **Writes:** `checks` with `passed`, `output` and one result per command, and on a failure `fixNotes` holding the failure. Log entry `delivery.checks` with one detail line per command, such as `✓ pnpm lint (4.1s)`, `✗ pnpm test (3.2s)` or `· pnpm build (not run)`. A last detail line names the files the checks wrote.

Checks are the commands that prove the code works before any model reviews it. The engine has none of its own: you list them under `delivery.checks` in `.flows.yaml`, as you would in CI.

```yaml
delivery:
  checks:
    - pnpm lint
    - pnpm test
    - pnpm build
```

- **Where:** each command runs through the shell in the worktree, or in the repo as it is when the run has no worktree.
- **Order:** the commands run in the order you list them, each with a ten-minute limit. Exit code 0 passes. The first failure stops the run, and the commands after it show as `not run`. Put the fastest checks first.
- **Rerun:** a command that fails runs once more before it counts. When the rerun passes, the run goes on, the log notes it and `flaky` keeps a line for it, which the merge adds to the journal's follow-ups as `[flaky check]`, so the flake is fixed once in the project. In repo-dashboard, T-102 and T-117 each spent a round raising the same integration test's timeout, then collided at merge. `delivery.rerunChecks: false` turns the rerun off.
- **On failure:** the note reads `<command> failed:` followed by the last 2,000 characters of its output. The round counts toward the attempt limit, and the review doesn't run.
- **Files the checks write:** before the checks, the node lists the worktree's untracked paths. After them, `recordGenerated` appends every new untracked path, such as `test-results/`, to `flows-generated` in the worktree's own git folder. The agent's files are already staged by then, so only the checks can have made these. `stageWork` resets every listed path out of the index, so the diff, the review and the merge commit leave them out.

With no checks listed, or offline, the step passes without running anything and logs `skipped`.

### runReview

Subgraph. `src/nodes/review.ts`. The graph names this node `runReview`, since `review` is also a state key.

- **Reads:** `diff`, `task`, `ledger`, `workdir`, `tree`, `reviewedTree`, `runId` and `log`.
- **Writes:** `review`, which holds the verdict, reason, kept findings, conflicts, report and report path, plus `unchanged` and `recurring` when they apply. `fixNotes` gets one note per kept finding, `reviewedTree` takes the value of `tree` and `ledger` gets the round's entries. Run files `review-<n>.md` and lines in `verify.jsonl`. The review flow's own log entries, then `delivery.review` with the verdict and one line per kept finding and conflict.

The node calls the [review flow](../review/README.md) with an explicit input: the diff, the task, a label such as `T-003 round 2`, the ledger as `prior`, the delta and the worktree for the verifier to read. The review never sees the plan or the checks' output. It maps back only the verdict, the findings and the report.

- **Delta:** from round 2 on, `treeDiff` diffs `reviewedTree` against the current tree. That is the tree the last review saw, or the tree right after a merge gate `fix` merged the base in, so a round that resolves a conflict is measured from the merge and not from what the base brought in. Later rounds review this part, and an empty delta marks the review `unchanged`.
- **Ledger:** a list, kept across rounds, of every finding sent to the agent, declined by it or left for you. Each kept finding goes in as `sent`. Each finding the review dropped as a conflict, because any fix would break a rule or undo an earlier request, goes in as `escalated` with a note naming what it conflicts with. `implement` adds `declined` entries.
- **Finding notes:** `findingNote` turns each kept finding into a note: a label, the title, the file and line, the first sentence of the reviewer's reason and the whole suggestion. When the verifier found that the reviewer's own fix would break a rule, the note carries the verifier's `Fix:` instead. The label names the reviewer and the judged severity, such as `[docs: minor]`, and adds `beyond the task` when the verifier tied the finding to nothing in the task's scope.
- **Recurring:** on a `fix` verdict, `recurringFindings` fills `review.recurring`. See [Early escalation](#early-escalation).
- **`verify.jsonl`:** one line per finding the review raised, kept or not, from `verifyLine`, with these fields: `round`, `reviewer`, `title`, `file`, `severity`, `judgedSeverity`, `tier`, `model`, `verdict`, `anchor`, `maxSeverity`, `shadow` and `kept`. `verdict` holds the verifier's verdict. It reads `unchecked` when the verifier gave no usable answer and `none` when it never ran.

### escalate

Gate. `src/nodes/escalate.ts`.

- **Reads:** `diff`, `agentNote`, `review`, `checks`, `blocked`, `ledger`, `fixNotes`, `attempts`, `attemptLimit`, `budgetFrom`, `plan` and `log`. Config: `delivery.retryAttempts`, `delivery.maxAttempts`, `delivery.maxCostUsd`.
- **Writes:** on `retry`, `escalation: "retry"`, a raised `attemptLimit`, `budgetFrom` set to the spend so far and `fixNotes` with your note added, plus `reviewedTree` and a merge note when the base moved on; on `accept`, `escalation: "accept"`; on `abort`, `outcome: "escalated"`. Log entry `delivery.escalate`.

The gate opens from `implement`, `runChecks` or `runReview`. Its first line says why, taking the first reason that holds:

1. The agent changed nothing, followed by up to 15 lines of its last message.
2. The cost limit: the spend, the limit and the risk that set it.
3. The agent was blocked, with each blocked item, up to six denied commands and a hint to add the command to `delivery.agentTools`.
4. Stuck findings, each as a note, with a hint to settle it yourself.
5. Recurring findings, one line each.
6. Unchanged since the last review.
7. Out of attempts.
8. The reviewer wants a person, with the review's reason.

Then it shows:

- one line per review round so far, such as `round 2: fix: 5 major/blocker finding(s)`
- the failed check and the last six lines of its output, when the last checks failed
- the count of blocking and minor findings still open, and up to eight of them as notes
- every declined or conflicting item from any round, latest per title, for you to decide
- the link to the last round's review report

Options:

- **`retry`** grants `delivery.retryAttempts` more attempts and starts the cost count again. When the base moved on since the task started, `retryUpdate` merges it in first, as a fix at the merge gate does, so a task stuck on work that has since merged gets it: the agent can't run git to take it in. The last notes go back to the agent, and so does your note. While items are open, `decisionNote` wraps your note with them and the reviewer's reason for each, so the agent knows what your note decides. After a stuck round, a retry without a note that settles the finding runs one round and comes back.
- **`accept`** takes the work as it is and moves on to the walkthrough and the merge gate. The gate leaves it out when the diff is empty.
- **`abort`** ends the run, after you confirm.

### explainWork

Generative. `src/nodes/explain-work.ts`, which calls `writeWalkthrough` in `src/walkthrough.ts`.

- **Reads:** `task`, `diff`, `plan`, `review`, `checks`, `walkthrough`, `workdir`, `tree` and `runId`. Config: `models.planner`, `review.ignore`.
- **Writes:** `walkthrough` with the file path, the "In short" section as `gist`, the "How it works" section as `howItWorks` and the tree it explains. Run file `walkthrough.md`. Log entry `delivery.walkthrough`.

The node fills `prompts/delivery/walkthrough.md` with the task, the criteria, the plan, the review verdict, the checks that ran, the changed files and the diff. It leaves out the files `review.ignore` and `DEFAULT_REVIEW_IGNORE` match, such as lockfiles, and cuts the diff at 60,000 characters. Each walkthrough has five sections:

1. **In short:** what you can do now that you couldn't before.
2. **How it works:** the steps in order, with every term explained. When parts talk to each other, it adds a [Mermaid](https://mermaid.js.org) diagram.
3. **What changed:** a table of files and their jobs.
4. **How to try it:** steps you can follow to see it working.
5. **Worth knowing:** shortcuts, limits, unfixed review findings and follow-up work.

`onlyCommentsSince` compares the current tree with the one the last walkthrough explained. When nothing but code comments changed, the node keeps that walkthrough and logs `kept the last walkthrough`, since comments don't change what the code does.

Walkthroughs help you follow the work. They are not project documentation, so they stay under `runs/` and never go into the project repo.

### approveMerge

Gate. `src/nodes/approve-merge.ts`.

- **Reads:** `walkthrough`, `review`, `checks`, `ledger`, `workdir`, `task`, `base`, `runId`, `mergeProblem` and `log`. Config: `delivery.checks`, `delivery.afterMerge`, `delivery.retryAttempts`.
- **Writes:** on a `merge` that lands, `outcome: "merged"`; on one that doesn't, `mergeProblem` and no outcome; on `reject`, `outcome: "rejected"`; on `fix`, a raised `attemptLimit`, `budgetFrom` and `fixNotes`, `mergeProblem` cleared and, when it merged the base in, `reviewedTree`. On a merge that lands, `tasks.yaml` and `runs/<project>/journal.md`. Log entry `delivery.approveMerge` with what happened.

The gate shows:

- the walkthrough's "In short" and "How it works" sections, with each diagram replaced by a pointer to `walkthrough.md`
- the task's title, the round count and the model spend
- each check's result
- the review's verdict and reason
- the branch and the worktree
- the open review comments, numbered
- every declined or conflicting item from any round
- why the last merge didn't land, when it didn't

Options: `merge`, `reject` and, when there are open comments or the last merge didn't land, `fix`.

#### Fix

`fix` sends comments back for `delivery.retryAttempts` more attempts and starts the cost count again. The work then goes through checks, review and the walkthrough before you see the merge gate again. `pickComments` reads your notes:

- No notes: every open comment, except after a merge that didn't land. Then `fixComments` sends only the merge, and comments go only when you pick them. T-101's merge fix took its five minor comments along.
- Numbers, such as `1,3`: those comments. Add text after a colon, such as `1,3: also rename the helper`, to send it too.
- Text alone: only your text.

`decisionNote` wraps your own text with the open items, as at the escalate gate. The picked comments go as they are.

After a merge that didn't land, or when the base has moved on since the task started, `fix` first calls `startBaseMerge` through `mergeBaseForFix`: it commits the worktree and merges the base into the branch without committing. Conflicted files keep git's markers. `mergeFixNote` tells the agent which files to resolve, to keep the changes the base brought in and not to run git; when the base merged in cleanly, it says to make the checks pass on the result. That note goes first, then any comments your notes pick. The next `merge` commits the result as the merge.

Merging a moved base before a comment fix means one round settles the comments and any conflict together, where it used to take a second round after the next merge failed. `fix` also sets `reviewedTree` to the worktree right after the merge, so the next review reads the agent's resolution and edits, not the base's changes.

#### Finish: merge or pull request

`delivery.finish` in `.flows.yaml`, or `--finish` for one run, decides what the gate's first choice does. With `merge`, the default, it is `merge`, as below. With `pr`, it is `pr`, and `openForReview` takes these steps:

1. When the artifacts folder is inside the repo, it marks the task done in the worktree's copy of the task list, so the status lands when the pull request merges.
2. `pushForReview` commits the worktree on `flows/<task>`. When the base moved on, it merges the base in and runs `delivery.checks` on the result, as a merge does. Then it pushes the branch to `origin`. The base doesn't move.
3. `openPullRequest` opens a pull request into the base, titled `<task>: <title>`, with the walkthrough and what the review left open as its body. A task from an issue gets `Closes #<n>`. When the branch already has an open pull request, it reuses that one.
4. It comments on the task's issue, labels it `flows:in-review` with `tasks.store: github`, adds the journal entry with the pull request's link and removes the worktree, keeping the branch.
5. The run ends with `outcome: pr-opened` and `pullRequest` set. `flows tasks` shows the task as `◐`, and `flows tasks --sync` marks it done once the pull request merged.

A push or pull request that fails opens the gate again with the reason, as a merge that doesn't land does.

#### Merge

Online, `merge` takes these steps. Offline runs set the outcome and skip them.

1. When the artifacts folder is inside the repo, it sets the task's `status` to `done` in the worktree's copy of the task list, so the merge commit carries it. A shaped or ad hoc task goes in whole, and the list is created when there is none.
2. `mergeWorktree` stages the worktree, leaving out what the checks wrote, and commits on `flows/<task>` with the message `<task>: <title>`.
3. When the base is checked out in your repo with uncommitted changes to tracked files, it stops.
4. When the base moved on during the run, it merges the base into the branch. On a conflict, it aborts that merge and stops, naming the files. Otherwise it runs `delivery.checks` on the merged worktree, and stops at the first failure.
5. It fast-forwards the base to the branch: `git merge --ff-only` when the base is checked out, otherwise `git fetch . flows/<task>:<base>`. The base only ever moves to code the checks passed.
6. `removeWorktree` removes the worktree and deletes the branch. See [Worktrees](#worktrees).
7. When the artifacts folder is outside the repo, it sets the task's `status` to `done` in that folder's task list, the same way. With `tasks.store: github`, `closeTaskIssue` closes the task's issue instead, creating it first for an ad hoc task.
8. `runAfterMerge` runs `delivery.afterMerge` in the repo, in order, such as `pnpm install`, so your checkout matches the merged code. It stops at the first failure and reports the command and its last output line. The merge stands.
9. It appends an entry to the journal.

When a step stops the merge, the commits stay on the branch and the worktree stays. The run has no outcome yet: it sets `mergeProblem` and the merge gate opens again with the reason. Fix it in the worktree and choose `merge` to try again, or choose `fix` to have the agent resolve it. The journal, the status in an outside artifacts folder and `delivery.afterMerge` wait for a merge that lands. Pushing stays with you.

`reject` ends the run and keeps the worktree and branch.

## Worktrees

Each task gets one git worktree, under the engine's git-ignored `runs/<project>/worktrees/<task>`, on branch `flows/<task>`. Your checkout never changes while the agent works. `ensureWorktree` in `src/agents/claude-code.ts` makes it:

- **Root only:** `--repo` must be the root of a git repository; a folder inside one fails, so the flow never branches the wrong repository.
- **Create or reuse:** when the folder doesn't exist, it runs `git worktree add -B flows/<task>` from the base. That resets an old branch with the same name to the base. When the folder exists, the run reuses it, with its work.
- **`delivery.copyToWorktree`:** files git doesn't track, such as `.env`, don't reach a new worktree. List them here, and the flow copies each from the repo when the worktree lacks it, so the checks can use them. It keeps an existing copy, since the agent may have changed it.
- **Generated files:** what the checks write stays out of the change. See [runChecks](#runchecks).
- **Removal:** after a merge, `removeWorktree` checks that the branch is in the base, removes the worktree and deletes the branch with `git branch -D`, so a later run starts fresh. It keeps both when the branch isn't in the base, or when the worktree holds modified or untracked work. When the only files left are ones the checks wrote, it removes the worktree with `--force`. Ignored files, such as `node_modules`, go with the worktree.

## Agents

`delivery.agent` in `.flows.yaml` picks who writes the code.

- **`diff-file`**, the default, replays the diff from `--diff-file`, or `git diff --base...--head`, on every attempt. `replayDiff` in `src/agents/diff-file.ts` resets the task's worktree to the branch's last commit and applies the diff with `git apply --index`, so checks and `merge` act on the change. A diff that doesn't apply sends the run to the escalate gate with git's reason. When no worktree is possible, for example because `--repo` isn't a git root, the checks run in the repo as it is, and the implement line says so. `--offline` always uses this agent, without a worktree.

  > **Warning:** each `diff-file` attempt runs `git reset --hard` and `git clean -fd` in the task's worktree, sparing only `delivery.copyToWorktree` files. Don't switch a task from `claude-code` to `diff-file` while the agent's work there is uncommitted.

- **`claude-code`** runs `claude -p` headless in the worktree with `--output-format stream-json`, `--permission-mode acceptEdits` and a 30-minute limit. [docs/wiring.md](../../docs/wiring.md#3-coding-agent) explains how to turn it on.
  - **Tools:** `--allowedTools` gets `delivery.agentTools`, or by default `Read`, `Edit`, `Write`, `Glob` and `Grep` plus one `Bash(<check>:*)` prefix rule per check, so the agent can narrow a check to one file. The planner sees the same list. `--disallowedTools` gets `DENIED_TOOLS`: git on its own and through every package runner, such as `pnpm exec git`. The flow stages, commits and merges, and one agent had fast-forwarded its own branch through `pnpm exec`.
  - **Model:** a `claude-code/<model>` value in `models.implementer` picks `--model`, without any `@effort` suffix. Otherwise it uses `claudeCode.model`, which defaults to `opus`. `default` leaves the choice to Claude Code.
  - **Progress:** the CLI prints one line per tool the agent uses, such as `Edit src/app/page.tsx` or `Bash pnpm test`, with paths relative to the worktree.

## Rounds and what you see

A round is one pass through `implement`, `runChecks` and `runReview`. While a round runs, the CLI prints each step as it finishes:

- **implement:** the round and attempt, such as `round 2, attempt 2/3`, then one line per note the agent is addressing and one line per tool it uses.
- **checks:** one line per command.
- **review:** each specialist's result and cost, then the findings it kept.

`delivery.maxAttempts`, 3 by default, limits the attempts before the flow asks you. A `retry` or `fix` sets the limit to the attempts used plus `delivery.retryAttempts`, 1 by default. The count keeps going, so after a `fix` at attempt 3 with `retryAttempts: 2`, the next line reads `attempt 4/5`. Before each gate, the CLI prints the spend so far.

## Cost

`delivery.maxCostUsd` sets the cost limit: one number, or one per plan risk. The default is $10 for low, $15 for medium and $25 for high risk; a risk the setting leaves out takes its default, and 0 turns the limit off. `costLimit` in `packages/core/src/config.ts` picks it from the plan's risk. The spend is the sum of `costUsd` over the log since `budgetFrom`, that is, since the start of the run or your last `retry` or `fix`.

The Claude Code agent's spend counts too. Its result event reports `total_cost_usd`, a list price, which the implement line shows and the log records. On a Claude plan, that isn't what you pay, but it counts toward the limit and the merge gate's total like any other call.

Each review round calls up to six specialists, so the review is most of a run's model cost. Three things keep it down:

- **Generated files stay out.** Review and walkthroughs skip lockfiles, build output, source maps and snapshots. `DEFAULT_REVIEW_IGNORE` in `packages/core/src/config.ts` lists them, and `review.ignore` adds your own patterns.
- **Later rounds review the delta.** See [runReview](#runreview).
- **The checks run first.** Code that fails its own checks never reaches a reviewer.

## The journal

On a merge that landed, `appendJournal` in `src/walkthrough.ts` adds an entry to `runs/<project>/journal.md` in the engine. Read that one file to follow the whole project, task by task. It starts with a header the first time; each entry looks like this:

```markdown
## T-003: Add order search (2026-12-02)

<the walkthrough's "In short" section>

Follow-ups the review left open:

- [docs: minor] Name the page size in the README (`src/routes/search.ts:12`)
- [declined: major] Move the client under src/lib (`src/db/client.ts`). Reason: ADR-0007 puts it in src/db

[Walkthrough](<run id>/walkthrough.md)
```

The follow-ups list holds what the merge leaves unfixed:

- the findings the last review kept, labelled as in finding notes
- `openDecisions`: every ledger entry the agent declined, labelled `[declined: <severity>]`, or the flow left for you, labelled `[left for you: <severity>]`, that no later ledger entry matches by title, with the reason

The entry leaves out the list when there are none.

When a later task lists this one in `dependsOn`, `loadJournal` in core reads the follow-ups back, and the agent's prompt shows them under [inherited follow-ups](#the-agents-prompt). `flows plan --amend --include-follow-ups` turns them into feedback items, and `flows tasks --sync` marks every journalled task `done`.

## Run files

Each run writes to `runs/<project>/<run id>/` in the engine, never into your project.

| File | Written by | What it holds |
|---|---|---|
| `run.json` | The CLI's `saveRun` | The command, its arguments and the status: `running` at the start, `paused` with the gate and gate stack, `done` at the end. `flows runs` and `flows resume` read it. |
| `state.json` | The CLI, at the end | The final state, including the log. A paused run has none yet. |
| `review-<n>.md` | `runReview` | Each round's review report. |
| `review.md` | The CLI, at the end | The last review report. |
| `verify.jsonl` | `runReview` | One line per finding per round, with its verification. |
| `agent-<n>.json` | `implement` | Claude Code's final result event for round `<n>`. |
| `agent-<n>.jsonl` | `implement` | Every event Claude Code streamed in round `<n>`. |
| `agent-<n>.log` | `implement` | The error, when the agent run failed. |
| `walkthrough.md` | `explainWork` | The plain-language walkthrough, rewritten each time the node writes one. |
| `usage.jsonl` | Core's `RecordingModelClient` | One line per model call: its node tag, the model asked for and the one that answered, tokens, cost and time. |

`usage.jsonl` records every call that goes through the model client, once the CLI names the run with `setUsageLog`. Offline runs, the Jev judge and the Claude Code agent don't go through it; the agent's tokens are in `agent-<n>.json`. [`flows report`](../../README.md#commands) reads these files to total cost and tokens across runs.

## Pausing and resuming

Gated runs save a checkpoint after every step in `runs/checkpoints.db`, a SQLite file, with the run id as the thread. Choose `pause` at any gate to stop; the CLI prints the command to resume.

```bash
pnpm flows runs --repo /path/to/repo
pnpm flows resume <run id>
```

`flows runs` lists the runs whose `run.json` status isn't `done`, newest first. `flows resume` reloads the arguments from `run.json` and reopens the gate where you paused. A run that stopped between gates, for example after a crash, carries on from its last checkpoint. [Persistent runs and gates away from the terminal](../../docs/wiring.md#4-persistent-runs-and-gates-away-from-the-terminal) covers other front ends.

## Settings

Every delivery setting lives under `delivery` in `.flows.yaml`. [docs/configuration.md](../../docs/configuration.md#delivery) has the full reference.

| Setting | Default | Used by |
|---|---|---|
| `delivery.agent` | `diff-file` | `implement`, `makePlan` |
| `delivery.autoApproveRisk` | `low` | `afterRisk` |
| `delivery.checks` | none | `runChecks`, the merge, the default `agentTools` |
| `delivery.agentTools` | Read and edit tools plus one `Bash` rule per check | `implement`, `makePlan` |
| `delivery.copyToWorktree` | none | `ensureWorktree`, `replayDiff` |
| `delivery.maxAttempts` | `3` | `afterChecks`, `afterReview`, `escalate` |
| `delivery.retryAttempts` | `1` | `escalate`, `approveMerge` |
| `delivery.maxCostUsd` | `{low: 10, medium: 15, high: 25}` | `afterChecks`, `afterReview`, `escalate` |
| `delivery.afterMerge` | none | `approveMerge` |

## Writing rules

`prompts/_writing.md` holds the writing rules: Orwell's six rules and the main points of Google's developer documentation style guide. Three places use them:

- **`explainWork` and `flows explain`:** every walkthrough follows them.
- **The Claude Code agent:** its prompt tells it to follow them in any docs or comments it writes.
- **The `docs` reviewer:** it checks docs and comments in each diff against them. See [the review flow](../review/README.md#specialists).

## Walkthroughs outside a run

To write a walkthrough for work you merged earlier, use `flows explain`:

```bash
pnpm flows explain --repo /path/to/repo --task T-003
```

It explains the changes in the task's worktree when one exists. A merged task has none, so give it the task's commit range, such as `--base <commit>^ --head <commit>`. Otherwise it explains the diff you give it with `--diff-file`, or the commits on `--head` that aren't on `--base`, which default to `HEAD` and `main`. It reuses the plan, review and checks from the task's latest delivery run that used real models, skipping `--offline` runs.

## Tests

Run them with `pnpm test` from the engine root.

- **`test/routing.test.ts`:** every conditional edge, early escalation, the cost limit, the agent's prompt, parsing declines and the answer block, `fix` comment picks, `delivery.afterMerge`, journal follow-ups and marking a task done.
- **`test/worktree.test.ts`:** the worktree helpers against a throwaway git repo: creating, merging and removing worktrees, resolving a merge conflict through `startBaseMerge`, merging a moved base before a fix round and the delta after it, `unmetDependencies`, `replayDiff`, generated files and how agent steps print.
- **`test/doctor.test.ts`:** watch-mode detection, check detection for each ecosystem, allow-list matching, and the findings and `--fix config` on repos shaped like the pilots.
- **`test/doctor-fixes.test.ts`:** proposed conventions kept from reviewers, convention docs, and drafting conventions and converting ADRs with a fake model.
- **`test/shape.test.ts`:** when a task is shaped, the shaping routes, `applyShape`, `recordDone`, ad hoc tasks and the `gh` calls with a fake `gh`.
- **`test/checks-lock.test.ts`:** suites of one project never overlap, and a lock left by a dead or stale run is taken over.
- **`test/overlap.test.ts`:** the files a task names, the files a worktree changed, which tasks are in flight and which pairs share a file.
- **`test/walkthrough.test.ts`:** journal entries, how the gate picks the walkthrough's sections and the checks list in the walkthrough prompt.
