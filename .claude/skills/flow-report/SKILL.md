---
name: flow-report
description: Write a project report on all of a flow-engine project's runs so far, with totals for tasks, rounds, cost and tokens, where the money went, the heaviest tasks and why, trends over time, recurring patterns, the verifier models compared, and insights with recommendations. Use when the user asks how a project's runs went overall, for totals or a summary across all tasks, or for a report to share.
---

# Flow report

A report across every run of one project. It answers: what did the project cost, in money and tokens; where did that go; which tasks were heaviest and why; is it getting better; and what to change. Every number comes from the run folders through the commands below, never from an estimate.

## 1. Gather the numbers

From the flow-engine root:

```
pnpm -s flows report --repo <project repo> --since 0 --json | node .claude/skills/flow-report/aggregate.mjs --top 5
```

`--since 0` takes every run. Use a run id or date instead to cover one period. The script prints: totals, cost by stage, the heaviest tasks with their blocking findings, a line per day, the files and kinds of blocking findings, and the verifier models compared. For more detail on a heavy task:

```
pnpm -s flows report --repo <project repo> --task <T-xxx>
```

Know the data's limits and say them in the report:

- **Tokens:** runs before usage logging have the coding agent's tokens only; review and planning calls from then are in cost but not in tokens. The script counts how many runs that covers.
- **Verifier models:** per-finding verdicts start with `verify.jsonl`; earlier runs have none.
- **Paused runs** have no final state: they show as "paused at <gate>" with no cost.

## 2. Read the heaviest tasks

For each of the top tasks, decide what made it heavy: a large first round (big task, a costly agent), extra rounds that fixed real bugs, or extra rounds that were waste (false or repeated findings, criteria nobody could meet). Read `review-<n>.md` in its run folder when the blocking findings alone don't say. One line per task, with the evidence.

## 3. Find the patterns

Look across runs, not one at a time:

- **Cost shape:** agent compared with review and verification; whether one stage is growing.
- **Loops:** the share of cost after round 1, and how it moved day by day or batch by batch. Tie a change in the trend to an engine change when the dates line up: `git log --since=<date> --oneline` in the engine repo.
- **Hot spots:** files and kinds of findings that keep coming back, such as security around one module, test gaps or one reviewer raising most of the majors.
- **Escalations:** how many, and why. Each one is a human stop.
- **Verifier models:** valid and invalid rates per model and tier, and how often the main verifier agreed with the minor one on the sampled findings. Name any disagreements and say which model looks right.

## 4. Write the report

Lead with a short summary: the totals in one line, whether the project is getting cheaper per task, and the one or two changes that would save the most. Then these sections, in this order:

1. **Totals:** a table of tasks, runs, rounds, cost, tokens and escalations.
2. **Where the money went:** by stage, and planning against delivery.
3. **Heaviest tasks:** a table of the top tasks with cost, rounds and why.
4. **Trend:** per day or per batch, with what changed between them.
5. **Patterns:** the recurring causes and hot spots.
6. **Verifier models:** the comparison, or that there's no data yet.
7. **Recommendations:** each with the saving it would bring, from the numbers above.
8. **Data gaps:** what the report couldn't measure and why.

Use tables for figures compared across three or more items. Round money to cents and tokens to thousands or millions. Follow the user's writing style.

## 5. Hand over

Give the report in the reply. When it's meant for other people, publish it as a page and give the link.
