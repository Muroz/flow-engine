---
name: flow-retro
description: Find out why flow-engine delivery runs looped, escalated or cost more than they should, trace each cause to planning, delivery or review, check whether an earlier engine fix already aimed at it, and propose engine fixes with evidence. Use after a batch of `flows deliver` runs, or when the user says a task is looping, stuck, slow or expensive.
---

# Flow retro

Diagnose delivery runs and turn what went wrong into engine fixes. The output is a short list of causes, each with evidence and a proposed fix, for the user to approve. Change nothing and commit nothing until they do.

## 1. Find the runs worth a look

Run from the flow-engine root:

```
pnpm -s flows report --repo <project repo> --since <first run id or date of the batch>
```

The table gives each run's rounds, cost, cost after round 1, tokens, repeated findings, unchecked findings and escalations. "Worth a look" lists the runs to dig into and why. Without `--since` it shows the last 20 runs.

Also look past that list: a run with 2 rounds and a high "after round 1" cost can matter more than a 3-round run whose rounds each fixed a real bug.

## 2. Read each flagged run

For each one:

```
pnpm -s flows report --repo <project repo> --task <T-xxx>
```

This gives cost by stage and the blocking findings each round sent back. Then read, in `runs/<project>/<run id>/`:

- **`review-<n>.md`:** the verdict, each finding's details and verification, "Dropped by verification" and "Conflicts for you to decide".
- **`agent-<n>.json`:** the agent's final reply is in `.result`. Its last JSON block answers each note: `fixed`, `declined`, `already-done` or `blocked`.
- **`state.json`:** `log` (every node, with notes and costs) and `ledger` (each finding sent, declined or escalated, by round).
- **`verify.jsonl` and `usage.jsonl`:** each finding's verifier model and verdict, and each model call's tokens and cost.

A paused run has no `state.json` yet. Read its state from the checkpoint:

```
cd packages/cli && cat > s.tmp.ts <<'EOF'
import { checkpointer } from "./src/runs";
const t = await checkpointer().getTuple({ configurable: { thread_id: "<run id>" } });
const v: any = t?.checkpoint.channel_values;
for (const e of v.log) console.log(e.node, "|", String(e.note ?? "").slice(0, 200));
console.log(JSON.stringify(v.ledger?.map((p: any) => [p.round, p.status, p.title])));
EOF
pnpm -s tsx s.tmp.ts; rm s.tmp.ts
```

## 3. Name each cause

For every round after the first, decide whether it was **work** (it fixed a real problem the task owned) or **waste** (a false finding, a finding that came back unchanged, a criterion nobody could meet, a missing dependency, a decision the engine didn't read). Only waste needs a fix. Say which kind each round was.

Then place each waste cause in one layer:

- **Planning:** a criterion that contradicts an ADR or an engine rule, asks for something already true, names no check for a rule over many files, or leaves an edge case open that a reviewer fills in.
- **Delivery:** the agent prompt, the agent's answers, dependency order, worktree or check handling, routing and escalation.
- **Review:** a reviewer flagging what it can't see, the verifier upholding a false finding or dropping a true one, triage, severity.
- **Environment:** the user's machine, credentials, a flaky test or tool.

Quote the evidence: the run id, the round, the finding's title and the line from the review or agent file that shows the cause.

## 4. Check for an earlier fix

Before proposing anything, search the engine's history for the same cause:

```
git log --oneline -60 | grep -iE "<two or three words from the cause>"
```

Read any match with `git show <sha> --stat` and the relevant hunk. If one exists, say why it didn't cover this case, such as "it only looked at changed files". A cause that keeps returning in new forms needs a structural fix that removes the class, not another special case. Say so when that's the pattern.

## 5. Propose fixes

For each cause give:

- **The fix**, as a behaviour change, with the file it lands in.
- **What it would have saved**, from the report's numbers: rounds and dollars.
- **How to prove it:** the test that fails without it, ideally built from the run's own case.
- **Where it applies:** any model or provider, or only some, such as only the Claude Code agent.

Prefer one general fix over several narrow ones. Report every finding, minor ones included; never drop one to keep the list short.

## 6. Hand over

Lead with the answer: how many rounds were waste, what they cost, and the causes in order of cost. Then the proposals. End by asking which to make. When the user approves, follow the repo's rules: branch first, tests and docs with the change, commit and push only when asked, and no AI attribution anywhere.
