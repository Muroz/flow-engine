# Changelog

What changed in the engine, newest first. Each entry ends with its commit.

## 2026-12-20

- Every task the engine writes, in planning, in the amend and when shaping `flows deliver --describe`, has its title and description in ASD-STE100 Simplified Technical English and each acceptance criterion as one EARS requirement with its check in brackets. The rules live in `prompts/_task-style.md`. Style experiments stay available but are no longer needed to pick a style.
- The agent, Claude Code model calls and the checks run under hard CPU limits: `nice -n 10` in their own process group, a watchdog that kills the group when its CPU averaged over 2 minutes passes half the machine, and the end of everything a process left running in its group when it exits. The time limits now stop the whole group, not only its first process. See "Your machine's CPU" in the README.
- The coding agent, the planner, the amend and every reviewer get one hardware safety rule, from `prompts/_hardware.md`: never load or stress the machine, and test load, timing and other hardware conditions by emulating them with fake timers, injected delays or controllable mocks. Planning won't write a criterion that asks for real load or repeated full-suite runs, the agent declines one, and reviewers don't raise one. A style experiment's agent on repo-dashboard's T-149 wrote a CPU load script to reproduce a flaky test "with the CPU loaded", as the task asked, and drove the machine's load average past 170.

## 2026-12-10

- `pnpm test` runs the tests with `FLOWS_RUNS_DIR` set to a temporary folder, which it removes afterwards. The tests had left an empty `runs/flows-doctor-*` folder for each checks lock they took, 76 in all, and a `runs/dashboard-jobs` folder for each job they started.
- The dashboard plugin's page has Run doctor fixes, on every repo. It lists the fixes `flows doctor --fix` can make there and waits for you to pick one: Set up flows on a repo without a `.flows.yaml`, otherwise Add config keys, Draft standards, Convert ADRs or Move docs under docs/flow, as the doctor's findings call for. It drafts the fix, shows the draft at a second decision and writes it only on Write, and only if the files it would change haven't changed since. The pick says which fixes may call a model. Run the checks moved inside it as a choice, since a page holds two actions at most. The plugin is version 0.4.0, so the dashboard asks you to review it again.

## 2026-12-09

- The dashboard plugin's card shows on every repo. A repo without a `.flows.yaml` shows Flows not set up and a Set up flows job, which drafts the config the way `flows doctor --fix config` does and writes it only after you approve the draft. Deliver a task and Run the checks refuse such a repo. A job's summary no longer starts with "done,".
- The repo dashboard's plugin speaks protocol version 1. A repo's card and page get Deliver a task, which runs `flows deliver` for the task you name and waits at each gate for your answer in the dashboard, and the page gets Run the checks, `flows doctor --run-checks` as a job. Cancel stops a job's whole process group; a cancelled delivery keeps its worktree and branch, and `flows resume` still picks it up. Every model runs on Claude Code unless you turn on the plugin's "Use the models in .flows.yaml" setting.
- `flows deliver --run-id <id>` names a new run.
- `flows doctor --run-checks` removes its scratch worktree when it is stopped with SIGTERM or SIGINT, not only when the checks finish.
- ADRs keep their metadata in YAML front matter, as MADR's ADR-0013 lays it out: `status` and `date`, then the engine's `applies-to` and `relations`, so other tools can sort and query them. The body keeps only `# <title>`, Context, Decision and Consequences; the number lives in the file name. The engine still reads ADRs with a `Date:` line and Status and Relations sections, and `flows doctor` flags them. To upgrade a repo, run `flows doctor --fix adrs` and then again with `--write`; it moves the metadata without a model call. A status with extra words, such as "Accepted on 2026-11-20", keeps only its first word.

## 2026-12-08

- When input runs out at a gate, the run pauses there instead of failing with `No more input: the gate needs an answer.`, and `flows resume` picks it up. T-138's plan gate crashed this way when its run started with no input.
- When the merge gate merges a newer base into a task's branch, its checks on the result take the project's checks lock and run a failed check once more, as a round's checks do. A failure now names the check and its last lines. In repo-dashboard, T-126, T-133 and T-134 failed at merge while other runs' checks ran, and each passed when run again alone.

## 2026-12-07

- The amend's cross-check gives each call in full only the ADRs its tasks reach, plus the ones the amendment writes, and the rest by title. In repo-dashboard's plugin amend, twelve calls carried all 58 ADRs each and cost $8.62.
- A resolve at the amend gate also edits the tasks your notes name and the tasks that cite a requirement or ADR the conflicts or your notes name. In the plugin amend, T-125 needed two more resolve rounds because resolve couldn't see it.
- The agent answers `declined`, not `fixed`, when it keeps its own approach against a note. When it declines every blocking note of a round, the run goes to the escalate gate once the checks pass, without another review.
- The amend no longer drafts tasks that only add relation lines to ADRs, which it writes itself on approval, and its checks flag one that does. T-120 found its four "Amended by" lines already there.
- The verifier treats a finding against a change an acceptance criterion asks for as invalid, not as a conflict for you to decide.
- A style experiment whose quality judge fails, such as on a usage limit, still writes the delivery's metrics, marked invalid when the agent hit the limit.
- A shadow delivery skips the context check and never shapes its task, and a shadow whose task was reshaped counts as invalid. T-140's Given/When/Then shadow was shaped into another task and failed it.

## 2026-12-06

- `packages/dashboard-plugin` is the repo dashboard's flow-engine plugin: a card badge and a repo page with tasks, open runs and their gates, recent deliveries, the style experiment and doctor findings. Read-only, protocol version 0, checked by a pinned copy of the dashboard's `plugin-check`.
- `flows runs --json` lists open runs with their task, state and what their gate asks, for the repo dashboard's plugin. A run marked running whose process is gone shows as `stopped`.
- `flows resume <run> --answer <choice> [--notes <text>]` answers the waiting gate without a prompt and pauses at the next.
- Each gated run writes `events.jsonl` in its run folder: its progress lines, each gate it waits at, and its outcome, numbered on across resumes.
- Style experiments, off unless `experiments.enabled`: `flows experiment` delivers a task again in each writing style (as written, ASD-STE100, EARS, Given/When/Then) from the commit its live delivery started from, without merging, and measures loops, cost, results, code quality and time. `flows report --experiment` compares the styles task by task and names a leader only after `experiments.minTasks` tasks.
- `flows tasks --json` prints the task board as one object, for the repo dashboard's flow-engine plugin.
- The engine keeps its documents under `docs/flow/`: the PRD, ADRs, task list, brief, feedback and drafted standards. `flows doctor --fix layout` moves an existing repo's documents there with `git mv` and rewrites references to them. Feedback maps are named `<feedback>.map.md`.
- Steps get in full only the ADRs they need: the ones a task cites or names, and the ones whose new `Applies to:` globs match the files in play. The rest go by title. The verifier no longer gets every ADR on each call, and a task citing none no longer gets them all.
- `delivery.finish: pr`, or `--finish pr`, ends a task with a pushed branch and a pull request instead of a merge. The task is done once the pull request merges and `flows tasks --sync` sees it.
- `tasks.store: github` keeps each task as a GitHub issue instead of in a task list in the repo. `flows tasks --publish` sends a proposed task list to the issues.
- Failing checks go to the escalate gate when the agent reported a blocked note or declined the failure, instead of running more rounds.
- A failing check runs once more; a pass on the rerun goes on and is listed as a flaky check in the journal. `delivery.rerunChecks: false` turns it off.
- The plan and amend cross-check also reports a store, channel, API or component no task connects to the running app.
- A round stopped by the usage limit uses no attempt, and the escalate gate says to retry once it resets.
- A fix after a merge that didn't land sends only the merge unless you pick comments.
- Resolving amend conflicts matches task ids by number, so ids from before a renumbering still match.
- A retry at the escalate gate merges in a base that moved on, as a fix at the merge gate does.

## 2026-12-05

- An amend keeps task statuses set and tasks added while it ran, instead of writing back the task list it read at the start.
- A review no longer stops when a finding cites a folder.
- A task's diff is measured from the commit its branch shares with the base, so tasks merged while it waits no longer show as deleted in its review.
- The agent is denied git on its own and through any package runner, and its prompt says why: the merge gate brings the base in.
- Runs of the same project take turns running their checks, through a lock in `runs/<project>/checks.lock`, so one suite's load can't fail another's timing test. `delivery.checksLock: false` turns it off.
- The amend's cross-check reads six tasks per call, in parallel, so it finds every conflict in one pass instead of one per revise.
- The amend approve gate offers `resolve` when conflicts are left: one call applies your choice to just the requirements, ADR clauses and tasks they name, and checks only those tasks again.
- A fix round drafts again only the task batches a problem names, and an empty task draft sends its problems back to the task step, not the ADRs.
- Amend mode drafts tasks four feedback items at a time, each batch seeing the tasks before it. A whole amendment's tasks in one reply ran past the output limit, and the plugin amend came back with no tasks three times. A reply cut off like that now says so in the log. Claude Code calls allow 64k output tokens per reply.
- Shaping sees the checks and the agent's commands, and writes a criterion about a command passing only for one of those. A repo rule with no runnable check becomes a criterion about the change itself.
- An ad hoc task starts at low risk, so a small one can pass the plan gate; the drafted risk and the judge may still raise it.
- `flows doctor --run-checks` runs the checks once on the base in a scratch worktree and blocks on one that already fails.
- `flows report` counts shaping as its own stage instead of "other".
- Ad hoc task ids default to `^A-\d{3}$`, apart from the planner's `T-` ids.
- The agent's default allow-list makes each check a prefix rule, so it can run one test file, and the doctor takes a repo's `lint:*` and `format:check` scripts as checks. It also flags a repo with no commits and uncommitted work in the checkout.

## 2026-12-04

- `flows doctor` says what a repo needs before the engine can work in it: what blocks delivery, what weakens review and what is only information, each with its fix. `--fix config` writes `.flows.yaml` from the checks the repo's manifests suggest, running a watch-mode test script once instead. `--fix standards` drafts the conventions the code keeps as `Proposed`, which bind reviewers only once accepted. `--fix adrs` rewrites ADRs in other formats into the engine's template.
- `flows deliver --describe "<request>"` and `--issue <n>` deliver work no plan holds. `--id` names the task; without it, a random id comes from `tasks.idPattern`. An issue gets a comment when work starts and when it merges.
- A task the judge finds short of context is shaped before planning: a model reads the code, judges feasibility, asks up to two rounds of questions with recommended answers, and drafts the criteria. `--shape` forces it.
- Document paths are configurable with `paths.adrs`, `paths.prd` and `paths.tasks`. A repo the engine didn't plan gets them under `.flows/`, or keeps an ADR folder another tool made. ADRs from adr-tools, MADR and free-form notes are read too.
- Planning prompts carry a map of the repo, and amend's task drafting can read the code.
- `delivery.base` sets the branch delivery uses when `--base` doesn't.

## 2026-12-03

- `flows tasks` lists pairs of tasks in flight or ready that change the same files, and `flows deliver` warns when the task shares a file with one in flight. A task's files are the paths its text names, plus, in flight, what its worktree changed.
- A `fix` at the merge gate merges in a base that moved on before the round, so one round settles comments and conflicts together.
- The review after a merge gate `fix` that merged the base in reads only the agent's resolution and edits. A round after one that sent nothing back is scoped to what changed since, like any later round.
- The agent rereads each comment it added or changed and checks every claim against the code before it replies.

## 2026-12-02

- A merge at the merge gate that doesn't land, such as one that conflicts with a base that moved on, no longer ends the run as `merged`. The gate opens again with the reason: merge again after fixing it in the worktree, or choose `fix` to have the agent resolve the conflict markers.
- An amend revise reads the feedback file again. Items added since triage join the plan, the feedback map and the check that every item has an answer; an unchanged file costs no model call.
- The amend path check counts a path a task names in plain prose, not only in backticks, as one the task creates. (ba97235)
- `flows runs` works without `--repo`; it used to fail on files in the runs folder such as `checkpoints.db`.
- `proceed anyway` at the planning clarify gate goes straight to the requirements instead of asking the judge again.
- An approved amendment's final `changes.md` keeps the conflicts to settle and the ones sent back to the task draft.
- Notes you give when approving a delivery plan reach the agent as instructions in every round, and round 1 no longer calls itself a follow-up round.
- Planning keeps tasks at size S or M: the breakdown and amend prompts split a task that would be L, with any new test harness in its own task first. A first plan warns about an L task at the plan gate, and an amendment sends one back to be split.
- The verifier's prompt names the other files it sees as changed or not, since it can now be shown unchanged files a finding names.
- `models.verifierMinor` checks the findings a reviewer rated minor or nit, so a cheaper model can take the findings that never block a merge. `review.verifierShadowRate` also sends a sample of them to the main verifier and records both verdicts. (6e1c312)
- Every model call lands in the run's `usage.jsonl` with its node, model, tokens, cost and time, and each finding's verifier model, tier and verdict lands in `verify.jsonl`. (6e1c312)
- `flows report` shows tokens, cost by stage and the verifier models compared, and gains `--task` for one task's rounds and `--json` with plan and amend costs. (6e1c312)
- The agent keeps a test that ordinary input still works when a fix rejects more input. (6e1c312)
- Two Claude Code skills: `flow-retro` traces loops to their cause and to any earlier fix, and `flow-report` writes a report across a project's runs. (6e1c312)

## 2026-12-01

- The verifier can read and search the whole worktree. Claude Code gets Read, Grep and Glob on it, and an OpenRouter model gets three tools of the same kind through function calling, confined to the folder. (a1a5db8)
- The agent ends a follow-up round with a JSON answer for each note: `fixed`, `declined`, `already-done` or `blocked`. (a1a5db8)
- A blocking finding that comes back when nothing it rests on changed goes to the escalate gate. (a1a5db8)
- `flows report` shows each delivery run's rounds, cost after round 1, findings sent more than once, unchecked findings and escalations, and lists the runs worth a look. (a1a5db8)
- The verifier also reads an unchanged file a finding names by its path, such as `package.json`. (bc56e9a)
- The agent declines a note the code already meets and cites the line, so a re-raised note stops after one round. (bc56e9a)
- An amend names its feedback map after the feedback file, so two amends on one day no longer overwrite each other's map. (a68c49d)
- The unenforced-rule check no longer flags "each" after a fixed list of named files. (a68c49d)
- The amend's first gate asks about an ADR a delivery wrote only while that ADR is still proposed. (bdfdecf)
- `deliver` refuses a task whose dependency never started; the plan or the journal must say the dependency is done. (fe14b23)
- An amendment criterion that rewrites an existing ADR's body goes back to the task draft, since delivery never edits an old ADR's body. (fe14b23)
- The planning prompts prefer a linter rule on parsed code over a script that scans text. (fe14b23)
- An amend retry or revise keeps the last draft and changes only what the problems and notes name. (a8403f0)
- The amend's conflict check sends conflicts back to the task draft once; only those left reach the gate. (a8403f0)
- The unenforced-rule check skips one-off migrations and what a test scenario shows after a step. (395a6e4)
- ADR clauses name the check that enforces them, the breakdown adds any check the repo lacks, and planning loops once on gaps. (ab1728f)
- Files the checks write stay out of the diff and the commit, declined findings join the journal's follow-ups, and an agent sees what its task's dependencies left open. (ab1728f)

## 2026-11-30

- Planning looks for acceptance criteria that contradict a requirement, an ADR clause or another task: `checkCoverage` in a first plan and a new `crossCheck` step in amend mode. (fac2fe9)
- When the base branch moved on during a run, the merge brings the newer base into the task branch and runs the checks again before the fast-forward. (ee95732)
- A fix verdict goes to the escalate gate when a blocking finding matches one the agent declined, or when the agent changed nothing since the last review. (400894f)
- Delivery checks the paths a task names against the base branch and opens the plan gate for a path that doesn't fit. `flows tasks` lists such paths and exits 1. (400894f)
- A drafted task keeps only the ids in `adrRefs`, `requirementIds` and `dependsOn`. (1e27799)
- `flows plan --amend <feedback>` turns feedback on a delivered plan into changes to the requirements, ADRs and tasks. (c5482c2)
- Tasks have a status: `todo`, `done` or `dropped`. A merge marks its task done, `deliver` refuses a done or dropped task, and `flows tasks --sync` marks done what the journal shows as merged. (c5482c2)
- When the verifier can't see the code a finding rests on, it gets one more call with up to four of the files it asked for. (05101fc)
- `delivery.maxCostUsd` takes a limit per plan risk, by default $10 for low, $15 for medium and $25 for high. (05101fc)
- The review report gives each kept finding's anchor and the verifier's evidence. (af8c09d)
- An ADR the diff itself adds no longer puts a finding in the task's scope. (af8c09d)
- Agent notes, review summaries and journal follow-ups label each finding with the reviewer that raised it. (6ef0d44)
- The verifier checks up to five findings on one file in a single call, and sees the cited file's changed tests for a tests finding. (dcdeb39)
- `models.reviewers` gives one specialist its own model, and an `@effort` suffix on a `claude-code/` model goes to `claude --effort`. (dcdeb39)
- The spec reviewer runs in every later round, and the walkthrough lists the checks the run used. (dcdeb39)

## 2026-11-29

- The verifier sees the list of changed files and can answer "unseen"; such a finding goes on unchecked instead of being dropped. (f4a6452)
- Later review rounds run only the reviewers the round's changes need, on the files the round changed. (f4a6452)
- The triage table splits misleading comments (`docs`, minor) from wording (`wording`, nit). (f4a6452)
- Duplicate findings match on word stems with filler words left out. (f4a6452)
- The agent re-runs every check after its last edit. (f4a6452)
- The report shows how sure the judge is of each severity. (f4a6452)
- A `retry` or `fix` raises the attempt limit instead of rewinding the count. (f4a6452)

## 2026-11-28

- `delivery.afterMerge` runs commands such as `pnpm install` in the repo after a merge lands. (aebc2ae)
- The cost limit counts the coding agent at list price, and its default rises from $5 to $10. (0e8e72a)
- The verifier sees the writing rules the docs reviewer uses. (0e8e72a)
- Before it replies, the agent names the test behind each criterion and checks its code against the ADR clauses. (0e8e72a)
- Minor findings left at a pass go under the task's journal entry as follow-ups. (0e8e72a)
- The agent's prompt lists the commands it may run; a `Blocked:` line sends a fix verdict to the escalate gate with the denied commands. (9d3abf0)
- A criterion that needs a command the agent can't run opens the plan gate. (9d3abf0)
- The verifier names what ties each valid finding to the task; a finding tied to nothing is minor at most. (dcf1955)
- Fix notes carry the reviewer's whole suggestion, and the agent may decline a note marked beyond the task. (dcf1955)
- A merge removes the task's worktree and deletes `flows/<task>`. (d1eb1c3)

## 2026-11-15

- After the first round, review runs only the specialists the round needs; `review.laterRounds: all` restores every specialist. (3b09b44)
- Every reviewer reports a whole class of bad input in one finding, and the agent fixes the whole class with a test. (3b09b44)
- ADRs follow one template with numbered clauses, so a later ADR can amend one clause. `flows adrs` checks the format. (7261282)
- The agent writes an amending ADR instead of editing an existing ADR's decision. (7261282)
- Tasks gain a description and an `outOfScope` list. (7261282)
- A note at the escalate or merge gate carries the open items it decides. (90eb439)

## 2026-11-05

- The verifier judges the problem a finding names, not its suggested fix. (c3477e8)
- The judge names each finding's kind, and a triage table sets the severity. `review.categories` changes the table, and findings no kind fits go to `runs/<project>/triage-gaps.md`. (c3477e8)
- Rewrite the root README with a lexicon, and trim the package READMEs. (f9cf577, 8307987)

## 2026-11-04

- The judge sees only the lines near each finding. (a40f523)
- `bin/flows` runs the CLI so the shell alias keeps review's exit code 2. (52ca26a)
- OpenRouter calls that fail with a rate limit, a server error or a 402 for the in-flight budget wait and retry, up to three times. (991d095)
- A live review confirmed the Jev client against TypeSafe's API, so the README drops that known limit. (981db73)
- The `diff-file` agent replays its diff in the task's worktree. (7ac315f)
- The escalate gate routes on your choice, not the attempt count. (9a94bd6)
- The merge gate shows the walkthrough's "How it works" section. (5a4ea3f)
- Correct and fill in the READMEs, the configuration and wiring guides and the flow design guide. (b78b8b5, 79204a2, 684b9e1, 8d8e1b3, 203d970, 3ea8090)

## 2026-10-13

- `merge` commits the work on `flows/<task>` and fast-forwards the base to it. (c889128)
- `deliver` refuses a run while a dependency's work isn't in the base, and a round with no changes goes to the escalate gate. (c889128)

## 2026-10-09

- A verify step checks every finding against the whole file, the ADRs, the standards, the criteria and earlier rounds. `models.verifier` picks its model. (edd498a)
- Delivery keeps a ledger of findings sent, declined and escalated, and later rounds see it. (edd498a)
- `delivery.copyToWorktree` copies untracked files such as `.env` into the agent's worktree. (71681c3)
- Review skips generated files, and `review.ignore` adds patterns. (68d3f7a)
- `delivery.maxCostUsd` and `delivery.retryAttempts` bound a run's cost and retries. (68d3f7a)
- The CLI streams the agent's tool calls, each check's result and the review's findings. (68d3f7a)
- `standards` lists project rules files for the agent and the reviewers. (68d3f7a)
- ADRs carry a status and relations, and `flows adrs` checks the links. (68d3f7a)
- `claudeCode.model` picks the local Claude Code model. (68d3f7a)

## 2026-10-07

- Planning gates show short summaries, link to the full text and offer `back` and `pause`. Runs are saved to `runs/checkpoints.db`, and `flows resume` and `flows runs` pick them up. (f1deca1)
- An empty line is never an answer; `discard`, `reject` and `abort` ask to confirm. (f1deca1)
- Delivery writes `walkthrough.md` before the merge gate, a merge adds the task to `runs/<project>/journal.md`, and `flows explain` writes a walkthrough on request. (f9df3aa)
- A new `docs` reviewer checks docs and comments against shared writing rules. (f9df3aa)

## 2026-09-30

- A model ID of `claude-code/<model>` runs that role on the local `claude` CLI, and `--claude-code` moves every role there. (31b8f6a)
- Jev's severity comes from its probabilities, not its score. (b9dfba8)
- Under `judge.engine: auto`, a project with `openrouter.provider.only` uses the LLM judge, not Jev. (bee1a27)

## 2026-09-29

- Document every package, the configuration and the wiring steps. (f4cf623)
- The engine requires Node 20.12, the first release with `process.loadEnvFile`. (483eeff)
- `delivery.agent: claude-code` runs Claude Code as the delivery agent in a worktree per task. (6e55aaf)
- The CLI resolves relative paths against the folder you ran it from. (6e55aaf)
- The default models move to current OpenRouter slugs. (0ed19bc)
- First release: planning, delivery and review graphs, all runnable offline. (c02b8bf)
