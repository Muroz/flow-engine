# @flows/planning

The planning flow turns a client brief into the artifacts that delivery and review read: `docs/prd.md`, `docs/adr/*.md` and `plan/tasks.yaml`. It has more gates than the other flows: four.

Every node runs, online and offline. The prompts in `prompts/planning/` are first drafts, so expect to rework them.

## How a plan comes together

1. **Discovery.** A judge checks whether the brief names the users, the core flows, the constraints and what success looks like. If it doesn't, a model writes questions, and you answer them. This repeats at most twice.
2. **Requirements and scope.** A model turns the brief into numbered, testable requirements, each marked MVP (the first release) or later. You approve the scope, or tell it what to change.
3. **Architecture.** A model proposes three architectures in parallel, each from a different angle: the simplest option, one built to scale and one that buys instead of building. Another model compares them and recommends one. You pick one, adjust one or ask for three new ones.
4. **ADRs.** A model writes one ADR per decision in the chosen option, with the decision split into numbered clauses. Delivery and review check code against them, clause by clause. A clause a tool can check ends with the check that enforces it, such as `(enforced by \`lint:deps\`)`.
5. **Tasks.** A model splits the MVP into tasks. Each has a description, dependencies, acceptance criteria, a list of what is out of scope, a risk and a size. The tasks add every check the ADRs name that the repo doesn't have yet. A judge checks that every MVP requirement is covered, and the breakdown runs once more if it isn't, or if a check is missing. See [Quality gates](#quality-gates).
6. **Plan gate.** You see a one-screen summary of the plan, including any task a reviewer would have to interpret. On `approve`, the flow writes the PRD, the ADRs and `plan/tasks.yaml`.

The four gates are the discovery questions, the scope, the architecture and the final plan.

## Graph

```
START → intake → assessBrief ─(gaps)─► askQuestions → clarify (gate) ─┐
                     ▲  │ complete                                     │
                     └──┼──────────────────────────────────────────────┘
                        ▼
               writeRequirements → approveScope (gate) ─(revise)─┐
                     ▲                  │ approve                 │
                     └──────────────────┼─────────────────────────┘
                                        ▼ (fan-out, one per angle)
               proposeOption ‖ proposeOption ‖ proposeOption ◄──(revise)──┐
                                        ▼                                 │
               compareOptions ◄── adjustOption ◄──(adjust)────────────────┤
                      ▼                                                   │
               pickArchitecture (gate) ───────────────────────────────────┘
                      ▼ pick
               writeAdrs → breakdown ◄─┐
                              ▼        │ gaps, conflicts or missing checks, at most 2 rounds
                        checkCoverage ─┘
                              ▼
                        approvePlan (gate) → emit → END
```

| Node | Kind | What it does |
|---|---|---|
| `intake` | Deterministic | Reads the brief file. |
| `assessBrief` | Judge | Asks whether the brief names users, core flows, constraints and success. |
| `askQuestions` | Generative | Writes discovery questions for the gaps. |
| `clarify` | Gate | Shows you the questions. Options: `answered`, which adds your notes to the brief as answers and checks the brief again, or `proceed anyway`, which moves on to requirements. With no notes, the model makes assumptions and lists them. After two rounds, the flow moves on anyway. |
| `writeRequirements` | Generative | Writes numbered, testable requirements, each with a short title, a feature area and a priority of MVP or later. After a revise, it edits the existing list instead of starting over. |
| `approveScope` | Gate | Approve, revise with notes or discard. See [Reviewing scope](#reviewing-scope). |
| `proposeOption` | Generative | Runs three times in parallel, once per angle in `ARCH_ANGLES`: the simplest option, one built to scale and one that buys instead of building. |
| `compareOptions` | Generative | The reviewer model recommends one option. |
| `pickArchitecture` | Gate | Pick an option, revise all three, adjust one or discard. See [Choosing an architecture](#choosing-an-architecture). |
| `adjustOption` | Generative | Rewrites one option from your notes, then the options go back to `compareOptions`. |
| `writeAdrs` | Generative | Writes ADRs for the chosen option. |
| `breakdown` | Generative | Splits the work into tasks with dependencies and acceptance criteria. |
| `checkCoverage` | Judge, deterministic and generative | One judge call asks whether each requirement is covered. Plain code finds tasks that trace to no requirement. A model call then looks for criteria that contradict a requirement, an ADR clause or another task: code can't meet both, so the review would fail the task every round. Last, `gateGaps` finds ADR clauses enforced by a check that neither the repo nor any task adds. Gaps, conflicts and missing checks send the breakdown back once, told that the requirements and ADRs stand; after that, what's left goes to you at the plan gate. |
| `approvePlan` | Gate | Shows the architecture, the ADR titles, task counts by risk and size, the tasks that can start first, any gaps still open and any check no task adds. The full task list is in `plan.md`. Options: `approve`, or `discard`, which ends the run without writing anything. |
| `emit` | Deterministic | Writes the PRD, ADRs and `tasks.yaml`. |

Only MVP requirements reach the architecture, ADR, breakdown and coverage nodes. The PRD lists the others under "Later".

The model call and the gate always sit in separate nodes. When LangGraph resumes after a gate, it re-runs the gate node from its first line, so a model call in the same node would run, and cost, twice.

## Routing

Plain code in `src/nodes/routing.ts` picks every branch. Each edge that isn't listed here is static.

| After | Condition | Goes to | Function |
|---|---|---|---|
| `assessBrief` | The judge calls the brief complete, you chose `proceed anyway`, or two discovery rounds have run | `writeRequirements` | `afterAssess` |
| `assessBrief` | Otherwise | `askQuestions` | `afterAssess` |
| `approveScope` | `approve` | `proposeOption`, once per angle | `afterScope` |
| `approveScope` | `revise` | `writeRequirements` | `afterScope` |
| `approveScope` | `discard` | END, nothing written | `afterScope` |
| `pickArchitecture` | A letter | `writeAdrs` | `afterPick` |
| `pickArchitecture` | `adjust` | `adjustOption` | `afterPick` |
| `pickArchitecture` | `revise` | `proposeOption`, once per angle | `afterPick` |
| `pickArchitecture` | `discard` | END, nothing written | `afterPick` |
| `checkCoverage` | A requirement isn't covered, a task conflicts or a check is missing, and `breakdown` has run fewer than two times | `breakdown` | `afterCoverage` |
| `checkCoverage` | Otherwise | `approvePlan` | `afterCoverage` |
| `approvePlan` | `approve` | `emit` | `afterPlanGate` |
| `approvePlan` | `discard` | END, nothing written | `afterPlanGate` |

## Reviewing scope

The scope gate groups requirements by feature area and shows one line per MVP requirement, such as `R-12 Drag to create a shift`. Requirements marked "later" appear only as a count per area. The full text of every requirement is in `scope.md` in the run folder, and the gate prints its path.

To change the scope, choose `revise` and write notes that name what to change:

```
R-12 later; drop R-30; R-4 mvp; Scheduling: add copy week forward
```

The model applies only those changes. It keeps every other requirement and its ID, and numbers new ones after the highest existing ID. The next gate starts with what changed, for example `Added R-43 · Removed R-30 · Moved to later R-12`.

## Choosing an architecture

The architecture gate shows each option in two lines: a one-sentence pitch, then four facts. The facts are time to first delivery, monthly cost, effort to run and how hard it is to leave the vendors it uses. The full summaries and trade-offs are in `architecture.md`.

- **A letter** picks that option.
- **`revise`** sends your notes to all three proposals and writes them again.
- **`adjust`** rewrites one option. Start the notes with its letter, such as `C: use Postgres row-level security`. Without a letter, it adjusts the recommended option.
- **`discard`** ends the run without writing anything.

The terminal also offers `back` and `pause` at every gate. [The CLI README](../cli/README.md#answering-gates) explains them.

## Output

`flows plan` writes a proposal to `runs/<project>/<run id>/proposed/`. Read it, then copy what you want into the project, or run again with `--write`.

New ADRs follow the [ADR format](../core/README.md#adr-format), dated the day `emit` writes them, with the status `Proposed`. `writeAdrs` asks the model which ADRs in the set relate to each other, and `emit` records each `Related to` link on both ADRs. Accept or change them before you deliver the tasks that link to them.

## Writing tasks that build in one round

The coding agent builds a task from its text alone, and six reviewers check the result against it. Whatever a task leaves open, some reviewer fills in with its own idea, and delivery loops until they agree. `breakdown` asks for these fields to close those gaps:

- **`description`:** what the task delivers, why, and what it trusts or assumes, such as "the repos it scans are the user's own".
- **`acceptanceCriteria`:** one observable behaviour each. A broad scope names what it excludes, and a criterion that rests on one ADR clause cites it.
- **`outOfScope`:** what a reviewer might expect but this task doesn't do, such as work a later task does. The agent declines notes that ask for it, and the verifier rules such findings invalid.

`taskWarnings` in `src/summaries.ts` checks the breakdown without a model. It flags a task with no description or no criteria, a criterion with a word a reviewer must interpret (robust, secure, properly, gracefully and similar), a broad criterion such as "repo-wide" that names no exclusion, a rule over many files that names no lint rule, script or test, such as "No rule sets `outline: none`", a medium or high risk task with nothing out of scope, and a citation of an ADR or clause the plan doesn't have. The plan gate shows the first six, and `plan.md` lists them all, with every task in full.

## Quality gates

A rule a tool can check costs nothing once a check enforces it: delivery runs `delivery.checks` on every task, before any reviewer. A rule left to review costs a round each time an agent breaks it, and a rule over many files with no named check leaves the agent to write its own checker inside a feature task. In repo-dashboard, T-035 spent three rounds on the edge cases of one. So planning treats checks as work:

- **ADR clauses name their check.** `writeAdrs` and `amendAdrs` end each clause a tool can check with `(enforced by <check>)`, such as a lint rule, a dependency rule or a script. A clause only a person can judge has none.
- **Tasks add the missing checks.** The breakdown sees the checks delivery runs and the repo's `package.json` scripts, under CHECKS. It adds each check an ADR names that isn't there, wired into a command delivery already runs, with a criterion that the check fails on a sample violation. `gateGaps` in `src/quality.ts` finds the checks neither the repo nor any task adds. A task adds a check when its text names it, and the repo has one when a script or a file path holds the name.
- **Rules over many files name their check.** "No file under `src/renderer` contains `@font-face`" needs a lint rule, a script or a test that enforces it. `unenforcedRules` flags the ones that don't.
- **Checks read parsed code.** The prompts prefer a linter rule, such as ESLint's `no-restricted-syntax` or a stylelint rule, over a script that scans text. In repo-dashboard, the text scans of T-040 and T-041 took three extra review rounds on comments, strings and other call forms.
- **Old ADRs keep their text.** Delivery never edits an existing ADR's Context, Decision or Consequences, so `adrBodyEdits` flags an amendment criterion that changes an existing ADR's file anywhere but its Status or Relations. T-050 in repo-dashboard spent three rounds on two such criteria.
- **Identifiers say what happens when they go stale.** An id, list position, path or cached value that crosses a process boundary gets an ADR clause or a criterion for the case where what it points at has changed. T-037 and T-038 in repo-dashboard picked worktrees by list position with no such rule, and the review raised it in both.

In a first plan, missing checks send the breakdown back once, then go to the plan gate. In an amendment, `checkAmend` sends a new ADR's missing check, or a new or updated task's rule with no check, back to the tasks draft.

> **Warning:** `--write` writes straight into the artifacts folder and replaces `docs/prd.md`, `plan/tasks.yaml` and any ADR files with the same names.

## Amending a delivered plan

`flows plan --amend <feedback.md>` turns feedback on a delivered app into the next release, written into the existing plan rather than beside it. The graph lives in `src/amend/`:

```
loadPlan → triageFeedback → settle 🙋 → amendRequirements → amendAdrs → amendTasks → numberAndCheck → crossCheck → approveAmend 🙋 → emitAmend
```

1. **Read the plan.** `loadPlan` reads the PRD, `plan/tasks.yaml`, every ADR and the delivery journal. A task the journal shows as merged but `tasks.yaml` doesn't mark gets `status: done`. It also finds the ADRs each merged delivery wrote, from the diff saved in that run's `state.json`.
2. **Triage.** A model splits the feedback into items, maps each to the requirements and tasks it touches, and drafts the questions you need to answer.
3. **Settle.** The first gate shows the items, the questions and the ADRs delivery wrote that are still proposed. Your notes answer the questions. A line such as `ADR-0012: reject, the env var is enough` deprecates that ADR and adds a task to change the code that follows it; `ADR-0013: rework: drop clause 2` asks for a new ADR that supersedes it. Every delivery-born ADR you don't name is accepted, together with every proposed ADR a done task follows.
4. **Draft.** Three model calls draft new, reworded and superseded requirements, new ADRs, and new, updated and dropped tasks, with placeholder ids such as `T-new-1`. The tasks call also maps each feedback item to what answers it.
5. **Number and check.** Code gives each placeholder the next free id, builds the files in memory and checks them: ids that exist, no dependency cycle, done tasks untouched, every new or updated task with criteria and an out-of-scope list, every feedback item answered, file paths that fit the repo, every check a new ADR names added by some task or present in the repo, every rule over many files with a named check, and `checkAdrs`. A path fails when the text treats a missing file as existing, or puts a new test in a folder that holds no tests. The drafts see the repo's file list and its checks, so they rarely guess. A problem goes back to the draft that caused it, at most twice, together with that draft, so the retry changes only what the problem names. Code also adds the other side of any ADR link only one side records, and doesn't count an ADR problem the plan already had.
6. **Cross-check.** Once the checks pass or the rounds run out, a model call looks for new or updated criteria that contradict a requirement, an ADR clause or another todo task. For example, a criterion that no list entry may move during a scan, against a requirement that sorts unloaded repos to the end. The first time, the conflicts go back to the task draft, which settles each by making the task agree with the requirement, clause or task it contradicts: those hold what you decided, so following them picks no side for you. A conflict still there after that goes to the gate.
7. **Approve.** The second gate shows `changes.md`, with any conflicts still to settle first, then the ones the task draft settled. `approve` writes the files and `discard` ends the run. `revise` sends your notes to the requirements, ADR and task drafts in turn, each with its last draft, so each changes only what your notes name.

The files change in place: the PRD gains a section of new requirements and marks superseded ones as `- R-33 (now R-44, ...)`; `tasks.yaml` keeps every untouched task byte for byte; an existing ADR changes only in its Status and Relations sections. A feedback map in `plan/`, named after the feedback file, maps each item to what answers it: `qa/feedback-2026-12-02-design.md` gives `plan/feedback-2026-12-02-design.md`. `--include-follow-ups` adds the minors the journal's reviews left open as feedback items.

## Tests

`test/routing.test.ts` covers the discovery and coverage loops. `test/summaries.test.ts` covers the gate summaries, the scope diff, the `adjust` notes, ADR clauses and `taskWarnings`. `test/quality.test.ts` covers the checks ADR clauses name, `gateGaps` and `unenforcedRules`. `test/amend.test.ts` covers reading the plan, numbering, building the files, the checks, the routing and an offline amend through both gates. Run them with `pnpm test` from the engine root.
