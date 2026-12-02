# Project skills

The engine ships two Claude Code skills in `.claude/skills/`. Both read the run folders under `runs/<project>/` through `flows report`, so they cost nothing beyond the Claude Code session that runs them.

| Skill | Use it when | What you get |
|---|---|---|
| [`flow-retro`](#flow-retro) | A batch of deliveries looped, escalated or cost more than it should, or one task is stuck, slow or expensive. | Each cause of the waste, traced to planning, delivery or review, with evidence and a proposed engine fix. |
| [`flow-report`](#flow-report) | You want to know how a whole project's runs went, or need a summary to share. | A report with totals, where the money went, the heaviest tasks, the trend, patterns, the verifier models and recommendations. |

## Invoking a skill

The skills are project skills: Claude Code loads them in any session you start in the engine's root folder. To use one:

1. Start Claude Code in the engine folder:

   ```bash
   cd /path/to/flow-engine
   claude
   ```

2. Call the skill by name, such as `/flow-retro`, or ask in plain words, such as "why did T-056 loop?" or "how did this project's runs go?". Claude Code picks the skill from its description.
3. Name the project's repo, or the folder you pass as `--repo`, if the session doesn't know it yet. For `flow-retro`, also name the batch: its first run id or date.

Both skills run `pnpm -s flows report`, so the engine's dependencies must be installed.

## flow-retro

`flow-retro` finds out why delivery runs looped, escalated or cost more than they should. It places each cause in planning, delivery, review or the environment, checks whether an earlier engine change already aimed at it, and proposes a fix with evidence. It changes nothing and commits nothing until you approve a fix.

### Steps

1. **Find the runs worth a look.** It runs `flows report` for the batch:

   ```bash
   pnpm -s flows report --repo /path/to/project --since <first run id or date of the batch>
   ```

   It starts from the report's "Worth a look" list, then looks past it: a run with two rounds and a high cost after round 1 can matter more than a three-round run whose rounds each fixed a real bug.

2. **Read each flagged run.** It runs `flows report --task <id>` for the cost by stage and each round's blocking findings, then reads these files in the run folder:
   - `review-<n>.md`: the verdict, each finding's details and verification, "Dropped by verification" and "Conflicts for you to decide".
   - `agent-<n>.json`: the agent's final reply, in `result`, whose last JSON block answers each note as `fixed`, `declined`, `already-done` or `blocked`.
   - `state.json`: `log`, every node with its note and cost, and `ledger`, each finding sent, declined or escalated, by round.
   - `verify.jsonl` and `usage.jsonl`: each finding's verifier model and verdict, and each model call's tokens and cost.

   A paused run has no `state.json` yet, so the skill reads the log and ledger from `runs/checkpoints.db` with a short script in `packages/cli`.

3. **Name each cause.** It calls every round after the first either work, which fixed a real problem the task owned, or waste: a false finding, a finding that came back unchanged, a criterion nobody could meet, a missing dependency or a decision the engine didn't read. It places each waste cause in one layer:
   - **Planning:** a criterion that contradicts an ADR or an engine rule, asks for something already true, names no check for a rule over many files, or leaves an edge case open.
   - **Delivery:** the agent prompt, the agent's answers, dependency order, worktree or check handling, routing and escalation.
   - **Review:** a reviewer flagging what it can't see, the verifier upholding a false finding or dropping a true one, triage and severity.
   - **Environment:** your machine, credentials, or a flaky test or tool.

   Each cause quotes the run id, the round, the finding's title and the line that shows it.

4. **Check for an earlier fix.** It searches the engine's history for the same cause, with `git log --oneline -60 | grep -iE "<words from the cause>"`, and reads any match with `git show <sha> --stat`. When one exists, it says why that fix didn't cover this case. A cause that keeps returning in new forms gets a structural fix rather than another special case.

5. **Propose fixes.** For each cause: the fix as a change in behaviour and the file it lands in, what it would have saved in rounds and dollars, the test that fails without it, and whether it applies to any model or only some. It prefers one general fix over several narrow ones, and reports minor causes too.

6. **Hand over.** The reply leads with how many rounds were waste and what they cost, lists the causes in order of cost, gives the proposals and asks which to make.

### Reply

The reply comes in this order:

1. The answer: rounds that were waste, their cost and the causes by cost.
2. One entry per cause: the layer, the evidence and any earlier fix that missed it.
3. One proposal per cause: the fix, the saving, the test and where it applies.
4. A question: which fixes to make.

## flow-report

`flow-report` writes a report across every run of one project. It answers what the project cost in money and tokens, where that went, which tasks were heaviest and why, whether it is getting better and what to change. Every number comes from the run folders, never from an estimate.

### Steps

1. **Gather the numbers.** It pipes every run's report into the aggregation script:

   ```bash
   pnpm -s flows report --repo /path/to/project --since 0 --json | node .claude/skills/flow-report/aggregate.mjs --top 5
   ```

   `--since 0` takes every run; a run id or date covers one period instead. For more detail on a heavy task, it runs `flows report --task <id>`.

2. **Read the heaviest tasks.** For each top task, it decides what made it heavy: a large first round, extra rounds that fixed real bugs, or extra rounds that were waste. It reads `review-<n>.md` in the run folder when the blocking findings alone don't say.
3. **Find the patterns.** It looks across runs at the cost shape, the share of cost after round 1 over time, files and kinds of findings that keep returning, escalations and the verifier models' verdicts. When a change in the trend lines up with an engine change, it names the change from `git log --since=<date> --oneline`.
4. **Write the report.** See [Report](#report).
5. **Hand over.** It gives the report in the reply, and publishes it as a page when it is meant for other people.

The skill states the data's limits in the report: runs from before usage logging have only the agent's tokens, runs from before `verify.jsonl` have no per-finding verdicts, and paused runs have no cost yet.

### aggregate.mjs

`.claude/skills/flow-report/aggregate.mjs` reads the output of `flows report --json` on standard input, `{ "deliveries": [...], "planning": [...] }`, and prints the counted figures a report needs as Markdown. `--top <n>` sets how many of the heaviest tasks it lists; the default is 5. It needs nothing but Node.

It prints these sections:

| Section | What it holds |
|---|---|
| `## Totals` | Delivery runs, tasks and merges, and the tasks that needed more than one run. The cost of deliveries and of plan and amend runs. Rounds per run and the share of delivery cost spent after round 1. Merged tasks counted by the rounds they took: one, two and three or more. Escalations, blocking findings sent more than once and findings the verifier couldn't check. Tokens, with how many runs have only the agent's tokens or none. |
| `## Where the money went` | Delivery cost by stage, each with its share, then the four most costly planning and amend nodes. |
| `## Heaviest <n> tasks` | The `n` most costly tasks: cost, rounds, runs, cost after round 1 and cost by stage, then up to four of their blocking findings and any sent more than once. |
| `## By day` | One line per day: runs, cost, cost per run, rounds per run, the share after round 1 and escalations. |
| `## Blocking findings` | How many were sent back, by severity, and the six files cited most. With `verify.jsonl`, the kept findings by reviewer. |
| `## Verifier models` | One line per model and tier: findings checked and how many were valid, invalid, a conflict or unchecked, with the main verifier's agreement on sampled findings and up to five disagreements. Without `verify.jsonl`, a line that says so. |

This sample, trimmed, comes from one project's 59 delivery runs:

```bash
pnpm -s flows report --repo /path/to/project --since 0 --json | node .claude/skills/flow-report/aggregate.mjs --top 3
```

```
## Totals
- Delivery runs: 59 for 57 tasks; 57 merged; 2 task(s) needed more than one run (T-004 x2, T-036 x2).
- Cost: $450.40 in all: deliveries $436.65, planning and amends $13.74 over 5 run(s).
- Loops: 151 rounds, 2.56 per run; $185.00 (42%) of delivery cost was spent after round 1.
- Merged tasks by rounds: 1 round 12, 2 rounds 25, 3 or more 20.
- Escalations: 25; blocking findings sent more than once: 7; findings the verifier couldn't check: 37.
- Tokens: 362.9M recorded. 57 run(s) have the agent's tokens only (before usage logging). 2 run(s) have none.

## Where the money went
- plan: $3.14 (1%)
- agent: $195.38 (45%)
- reviewers: $148.96 (34%)
- verifier: $73.26 (17%)
- walkthrough: $15.91 (4%)
- Planning, biggest nodes: amend.tasks $7.28, amend.adrs $2.43, amend.crossCheck $1.60, amend.requirements $0.88.

## Heaviest 3 tasks
- T-033: $30.31, 5 round(s) over 1 run(s), $16.97 after round 1. plan $0.06, agent $16.57, reviewers $9.04, verifier $4.28, walkthrough $0.37.
  - [major] Fail the layout check on any box change over 0.5px, as the criterion states (e2e/layoutShift.ts)
  - [major] Compare entry boxes against a baseline, not only the previous sample (e2e/layoutShift.ts)
  - sent more than once: Fail the layout check on any box change over 0.5px, as the criterion states
- T-025: $20.17, 2 round(s) over 1 run(s), $7.98 after round 1. plan $0.07, agent $11.14, reviewers $6.61, verifier $2.01, walkthrough $0.34.
  - [blocker] Close the URL-scoped settings a hostile repo can use during a fetch (src/main/git/runGit.ts)
- T-026: ...

## By day
- 2026-11-30: 23 run(s), $198.61, $8.64 per run, 2.74 rounds per run, 38% after round 1, 9 escalation(s)
- 2026-12-01: 14 run(s), $129.47, $9.25 per run, 2.36 rounds per run, 44% after round 1, 6 escalation(s)
- 2026-12-02: 12 run(s), $57.37, $4.78 per run, 1.75 rounds per run, 28% after round 1, 3 escalation(s)

## Blocking findings
- 170 sent back: 29 blocker, 141 major.
- Files cited most: e2e/readonly-offline.spec.ts (15), src/main/git/runGit.ts (11), src/main/persistence/notesStore.ts (9), ...

## Verifier models
- No verify.jsonl yet: runs before per-finding logging.
```

### Report

The report leads with a short summary: the totals in one line, whether the project is getting cheaper per task, and the one or two changes that would save the most. Then come these sections, in this order:

1. **Totals:** a table of tasks, runs, rounds, cost, tokens and escalations.
2. **Where the money went:** by stage, and planning compared with delivery.
3. **Heaviest tasks:** a table of the top tasks with cost, rounds and why.
4. **Trend:** per day or per batch, with what changed between them.
5. **Patterns:** the recurring causes and hot spots.
6. **Verifier models:** the comparison, or that there is no data yet.
7. **Recommendations:** each with the saving it would bring.
8. **Data gaps:** what the report couldn't measure and why.

Money is rounded to cents and tokens to thousands or millions.
