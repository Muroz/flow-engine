# @flows/planning

The planning package holds two LangGraph graphs that write the files delivery and review read: the PRD, the ADRs and the task list. They sit at `docs/flow/prd.md`, `docs/flow/adr/` and `docs/flow/tasks.yaml` unless `paths` in `.flows.yaml` puts them elsewhere; see [Configuration](../../docs/configuration.md#project-and-paths).

- **First plan.** `flows plan --brief <file>` turns a client brief into a PRD, ADRs and a task list. It has four gates.
- **Amend mode.** `flows plan --amend <file>` turns feedback on a delivered app into new requirements, ADRs and tasks, and writes them into the existing plan. It has two gates.

A gate is a point where the graph stops and waits for your decision. Plain code makes every routing decision. Models only draft text, and a judge answers yes-or-no questions with a probability.

Every node runs offline too, with the mock replies in `src/mocks.ts`. The prompts live in `prompts/planning/`.

Every model call in both graphs carries a repo map after its prompt: the files git tracks, as a folder tree with counts, the commands the repo's manifests define, its test folders, its ADRs and its standards. `repoMap` in @flows/core builds it once per run, and `withRepoMap` adds it, so a plan names paths that exist. For a repo with no files yet, as when you plan from a brief, the map is empty and the prompt is unchanged. Amend mode's task drafting, `amend.tasks`, also gets Read, Grep and Glob on the repo, since its criteria name files and current behaviour.

## Running a plan

```sh
pnpm flows plan --repo examples/sample-project --brief examples/sample-project/brief.md --offline
pnpm flows plan --repo <dir> --amend qa/feedback-2026-12-02-design.md --include-follow-ups --offline
```

| Flag | What it does |
|---|---|
| `--brief <file>` | Runs the first-plan graph on this brief. |
| `--amend <file>` | Runs the amend graph on this feedback file. You can't pass both `--brief` and `--amend`. |
| `--include-follow-ups` | Amend mode only. Adds the follow-ups the delivery journal's reviews left open to the feedback. |
| `--write` | Writes into the artifacts folder instead of a proposal folder. See [What a run writes](#what-a-run-writes). |
| `--offline` | Uses mock models and the mock judge. No model is called and nothing is billed. |
| `--yes` | Picks the first option at every gate. |

The terminal also offers `back` and `pause` at every gate, and `flows resume <run id>` picks a paused run up. [Answering gates](../cli/README.md#answering-gates) explains them.

## What a run writes

Each run gets a folder, `runs/<project>/<run id>/`, where the run id is a timestamp followed by `-plan` or `-amend`.

| File | First plan | Amend mode | What it holds |
|---|---|---|---|
| `run.json` | Yes | Yes | What `flows resume` needs: the command, its arguments, the status and the gate a paused run waits at. The CLI writes it when the run starts, pauses and ends. |
| `state.json` | Yes | Yes | The final graph state, including `log`. The CLI writes it only when the graph ends, not when you pause. Amend mode leaves out `plan`, the loaded plan. |
| `usage.jsonl` | Yes | Yes | One JSON line per model call: the calling tag, the model asked for and the one that answered, tokens, cost and milliseconds. Judge calls appear when the LLM judge answers; Jev calls don't. An offline run writes none. |
| `scope.md` | Yes | No | Every requirement in full, from the scope gate. |
| `architecture.md` | Yes | No | Every option with its facts and trade-offs, from the architecture gate. |
| `plan.md` | Yes | No | The task table, every warning and every task in full, from the plan gate. |
| `amend-questions.md` | No | Yes | The feedback items, the questions and the full text of each ADR delivery wrote, from the settle gate. |
| `changes.md` | No | Yes | What the amendment adds, changes, drops and decides. The approve gate writes it, and `emitAmend` writes it again with the same conflict sections. |
| `proposed/` | Yes | Yes | The files the run emits, unless you pass `--write`. |

Without `--write`, `emit` and `emitAmend` write to `proposed/` under the run folder. Read the proposal, then copy what you want into the project, or run again with `--write`.

> **Warning:** `--write` writes straight into the artifacts folder. A first plan replaces `docs/flow/prd.md`, `docs/flow/tasks.yaml` and any ADR file with the same name. An amendment rewrites `docs/flow/prd.md` and `docs/flow/tasks.yaml`, rewrites each ADR it changes and adds the feedback map. Run without `--write` first and read the proposal.

## The first plan

### Graph

```
START → intake → assessBrief ─(gaps)─► askQuestions → clarify (gate) ─(answered)─┐
                     ▲  │ complete or 2 rounds             │ proceed anyway       │
                     └──┼──────────────────────────────────┼──────────────────────┘
                        ▼                                  │
               ◄────────┴──────────────────────────────────┘
               writeRequirements → approveScope (gate) ─(revise)─┐
                     ▲                  │ approve  (discard ► END)│
                     └──────────────────┼─────────────────────────┘
                                        ▼ (fan-out, one per angle)
               proposeOption ‖ proposeOption ‖ proposeOption ◄──(revise)──┐
                                        ▼                                 │
               compareOptions ◄── adjustOption ◄──(adjust)────────────────┤
                      ▼                                                   │
               pickArchitecture (gate) ─────(discard) ► END               │
                      │ letter        └───────────────────────────────────┘
                      ▼
               writeAdrs → breakdown ◄─┐
                              ▼        │ gaps, conflicts or missing checks,
                        checkCoverage ─┘ while breakdown has run fewer than 2 times
                              ▼
                        approvePlan (gate) ─(discard)► END
                              │ approve
                              ▼
                            emit → END
```

Only requirements with priority `mvp` reach `proposeOption`, `adjustOption`, `compareOptions`, `writeAdrs`, `breakdown` and `checkCoverage`. The PRD lists the others under `## Later`.

Each model call and the gate that follows it sit in separate nodes. When LangGraph resumes after a gate, it runs the gate node again from its first line, so a model call in the same node would run, and cost, twice.

Unless a node says otherwise, generative nodes use the `planner` model role and reply in JSON.

### Nodes

#### `intake`

- **Reads:** `briefPath`.
- **Does:** reads the brief file from disk.
- **Writes:** `brief`. Log entry `planning.intake`.

#### `assessBrief`

- **Reads:** `brief`.
- **Does:** asks the judge whether the brief names the users, the core flows, the constraints (stack, budget and deadlines) and what success looks like. The brief counts as complete at a probability of 0.7 or above.
- **Writes:** `briefComplete`. Log entry `planning.assessBrief`, with the judge's name and probability.

#### `askQuestions`

- **Reads:** `brief`. Prompt `questions.md`.
- **Does:** asks for at most six discovery questions, the ones whose answers would change scope, architecture or cost.
- **Writes:** `questions`. Log entry `planning.askQuestions`.

#### `clarify` (gate)

- **Reads:** `questions`, `brief` and `discoveryRounds`.
- **Does:** shows the questions. See [The clarify gate](#the-clarify-gate).
- **Writes:** `brief`, with your notes added under `## Answers to discovery questions (round N)`; `discoveryRounds`, one higher; and `briefComplete: true` on `proceed anyway`. Log entry `planning.clarify`.

#### `writeRequirements`

- **Reads:** `brief`. On a revise, `requirements` and `scopeFeedback`. Prompt `requirements.md`, or `revise-requirements.md` when a list exists and you left notes.
- **Does:** writes numbered, testable requirements, each with an id, a title of at most eight words, one or two sentences of text, a feature area and a priority of `mvp` or `later`. On a revise, it edits the existing list instead of starting over: it keeps every requirement your notes don't name, and numbers new ones after the highest existing id. `asRequirement` fills any field the model left out.
- **Writes:** `requirements` and `previousRequirements`, which holds the list before a revise and is otherwise empty. Clears `scopeFeedback`. Log entry `planning.requirements` or `planning.reviseRequirements`.

#### `approveScope` (gate)

- **Reads:** `requirements` and `previousRequirements`.
- **Does:** writes `scope.md` to the run folder and shows the scope. See [The scope gate](#the-scope-gate).
- **Writes:** `scopeDecision`, and `scopeFeedback` on `revise`. Log entry `planning.approveScope`.

#### `proposeOption`

- **Reads:** `currentAngle`, `requirements`, `brief` and `archFeedback`. Prompt `option.md`.
- **Does:** runs three times in parallel, once per angle in `ARCH_ANGLES`: the simplest thing that could work, one built to scale over two years or more and one that buys over building. Each proposes one architecture with a pitch, four facts (time to first delivery, monthly cost, effort to run and lock-in), a summary and trade-offs. Option ids are `A`, `B` and `C`, in angle order.
- **Writes:** one entry in `options`. The `mergeOptions` reducer replaces an option by id, so a rerun doesn't add copies. Log entry `planning.option.<id>`.

#### `compareOptions`

- **Reads:** `options` and `requirements`. Prompt `compare.md`. Uses the `reviewer` model role, so a different model judges the options.
- **Does:** weighs time to first delivery, running cost and how easy each option is to change, and recommends one.
- **Writes:** `recommendation`, as `<id>: <why>`. Log entry `planning.compare`.

#### `pickArchitecture` (gate)

- **Reads:** `options` and `recommendation`.
- **Does:** writes `architecture.md` to the run folder and shows the options. See [The architecture gate](#the-architecture-gate).
- **Writes:** `archDecision`, and `chosen`, `archFeedback` or `adjustTarget` to match. Log entry `planning.pickArchitecture`.

#### `adjustOption`

- **Reads:** `adjustTarget`, `options`, `archFeedback` and `requirements`. Prompt `adjust-option.md`.
- **Does:** rewrites one option from your notes, keeping its id and angle and everything the notes don't touch.
- **Writes:** the reworked entry in `options`, and clears `archFeedback`. Log entry `planning.adjust.<id>`.

#### `writeAdrs`

- **Reads:** `chosen` and `requirements`, and the repo's checks through `checksText`. Prompt `adrs.md`.
- **Does:** writes one ADR per decision a contributor could break, usually two to five. Each has a title that states the decision, a context, the decision as numbered clauses and consequences. A clause a tool can check ends with the check that enforces it. See [Quality gates](#quality-gates). `asClauses` turns the model's clauses into a list and drops any numbers the model added. The code numbers the ADRs from `ADR-0001` in the order the model lists them, and keeps only `related` entries that look like ADR ids.
- **Writes:** `adrs`. Log entry `planning.adrs`.

#### `breakdown`

- **Reads:** `requirements`, `adrs`, `tasks`, `coverage`, `gates` and `conflicts`, and the repo's checks through `checksText`. Prompt `breakdown.md`.
- **Does:** splits the MVP into tasks, each with a description, requirement ids, ADR references, dependencies, acceptance criteria, an out-of-scope list, a risk and a size. See [Prompt rules for tasks](#prompt-rules-for-tasks). On a second round it also gets its earlier list under `PREVIOUS BREAKDOWN`, and up to three sections. `GAPS` lists the requirements not yet covered. `MISSING CHECKS` lists the lines from `gateGaps`. `CONFLICTS` lists the conflicts and says the requirements and decisions stand, so the task must change.
- **Writes:** `tasks` and `breakdownRounds`, one higher. Log entry `planning.breakdown`.

#### `checkCoverage`

- **Reads:** `requirements`, `adrs` and `tasks`, and the repo's scripts and tracked files.
- **Does:** four checks.
  1. One judge call asks, for each MVP requirement, whether the tasks' acceptance criteria fully deliver it. A requirement counts as covered at a probability of 0.6 or above.
  2. Plain code lists orphan tasks, the ones that name no MVP requirement. Orphans only reach the log; they don't send the breakdown back.
  3. `findConflicts` asks a model, with prompt `conflicts.md`, for criteria that contradict a requirement, an ADR clause or another task, so that no code can meet both. The review would fail such a task every round. It also asks for a piece no task connects to the running app, a store, channel, API or component that tasks build and test only with fixtures, and marks it `kind: "unwired"`. In repo-dashboard's plugin phase, nothing fed the store between T-096's card results and T-099's slot, and T-112's e2e check found that three rounds in. It skips the call when there are no tasks.
  4. `gateGaps` lists each ADR clause whose check neither the repo nor any task adds.
- **Writes:** `coverage`, `conflicts` (one line each, from `conflictText`) and `gates`. Log entries `planning.coverage` (gaps and orphan tasks), `planning.gates` and `planning.conflicts`.

#### `approvePlan` (gate)

- **Reads:** `chosen`, `adrs`, `tasks`, `coverage`, `conflicts` and `gates`.
- **Does:** writes `plan.md` to the run folder and shows the plan. See [The plan gate](#the-plan-gate).
- **Writes:** `planApproved`. Log entry `planning.approvePlan`.

#### `emit`

- **Reads:** `brief`, `requirements`, `chosen`, `adrs` and `tasks`.
- **Does:** writes three kinds of file to the output folder.
  - `docs/flow/prd.md`, with the sections `Brief` (including your discovery answers), `Requirements` (the MVP ones), `Later` and `Architecture` (the chosen option's summary).
  - One file per ADR, named `<number>-<slug of the title>.md`, in the [ADR format](../core/README.md#adr-format). Each is dated the local day `emit` runs, with status `Proposed`. `renderAdr` writes each `Related to` link on both ADRs, whichever one the model listed it under.
  - `docs/flow/tasks.yaml`.
- **Writes:** `emitted`, the paths it wrote. Log entry `planning.emit`.

### Routing

The functions live in `src/nodes/routing.ts`. Every edge not listed here is static.

| After | Condition | Goes to | Function |
|---|---|---|---|
| `assessBrief` | `briefComplete` is true, or `discoveryRounds` is 2 or more | `writeRequirements` | `afterAssess` |
| `assessBrief` | Otherwise | `askQuestions` | `afterAssess` |
| `clarify` | You chose `proceed anyway` | `writeRequirements` | `afterClarify` |
| `clarify` | You chose `answered` | `assessBrief` | `afterClarify` |
| `approveScope` | `approve` | `proposeOption`, once per angle, through `proposeAll` | `afterScope` |
| `approveScope` | `revise` | `writeRequirements` | `afterScope` |
| `approveScope` | `discard` | END, nothing written | `afterScope` |
| `pickArchitecture` | A letter that names an option | `writeAdrs` | `afterPick` |
| `pickArchitecture` | `adjust` | `adjustOption` | `afterPick` |
| `pickArchitecture` | `revise` | `proposeOption`, once per angle | `afterPick` |
| `pickArchitecture` | `discard` | END, nothing written | `afterPick` |
| `checkCoverage` | A requirement isn't covered, a conflict or a missing check remains, and `breakdownRounds` is below 2 | `breakdown` | `afterCoverage` |
| `checkCoverage` | Otherwise | `approvePlan` | `afterCoverage` |
| `approvePlan` | `approve` | `emit` | `afterPlanGate` |
| `approvePlan` | `discard` | END, nothing written | `afterPlanGate` |

The breakdown therefore runs at most twice. What is still open after the second round goes to you at the plan gate.

### Gates

#### The clarify gate

The gate lists the discovery questions. Options:

- **`answered`** adds your notes to the brief as answers, and the judge assesses the brief again. The graph moves on once the judge calls the brief complete or two rounds have run.
- **`proceed anyway`** adds your notes too, sets `briefComplete` and goes straight to `writeRequirements`, with no further check.

With no notes, the brief gets "(no answers given — make reasonable assumptions and list them)".

#### The scope gate

The title gives the count of MVP and later requirements. The summary groups requirements by feature area and shows one line per MVP requirement, such as `R-12 Drag to create a shift`. Later requirements appear only as a count per area. After a revise, the summary starts with what changed, for example `Added R-43 · Removed R-30 · Moved to later R-12`. `scope.md` holds the full text.

Options: `approve`, `revise` and `discard`. To revise, write notes that name what to change:

```
R-12 later; drop R-30; R-4 mvp; Scheduling: add copy week forward
```

The model applies only what your notes name. `R-12 later` and `R-4 mvp` set a priority and `drop R-30` removes a requirement. A note that starts with an area adds or changes requirements in that area.

#### The architecture gate

Each option takes two lines: a one-sentence pitch, then time to first delivery, monthly cost, effort to run and lock-in. The recommended option comes first in the list of choices. `architecture.md` holds the summaries and trade-offs.

- **A letter** picks that option.
- **`revise`** sends your notes to all three proposals and writes them again.
- **`adjust`** rewrites one option. Start the notes with its letter and a colon, hyphen or dash, such as `C: use Postgres row-level security`. `parseAdjust` reads the letter. Without a letter that names an option, it adjusts the recommended one with all your notes.
- **`discard`** ends the run without writing anything.

#### The plan gate

The title gives the task and ADR counts. The summary shows, in order:

1. The chosen architecture and the ADR titles.
2. Task counts by risk and by size, and the tasks that can start first, those with no dependencies.
3. Any requirement still not covered.
4. Any conflict the breakdown couldn't resolve, with the advice to discard and settle it in the brief.
5. Any check an ADR relies on that no task adds.
6. The first six lines from `taskWarnings`, with the total count. `plan.md` lists them all. See [Task warnings](#task-warnings).

Options: `approve`, which goes on to `emit`, and `discard`, which ends the run without writing anything.

## Quality gates

A rule a tool can check costs nothing once a check enforces it: delivery runs `delivery.checks` on every task, before any reviewer. A rule left to review costs a round each time an agent breaks it. A rule over many files with no named check leaves the agent to write its own checker inside a feature task, and the review then spends rounds on that checker's edge cases. Both graphs treat checks as work.

### Checks an ADR names

An ADR clause a tool can check ends with `(enforced by <check>)`, such as `(enforced by \`lint:deps\`)`. `writeAdrs` and `amendAdrs` ask for it. A clause only a person can judge has none.

- **`enforcers(clause)`** in `src/quality.ts` returns the checks a clause names: the backticked parts of its `(enforced by ...)` text, or the whole text when nothing is backticked. It strips a runner such as `pnpm`, `npm run`, `npm`, `yarn`, `npx`, `bun run` or `make`. A clause enforced by review alone, such as `(enforced by review)`, names none.
- **`repoScripts(repoDir)`** returns the repo's `package.json` scripts as `name: command` lines, or none when there is no `package.json`.
- **`checksText(checks, scripts)`** builds the `CHECKS` section of the `adrs.md`, `breakdown.md`, `amend-adrs.md` and `amend-tasks.md` prompts: the `delivery.checks` commands in order, or "The flow runs no checks yet.", then the scripts.
- **`gateGaps(adrs, tasks, known)`** returns one line per clause whose check the repo doesn't have and no task adds, such as ``ADR-0002 clause 1 is enforced by `lint:deps`, which the repo doesn't have and no task adds``. The repo has a check when a script line or a tracked file path contains its name. A task adds it when its title, description or criteria contain the name. Both matches ignore case.

In a first plan, `checkCoverage` runs `gateGaps` on every ADR, and missing checks send the breakdown back once, then go to the plan gate. In amend mode, `gateProblems` runs it on the new ADRs only, and sends each missing check back to the task draft.

### Prompt rules for tasks

`breakdown.md` and `amend-tasks.md` share these rules:

- **Description:** two to four sentences: what the task delivers, why, and what it trusts or assumes.
- **Requirements and decisions:** the requirement ids and ADRs the task serves. A criterion that rests on one clause cites it as `ADR-0001 clause 3`.
- **Dependencies:** `dependsOn` lists the tasks that must merge first. Keep the graph shallow.
- **Acceptance criteria:** one observable behaviour each, checkable from a diff plus tests, naming files, commands or inputs. No words a reviewer must interpret, such as robust, properly or gracefully. In `breakdown.md`, a broad criterion also names what it excludes.
- **Quality gates:** each check an ADR clause names is in `CHECKS` or added by a task, wired into a command delivery already runs, with a criterion that the check fails on a sample violation. It goes in the earliest task that needs it, or in its own task that the others depend on. Prefer a linter rule that reads parsed code, such as ESLint's `no-restricted-imports`, `no-restricted-syntax` or `no-restricted-properties`, or a stylelint rule, over a script that scans text with regexes. A text scan misses comments, strings, aliases and other call forms, and each miss costs a review round.
- **Rules over many files:** a criterion that says no file, rule, import or component of some kind may do something, or that every one must, names the lint rule, script or test that enforces it.
- **Identifiers that can go stale:** when a task passes an id, list position, path or cached value across a process or network boundary, or keeps it for later, a criterion says what happens when what it points at has changed or gone, and a test covers that case.
- **Out of scope:** what a reviewer might expect but the task doesn't do, such as work a later task does. `breakdown.md` requires it for medium and high risk tasks. `amend-tasks.md` requires it on every new or updated task.
- **Size:** S or M, never L. A task you would rate L splits into smaller tasks with dependencies between them. A new test harness, such as an e2e suite, a fixture recorder or a lint script, goes in its own task ahead of the features that use it.
- **Risk:** high for anything that runs external programs or reads input the user didn't write. `breakdown.md` adds auth, payments, data migrations and public APIs. `amend-tasks.md` adds writing to the user's files.

`amend-tasks.md` adds five rules of its own:

- **Ids:** new tasks get placeholder ids, `T-new-1`, `T-new-2` and so on.
- **Paths:** name only files in `FILES IN THE REPO`, or new files a task creates, and put a new test in a folder that already holds tests.
- **Existing ADRs:** a task never changes an existing ADR's Context, Decision or Consequences. A change goes in a new ADR that amends the clause, and the old ADR gains only an `amended-by` entry in its `relations`.
- **Rejected decisions:** each ADR you rejected gets a task that changes the code that follows it.
- **Feedback map:** every feedback item, by number, maps to the requirements and tasks that answer it, or to an empty list with a note saying why nothing changes.

### Task warnings

`taskWarnings(tasks, adrs)` in `src/summaries.ts` checks a first plan's tasks without a model. The plan gate shows the first six warnings and `plan.md` lists them all. Amend mode doesn't use it; `checkAmend` sends similar problems back to the draft instead.

| Warning | When |
|---|---|
| `T-1: no description` | The description is empty. |
| `T-1: no acceptance criteria` | The criteria list is empty. |
| `T-1: "<criterion>" uses "<word>"; say what the code does instead` | A criterion uses robust, secure, properly, correctly, appropriate, gracefully, seamless, user-friendly, "as needed" or "etc", or the `-ly` form of robust, secure, appropriate or seamless. |
| `T-1: "<criterion>" is broad; say what it excludes` | A criterion says repo-wide, project-wide, codebase-wide, everywhere, "across the repo", "across the codebase" or "across the project", and names no exclusion: none of except, excluding, excludes, skip, skips, "other than", "outside of", "but not" or only. |
| `T-1: "<sentence>" names no check; say which lint rule, script or test enforces it` | `unenforcedRules` flags the sentence. |
| `T-1: <risk> risk with nothing out of scope` | The risk is medium or high and `outOfScope` is empty. |
| `T-1: size L; split it into S or M tasks, with any new test harness in its own task first` | `estimate` is `L`. |
| `T-1: cites ADR-0009, which the plan doesn't have` | An `adrRefs` entry names an ADR the plan doesn't have. |
| `T-1: cites ADR-0002 clause 7, which doesn't exist` | The description or a criterion cites a clause number past the ADR's last clause. |

### Rules with no check

`unenforcedRules(criteria)` returns the sentences that state a rule over many files and don't name what enforces it. It splits each criterion into sentences at a `.` or `;` followed by a capital letter or a backtick, and flags a sentence when all four hold:

1. It matches `OVER_CODE`: no, every, each, any or all, then up to two words, then rule, file, module, import, selector, stylesheet, component or implementation, singular or plural. For example, "No rule sets `outline: none`".
2. It doesn't match `ENFORCER`: a word starting with lint; eslint, stylelint, tsc, typecheck or checker; test, spec, assert, script, check or report, singular or plural; reported; or a backticked command that starts with `pnpm`, `npm`, `yarn`, `npx` or `make`.
3. It doesn't match `ONE_MOMENT`, which marks a sentence about one moment rather than a standing rule: "then", "when this task starts", "when this task begins", "at the start of this task", "before this task" or "in this diff". For example, "It then shows that no file was created" describes one step of a scenario, and the test covers it.
4. It isn't an "each" that refers back to files the sentence names before it (`eachOfNamed`), as in "New files `A.tsx` and `B.tsx` each export a component". That covers a fixed list the diff shows, not every file of a kind.

A first plan shows these as task warnings. Amend mode sends each one back to the task draft.

### Edits to an existing ADR

Delivery never edits an existing ADR's Context, Decision or Consequences, so a criterion that asks for such an edit can never pass review. `adrBodyEdits(criteria, existing)` returns each criterion that names an existing ADR's file, such as `docs/flow/adr/0014-a-fetch-is-refused.md`, and doesn't mention Status, Relations, Amended by, Superseded by, Supersedes, Amends, front matter, `amended-by` or `superseded-by`. These words match only with that capitalisation. `existing` holds the ids of the ADRs already on disk.

`checkAmend` sends each one back to the task draft, telling it to put the change in a new ADR that amends the clause and to limit the old ADR to an `amended-by` entry in its `relations`. The `Existing ADRs` rule in `amend-tasks.md` asks for the same thing up front.

## Amending a delivered plan

`flows plan --amend <feedback.md>` turns feedback on a delivered app into the next release, written into the existing plan rather than beside it. The graph and its nodes live in `src/amend/`. The model drafts with placeholder ids, and the code in `src/amend/plan.ts` numbers, builds and checks the result.

### Graph

```
START → loadPlan → triageFeedback → settle (gate) ─(discard)─► END
                                         │ continue
                                         ▼
     refreshFeedback ──► amendRequirements → amendAdrs → amendTasks ◄──────────┐
          ▲                     ▲               ▲             │                │
          │                     │  problems,    │             ▼                │
          │                     └─ earliest ────┴───── numberAndCheck ─────────┤ task problems
          │                        failing draft              │ none, or       │
          │                                                   │ 2 checks run   │
          │                                                   ▼                │
          │                                              crossCheck ───────────┘ conflicts, first time only
          │ revise                                            ▼
          └─────────────────────────────────────────── approveAmend (gate) ─(discard)─► END
                                                              │ approve
                                                              ▼
                                                          emitAmend → END
```

### Nodes

#### `loadPlan`

- **Reads:** `feedbackPath` and `includeFollowUps`, and through `loadCurrentPlan`:
  - `docs/flow/prd.md` in the artifacts folder. `parseRequirements` reads every `- R-12: text` line and every superseded `- R-33 (now R-44, note): text` line.
  - `docs/flow/tasks.yaml`, as text and as tasks.
  - Every ADR under `docs/flow/adr/`.
  - The delivery journal, `runs/<project>/journal.md`.
  - The delivery run folders under `runs/<project>/`.
  - The repo's tracked files, from `git ls-files`, and its `package.json` scripts.
- **Does:**
  1. Marks done each task the journal shows as merged when `tasks.yaml` gives it no status, and lists it in `unmarkedDone`.
  2. Finds the ADRs delivery wrote, with `bornAdrs`. For each done task, it takes the newest run folder ending in `-deliver-<task id>` whose `state.json` has `outcome: merged`, and reads the ADR files that run's diff creates (`adrsAddedBy`). It keeps only the ADRs whose status is still Proposed. An ADR you accepted, or one a later ADR superseded, is settled and isn't asked about again.
  3. Reads each journal entry's open follow-ups. With `--include-follow-ups`, it adds them to the feedback under `## Follow-ups the reviews left open`, one `- T-012: text` line each.
- **Writes:** `plan` and `feedback`. Log entry `amend.loadPlan`, with the counts of requirements, tasks, done tasks, ADRs and ADRs written during delivery.

#### `triageFeedback`

- **Reads:** `feedback`, and from `plan` the requirements, the tasks with their status and the ADR headings with their status. Prompt `amend-triage.md`.
- **Does:** splits the feedback into one item per request, in the owner's words, and drafts at most six questions whose answers change the plan. The model also lists the requirements and tasks each item touches, which helps it read the plan; the code keeps only the item text.
- **Writes:** `items` and `questions`. Log entry `amend.triage`.

#### `refreshFeedback`

- **Reads:** `feedbackPath`, `includeFollowUps`, `feedback`, `items`, `answers` and `plan`. Runs on each `revise` at the approve gate.
- **Does:** reads the feedback file again, with the follow-ups added the way `loadPlan` adds them. When the text matches `feedback`, it makes no model call and changes nothing. Otherwise it calls the model with tag `amend.triage` and prompt `amend-triage.md`, passing the items already split under ITEMS ALREADY SPLIT, so the model returns only the new ones. The code drops any returned item whose text matches one already split and adds the rest to the end of `items`, so the earlier items keep their numbers. The settle gate doesn't run again: questions about the new items go into `answers` as unanswered, and the drafts settle them with stated assumptions.
- **Writes:** when the file changed, `feedback`, `items` and `answers`. Log entry `amend.refresh`, with "feedback unchanged" or the counts of new items and questions.

#### `settle` (gate)

- **Reads:** `items`, `questions` and `plan`.
- **Does:** writes `amend-questions.md` to the run folder and shows the items, the questions and the ADRs delivery wrote. See [The settle gate](#the-settle-gate).
- **Writes:** on `continue`, `answers` and `verdicts`; on `discard`, `decision`. Log entry `amend.settle`, with how many ADRs you accepted, rejected and sent to rework.

#### `amendRequirements`

- **Reads:** `items`, `answers`, `plan` (requirements and ADR headings) and, through `problemsText`, its own problems and last draft. Prompt `amend-requirements.md`.
- **Does:** drafts added requirements with placeholder ids such as `R-new-1`, reworded requirements with their full new text, and superseded requirements with the id that replaces them. It never deletes one, and adds nothing the feedback and answers don't ask for.
- **Writes:** `reqs`. Log entry `amend.requirements`.

#### `amendAdrs`

- **Reads:** `reqs`, `items`, `answers`, the ADRs you sent to rework, every existing ADR by clause with its status, the repo's files (through `layoutText`), the checks (through `checksText`) and its own problems and last draft. Prompt `amend-adrs.md`.
- **Does:** drafts new ADRs with placeholder ids such as `ADR-new-1`, often none to three. A new ADR amends some clauses of an existing ADR, supersedes it whole or relates to it. It never edits an existing ADR. Each ADR you asked to rework gets a new ADR that supersedes it.
- **Writes:** `adrs`. Log entry `amend.adrs`.

#### `amendTasks`

- **Reads:** `items`, `answers`, `reqs`, the new ADRs by clause, the ADRs you rejected, the done tasks by title, the todo tasks in full, the repo's files, the checks and its own problems and last draft. Prompt `amend-tasks.md`.
- **Does:** drafts added tasks with placeholder ids such as `T-new-1`, updated todo tasks in full, dropped todo tasks with a reason, and the feedback map. See [Prompt rules for tasks](#prompt-rules-for-tasks). `asTask` fills missing fields, sets a missing or unknown risk to `medium` and keeps only the ids in each id list, so `ADR-0017 clause 1` becomes `ADR-0017`.
- **Fix rounds:** `batchesToRedraft` sends back only the batches whose tasks or feedback items a task problem names, by real id or placeholder; the others keep their last draft. A problem that names no task or item, a first draft and a revise draft every batch. New placeholders are numbered past every one in use, so a redrafted batch can't take a kept batch's ids.
- **Batches:** it drafts `TASK_BATCH` feedback items, 4, per model call, in order. Each call answers only its own items, sees the tasks the earlier calls drafted, so it can depend on them, and numbers its new tasks on from theirs. `mergeTaskDrafts` joins the batches, a later update or drop of the same task winning. In a fix round, `draftFor` shows each batch only the part of its last draft that answers its items. One call for a whole amendment ran past the output limit: Claude Code continues a reply that hits it in a new turn and returns only the last fragment.
- **Writes:** `tasks`. One log entry `amend.tasks` per batch, such as `batch 2 of 3: 4 new, 1 updated, 0 dropped`. A reply that isn't readable JSON says so, such as "most likely cut off at the output limit", instead of reporting no tasks.

#### `numberAndCheck`

- **Reads:** `plan`, `reqs`, `adrs`, `tasks`, `verdicts`, `items` and `fixRounds`.
- **Does:**
  1. `numbering` gives each placeholder the next free id after the highest the plan uses. Requirements continue from the highest `R-` id, including one a superseded marker names. ADR ids have four digits. Task ids keep the width of the existing ones, at least three digits. `renumber` swaps the ids into every string of every draft.
  2. `buildFiles` builds the new PRD, `tasks.yaml` and ADR files in memory. See [What emitAmend writes](#what-emitamend-writes).
  3. `checkAmend` checks the result. See [The checks](#the-checks).
- **Writes:** `problems` and `fixRounds`, one higher. Log entry `amend.numberAndCheck`, with the problems or "all checks pass".

#### `crossCheck`

- **Reads:** the numbered drafts and built files, `problems`, `settled` and `conflictRounds`.
- **Does:** calls `findConflicts` with tag `amend.conflicts`, `CROSS_BATCH` (6) tasks per call, all calls in parallel, and merges what they find with `dedupeConflicts`. One call over a whole amendment found a different one or two conflicts each pass, so each new one cost a revise. After a `resolve`, it checks only the tasks in `recheck`. Each call gets in full only the ADRs its tasks cite, name or touch by an `applies-to` glob, plus the ADRs the amendment writes, and the rest by title (`batchAdrs` in `packages/planning/src/conflicts.ts`). On repo-dashboard's plugin amend this cut the ADR text per call from 112k characters to 53k to 79k for six tasks, and to 29k to 60k for one. It checks the tasks against three things: the requirements that aren't superseded, the live ADRs and the todo tasks the amendment leaves alone. A live ADR is one whose status isn't superseded, deprecated or rejected. The first time it finds conflicts, it sends them back to the task draft. See [Fix rounds and conflicts](#fix-rounds-and-conflicts).
- **Writes:** when it sends conflicts back, `problems` (adding one task problem per conflict), `settled`, `conflictRounds`, `fixRounds: 0` and an empty `conflicts`. Otherwise, `conflicts`. Either way, an empty `recheck`. Log entry `amend.crossCheck`, naming how many tasks it checked in how many batches.

#### `resolveConflicts`

- **Reads:** `conflicts`, `resolveNotes` and the drafts. Prompt `amend-resolve.md`.
- **Does:** one call that applies your choice from the approve gate to just the requirements, new ADR clauses and tasks the conflicts or your notes name, and the tasks that cite a named requirement or ADR (`resolveScope`). `applyResolution` maps each edit from its real id back to the draft: a requirement or task the amendment adds keeps its placeholder, an existing requirement is reworded, an existing todo task is updated, and an ADR clause changes only in an ADR the amendment adds.
- **Ids:** it matches the ids a conflict names by prefix and number through `idKey`, so a conflict that named T-00118 before the drafts were renumbered still finds T-118.
- **Writes:** the drafts, `recheck` (the tasks it edited and the ones the conflicts named), `settled`, and clears `conflicts` and `problems`. It sets `conflictRounds` to its limit, so a conflict the recheck still finds comes back to you rather than to a draft. Log entry `amend.resolve`, then the flow goes on to `numberAndCheck`.

#### `approveAmend` (gate)

- **Reads:** the numbered drafts and built files, `items`, `problems`, `conflicts`, `settled`, `fixRounds` and `answers`.
- **Does:** writes `changes.md` to the run folder and shows the amendment. See [The approve gate](#the-approve-gate).
- **Writes:** `decision`. On `revise`, also `answers` with your notes added, and resets `fixRounds`, `problems`, `conflicts`, `settled` and `conflictRounds`. Log entry `amend.approve`.

#### `emitAmend`

- **Reads:** everything `numberAndCheck` reads, and `feedbackPath`.
- **Does:** builds the files again and writes them to the output folder. See [What emitAmend writes](#what-emitamend-writes). It also writes `changes.md` to the run folder again, with the same conflict sections the gate showed, so the conflicts you approved over stay on record.
- **Task list changes since the plan was read:** it reads the task list again and `carryOverTasks` keeps what changed while the amend ran: a status a merge set, such as `done`, unless the amend changes that task too, and a task added since, such as an ad hoc one. The log line names each one. An amend that ran while merges landed wrote its old copy back and set two merged tasks to todo.
- **Writes:** `emitted`. Log entry `amend.emit`.

### Routing

The functions live in `src/amend/graph.ts`.

| After | Condition | Goes to | Function |
|---|---|---|---|
| `settle` | `discard` | END, nothing written | `afterSettle` |
| `settle` | `continue` | `amendRequirements` | `afterSettle` |
| `numberAndCheck` | No problems, or `fixRounds` has reached `MAX_FIX_ROUNDS` (2) | `crossCheck` | `afterCheck` |
| `numberAndCheck` | Problems, and the task draft is empty though there is feedback to answer | `amendTasks` | `afterCheck` |
| `numberAndCheck` | A requirements problem | `amendRequirements` | `afterCheck` |
| `numberAndCheck` | An ADR problem and no requirements problem | `amendAdrs` | `afterCheck` |
| `numberAndCheck` | Only task problems | `amendTasks` | `afterCheck` |
| `crossCheck` | `fixRounds` is 0, which only happens when `crossCheck` sent conflicts back | `amendTasks` | `afterCross` |
| `crossCheck` | Otherwise | `approveAmend` | `afterCross` |
| `approveAmend` | `approve` | `emitAmend` | `afterApprove` |
| `approveAmend` | `resolve` | `resolveConflicts`, then `numberAndCheck` | `afterApprove` |
| `approveAmend` | `revise` | `refreshFeedback`, then `amendRequirements` | `afterApprove` |
| `approveAmend` | `discard` | END, nothing written | `afterApprove` |

The draft nodes run in a fixed chain, so a problem sent back to `amendRequirements` redrafts the ADRs and tasks too.

### The checks

`checkAmend(x, built, itemCount)` returns a list of problems. Each names the draft that caused it, `requirements`, `adrs` or `tasks`, so `afterCheck` knows where to send it.

| Check | Goes to |
|---|---|
| A reworded or superseded requirement isn't in the PRD. | `requirements` |
| A requirement is superseded by an id that doesn't exist. | `requirements` |
| An updated or dropped task isn't `todo`: done tasks stay untouched. | `tasks` |
| A new or updated task has no acceptance criteria. | `tasks` |
| A new or updated task has no out-of-scope list. | `tasks` |
| A new or updated task is size L. | `tasks` |
| A criterion changes an existing ADR's text (`adrBodyEdits`). | `tasks` |
| A criterion states a rule over many files with no check (`unenforcedRules`). | `tasks` |
| A new or updated task names no requirement, or names a requirement, ADR or dependency that doesn't exist. | `tasks` |
| A new or updated task depends on a dropped task. | `tasks` |
| The tasks that aren't dropped form a dependency cycle (`findCycle`). | `tasks` |
| A feedback item has no answer in the feedback map, has an empty answer with no note or is answered by an id that doesn't exist. | `tasks` |
| `checkAdrs` finds a problem in the built ADRs that the plan didn't already have, such as a link to a missing ADR or an `Amends` with no clause. | `adrs` |
| A new ADR uses a relation kind outside `RELATION_KINDS`. | `adrs` |
| A path doesn't fit the repo (`pathProblems`). | `tasks` or `adrs` |
| A new ADR names a check that the repo doesn't have and no task adds (`gateProblems`). | `tasks` |
| A placeholder id is referenced but never defined. | `tasks` |

`pathProblems` runs `pathGaps` from `@flows/core` on the new and updated tasks and on the new ADRs. A backticked path fails when the text treats a missing file as existing, with words such as "extend", "existing", "already" or "update", or when it puts a new test in a folder that holds no tests. In an ADR, a missing test file that no task creates fails too. A path another todo task creates counts as planned. It checks nothing when git couldn't list the repo's files.

A problem the plan already had isn't the draft's to fix: `changes.md` lists it under "ADR problems the plan already had".

### Fix rounds and conflicts

`numberAndCheck` counts each check in `fixRounds`. While problems remain and `fixRounds` is below `MAX_FIX_ROUNDS` (2), `afterCheck` sends them back to the earliest failing draft. So each pass gets one retry: the second check goes on to `crossCheck` whatever it finds, and the gate shows what is left.

A retry and a revise both receive their last draft. `problemsText(s, node)` builds a prompt section with that draft's problems under `PROBLEMS IN YOUR LAST DRAFT, FIX THESE:`, then the last draft as JSON under `YOUR LAST DRAFT. Start from it: keep everything that the problems above and the owner's latest notes don't name, ids included, and change only what they need.` It says the requirements and decisions above may have changed since, and to follow them where they differ. A node with no problems and no draft gets an empty section. Without the last draft, a retry for one problem could lose tasks nobody had flagged.

`crossCheck` sends conflicts back at most `MAX_CONFLICT_ROUNDS` (1) times. The first time it finds conflicts, it adds each to `problems` for the task draft, with the instruction to make the criterion agree with the requirement, ADR clause or other task it contradicts, and never to contradict an accepted requirement, an ADR or your answers. The requirements and ADRs hold what you decided, so following them picks no side for you. It records the conflicts in `settled` and resets `fixRounds` to 0, so the task draft gets a fresh retry of its own. A conflict the next check still finds goes to the gate.

### Gates

#### The settle gate

The title reads `Answer N question(s) and decide M ADR(s)`. The summary lists the feedback items, the questions and each ADR delivery wrote that is still Proposed, with the task that wrote it. `amend-questions.md` holds the full text of each such ADR.

Options: `continue` and `discard`. Your notes answer the questions, and the drafts receive them with the questions as `answers`. With no notes, the drafts are told to make reasonable assumptions and say which in the task descriptions.

A line in your notes can decide one ADR delivery wrote:

```
ADR-0012: reject, the env var is enough
ADR-0013: rework: drop clause 2
ADR-0014: accept
```

`parseAdrVerdicts` reads `<ADR id>`, then a colon or hyphen, then `accept`, `reject` or `rework`, then an optional note after any spaces, commas, colons, dots or hyphens. Case doesn't matter. It only reads lines about ADRs delivery wrote.

- **`reject`** sets the ADR's status to Deprecated, and `amendTasks` adds a task that changes the code that follows it.
- **`rework`** asks `amendAdrs` for a new ADR that supersedes it, written from your note. That new ADR sets the old one's status to `Superseded by`.
- **`accept`**, or no line at all, sets the status to Accepted.

`buildFiles` also accepts every other Proposed ADR that a done task cites.

#### The approve gate

The title gives the counts of new requirements, new ADRs and new and updated tasks. The summary shows, in order:

1. Conflicts still to settle, which the review would fail every round. Revise with your choice for each.
2. The conflicts that went back to the task draft to make the task follow the plan. Revise if you'd rather change the plan for one.
3. Problems left after the fix rounds.
4. New tasks with their risk and dependencies, updated tasks, dropped tasks with their reason and new ADRs.

`changes.md` holds the problems left, the ADR problems the plan already had, the requirement changes, the ADR changes (new, accepted, deprecated and reworked ADRs and any repaired link), the task changes (including those marked done from the journal), the feedback map, a `Conflicts to settle` section and a `Conflicts sent back to the task draft` section, each when it has entries.

Options:

- **`approve`** writes the files.
- **`resolve`**, shown when conflicts are left, needs notes: your choice for each conflict. `resolveConflicts` applies it in one call and checks only the tasks it touched, where `revise` redrafts the whole amendment. In the plugin amend, each settlement by revise cost about $5.40.
- **`revise`** adds your notes to `answers` under `Owner's notes on the last draft:`, resets the rounds, picks up any items you added to the feedback file through `refreshFeedback`, and redrafts from `amendRequirements`. To add a request, add it to the feedback file before you revise, so it gets a row in the feedback map; a request given only in the notes gets none. Each draft node gets its last draft through `problemsText`, so it changes only what your notes name.
- **`discard`** ends the run without writing anything.

### What emitAmend writes

`emitAmend` changes the plan in place:

- **`docs/flow/prd.md`:** a reworded requirement gets its new text on its existing line. A superseded one becomes `- R-33 (now R-44, <note>): <text>`. New MVP requirements go in a new section, `## From <feedback file name>, <date>`. It goes before `## Later`; with no `## Later`, before `## Architecture`; with neither, at the end. New later requirements go at the end of `## Later`.
- **`docs/flow/tasks.yaml`:** the code edits the text, so every untouched task stays byte for byte. Tasks in `unmarkedDone` gain `status: done`. An updated task's whole entry is replaced, with `status: todo`. A dropped task gets `status: dropped`. New tasks go at the end, with `status: todo`.
- **Existing ADRs:** only the `status` and `relations` in their front matter change, and an older ADR moves its metadata into front matter on the way. Statuses follow the verdicts above. Each relation a new ADR records gets its other side on the old ADR, such as `amended-by` for `amends`. A link only one side records, such as one a delivery wrote, gets its other side too, and `changes.md` lists it.
- **New ADRs:** written from the template, dated the local day, with status Proposed. A link between two new ADRs is written on both.
- **The feedback map:** a table of each feedback item and what answers it, at `mapPath(feedbackPath)`. The name comes from the feedback file, so two amends on one day keep their own map: `qa/feedback-2026-12-02-design.md` gives `plan/feedback-2026-12-02-design.md`, and `notes.md` gives `plan/feedback-notes.md`.

`emitAmend` always writes the PRD and `tasks.yaml`, and writes only the ADR files that changed.

## Tests

Run the tests with `pnpm test` from the engine root.

- **`test/routing.test.ts`:** the discovery loop, and the coverage loop for gaps, conflicts and missing checks.
- **`test/summaries.test.ts`:** the scope summary and diff, `parseAdjust`, `mergeOptions`, the architecture summary, field defaults, ADR links, `asClauses` and `taskWarnings`.
- **`test/quality.test.ts`:** `enforcers`, `gateGaps`, `repoScripts`, `checksText`, `unenforcedRules` and the size L warning.
- **`test/conflicts.test.ts`:** what `findConflicts` sends and keeps.
- **`test/amend.test.ts`:** reading the plan, numbering, building the files, every check in `checkAmend`, the routing, `problemsText`, conflicts sent back once, `mapPath` and offline amends through both gates.
