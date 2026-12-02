# @flows/delivery

The delivery flow takes one planned task from plan to merge gate. It writes a plan, decides whether you need to see it, has an agent write the code, runs your checks and runs the review flow. It loops until the work passes or a stop rule hands it to you.

## How a task moves through it

1. **Plan.** A model reads the task from `plan/tasks.yaml`, its acceptance criteria and the ADRs it links to, and writes a short numbered plan.
2. **Risk.** A judge rates how risky it is to carry out the plan without a person reading it first, looking for things such as data migrations, auth, payments and public API changes. It never rates lower than the risk the planning flow gave the task. A plan above `delivery.autoApproveRisk`, `low` by default, waits for you to approve it.
3. **Implement.** A coding agent writes the code in its own git worktree on branch `flows/<task>`, so your checkout never changes. See [Agents](#agents).
4. **Checks.** Your own commands, such as tests, lint and a build, run against the agent's code. A failure goes back to the agent as a note, and the flow returns to step 3. See [Checks](#checks).
5. **Review.** Once the checks pass, the [review flow](../review/README.md) reads the change. If it asks for fixes, they go back to the agent as notes, and the flow returns to step 3.
6. **Stop rule.** After `delivery.maxAttempts` attempts, 3 by default, or the model spend `delivery.maxCostUsd` sets for the plan's risk, the flow stops and asks you what to do. It also asks when the review wants a person to decide, or when another round can't change the answer. See [When the flow gets stuck](#when-the-flow-gets-stuck).
7. **Walkthrough.** A model writes a plain-language account of the work for someone who hasn't read the code. See [Walkthroughs](#walkthroughs).
8. **Merge gate.** You see the walkthrough, the checks and the review, then choose `merge`, `fix` or `reject`.

## Graph

```
START → makePlan ◄──(revise)──────────────── approvePlan (gate)
           ▼                                    ▲      │ approve
        assessRisk ─(above autoApproveRisk)─────┘      ▼
           └─(otherwise)──────────────────────────► implement ◄───────────────────────────┐
                                                       ▼ (no changes: escalate)           │
                                                   runChecks ─(fail, attempts left)───────┤
                                                       ▼ pass                             │
                                               runReview (subgraph) ─(fix, attempts left)─┤
                                                       │ pass                             │
         escalate (gate) ◄─(escalate, out of attempts, over budget or stuck)              │
           │ retry ───────────────────────────────────────────────────────────────────────┤
           │ accept                                    ▼                                  │
           └─────────────────────────────────► explainWork                                │
                                                       ▼                                  │
                                              approveMerge (gate) ─(fix)──────────────────┘
                                                       ▼ merge or reject
                                                      END
```

The flow has three gates: the plan, only when it is risky; an escalation, only when the flow is stuck; and the merge. `revise`, `retry` and `fix` can bring you back to a gate. Each gate fits on one screen and links to a file with the full text.

| Node | Kind | What it does |
|---|---|---|
| `makePlan` | Generative | Writes a short plan from the task, its acceptance criteria and its ADRs. After a `revise`, it rewrites the plan from your notes. |
| `assessRisk` | Judge | Rates the plan low, medium or high. It never rates below the risk that planning gave the task. |
| `approvePlan` | Gate | Shows you the numbered steps and the acceptance criteria when the risk is above `delivery.autoApproveRisk`, a criterion needs a command the agent can't run, or the task names a path that doesn't fit the repo. Options: `approve`, `revise` with notes, or `reject`. |
| `implement` | Agent | Writes the code. See [Agents](#agents). When the agent changes nothing, the flow skips checks and review and goes to the escalate gate. Offline runs skip that test, since the mock agent replays a fixed diff. |
| `runChecks` | Deterministic | Runs `delivery.checks` in the worktree, in order, and records each command's result and time. It stops at the first failure, and the failure's output becomes a note for the next attempt. |
| `runReview` | Subgraph | Runs the review flow on the diff and the task, and maps back only the verdict, findings and report. Each finding becomes a note for the next attempt, with the reviewer's reason. |
| `escalate` | Gate | See [When the flow gets stuck](#when-the-flow-gets-stuck). |
| `explainWork` | Generative | Writes `walkthrough.md`, a plain-language account of the work. See [Walkthroughs](#walkthroughs). |
| `approveMerge` | Gate | Shows the walkthrough's summary, each check's result, the review verdict and the open review comments, numbered. Options: `merge`, `fix` or `reject`. `merge` sets the task's `status` to `done` in `plan/tasks.yaml`, commits the worktree on `flows/<task>`, fast-forwards the base to it, then removes the worktree and deletes the branch. When the base moved on during the run, the branch merges it in first and `delivery.checks` run again on the result, so the base only moves to code that passed. A conflict, a failed check or uncommitted changes in your checkout of the base stop the merge; the worktree and branch stay so you can fix it there and merge the branch yourself. `reject` keeps them too. See [Fixing comments before you merge](#fixing-comments-before-you-merge). |

## Routing

Plain code in `src/nodes/routing.ts` picks every branch. "Attempts left" means `attempts` is below `delivery.maxAttempts`. "Under budget" means the spend since the last `retry` or `fix` is below the limit `delivery.maxCostUsd` sets for the plan's risk, or that limit is 0. Each edge that isn't listed here is static.

| After | Condition | Goes to | Function |
|---|---|---|---|
| `assessRisk` | The plan's risk is at or below `delivery.autoApproveRisk`. The scale runs `none`, `low`, `medium`, `high`, and the judge never rates `none`, so `autoApproveRisk: none` shows you every plan | `implement` | `afterRisk` |
| `assessRisk` | Otherwise | `approvePlan` | `afterRisk` |
| `approvePlan` | `approve` | `implement` | `afterPlanGate` |
| `approvePlan` | `revise` | `makePlan` | `afterPlanGate` |
| `approvePlan` | `reject` | END | `afterPlanGate` |
| `implement` | The diff is empty, in an online run | `escalate` | `afterImplement` |
| `implement` | Otherwise | `runChecks` | `afterImplement` |
| `runChecks` | Every check passed | `runReview` | `afterChecks` |
| `runChecks` | A check failed, with attempts left and under budget | `implement` | `afterChecks` |
| `runChecks` | A check failed, otherwise | `escalate` | `afterChecks` |
| `runReview` | `pass` | `explainWork` | `afterReview` |
| `runReview` | `fix`, with attempts left and under budget, when another round can change the answer | `implement` | `afterReview` |
| `runReview` | `escalate`, or `fix` out of attempts, over budget or stuck | `escalate` | `afterReview` |
| `escalate` | `retry` | `implement` | `afterEscalate` |
| `escalate` | `accept` | `explainWork` | `afterEscalate` |
| `escalate` | `abort` | END | `afterEscalate` |
| `approveMerge` | `fix` | `implement` | `afterMerge` |
| `approveMerge` | `merge` or `reject` | END | `afterMerge` |

## Rounds and what you see

A round is one pass through `implement`, `runChecks` and `runReview`. While a round runs, the CLI prints each step as it finishes:

- **implement:** the round and attempt number, such as `round 2, attempt 2/3`, then one line per note the agent is addressing. While the agent works, one line per tool it uses, such as `Edit src/app/page.tsx` or `Bash pnpm test`.
- **checks:** one line per command, such as `✓ pnpm lint (4.1s)`, `✗ pnpm test (3.2s)` or `· pnpm build (not run)`.
- **review:** each specialist's result and cost, then the findings it kept.

`delivery.maxAttempts`, 3 by default, limits the rounds before the flow asks you. A `retry` or `fix` grants `delivery.retryAttempts` more, 1 by default, by raising the limit. The count keeps going, so after a `fix` at attempt 3 with `retryAttempts: 2`, the next line reads `attempt 4/5`.

## Checks

Checks are the commands that prove the code works before any model reviews it. The engine has no checks of its own: you list them under `delivery.checks` in `.flows.yaml`, as you would in CI.

```yaml
delivery:
  checks:
    - pnpm lint
    - pnpm test
    - pnpm build
```

After each attempt, `runChecks` does this:

- **Where:** it runs each command through the shell in the agent's worktree, so the checks test the agent's code. The `diff-file` agent applies its diff in the same kind of worktree, so its checks test the diff too. When it can't make a worktree, for example because `--repo` isn't the root of a git repository, its checks run in the repo as it is, and the implement line says so.
- **Order:** it runs the commands in the order you list them, each with a ten-minute limit. Exit code 0 passes. The first failure stops the run, and the commands after it show as `not run`. Put the fastest checks first.
- **On failure:** the last 2,000 characters of the failed command's output become a note for the agent's next attempt, and the round counts toward `delivery.maxAttempts`. The review doesn't run, so no model money goes on code that fails its own checks.
- **On success:** the review runs.
- **Files the checks write:** a test report, screenshots or any other file a check leaves in the worktree, outside `.gitignore`, stays out of the change. `runChecks` lists the new untracked paths in the worktree's own git folder and logs them; the diff, the review and the merge commit leave them out, and they don't stop the worktree's removal after the merge. The agent's own files are staged before the checks run, so only the checks can have made these.

When the flow runs out of attempts, the escalate gate shows the failed command and the last six lines of its output. The merge gate shows each check's result.

The Claude Code agent may run exactly these commands in Bash, and nothing else, so it can run the tests itself before it finishes. `delivery.agentTools` widens that list.

With no checks listed, the step counts as passed and the review runs on its own. Offline runs skip checks, since the mock agent writes no code.

## Agent notes and declines

Each failed check or kept review finding becomes a note for the next attempt. When the verifier found that a reviewer's own fix would break a rule, the note ends with the verifier's fix instead. In a follow-up round, the agent's prompt says to fix each note's whole class rather than only the case it names, to add a test that fails without each fix, and to change nothing the notes don't call for. When a note contradicts an ADR, a project standard, an acceptance criterion or an earlier round's request, the agent leaves it alone, and when the code already does what a note asks, it changes nothing for it. It ends its reply with a JSON block that answers every note as `fixed`, `declined`, `already-done` or `blocked`, with a file and line or a reason. Delivery reads its decisions from that block, so prose such as "no change was needed" can't hide a decline. It still reads `Declined:` and `Blocked:` lines, such as `Declined: Move the client under src/lib — ADR-0007 puts it in src/db`, and the block wins where both answer a note. Delivery records each decline and already-done answer, and the next review and the escalate gate show it, so a person decides instead of the agent and the reviewer going back and forth.

## Cost

Each review round calls up to six specialists, so the review is most of a run's model cost. Three things keep it down:

- **Generated files stay out.** Review and walkthroughs skip lockfiles, build output, source maps and snapshots. `DEFAULT_REVIEW_IGNORE` in `packages/core/src/config.ts` lists them, and `review.ignore` adds your own patterns. The review's first progress line names the files it skipped.
- **The docs reviewer reads less.** It sees doc files in full, but only the code hunks that add a comment.
- **A cost limit stops the loop.** When a run's model spend reaches its limit, the flow stops and asks you. `delivery.maxCostUsd` sets the limit for each plan risk: $10 for low, $15 for medium and $25 for high by default. A `retry` or `fix` starts the count again.

The Claude Code agent runs on your Claude plan. Its transcript reports a list price, which the implement line shows, but the run's model cost leaves it out.

## When the flow gets stuck

The escalate gate opens when the agent changes nothing, the flow runs out of attempts, it hits the cost limit, or a reviewer wants a person to look. A `fix` verdict also comes here, with attempts left, when another round can't change the answer:

- **Blocked:** the agent reported work it couldn't do because a command was denied.
- **Unchanged:** the agent changed nothing since the last review.
- **Declined:** a blocking finding matches one the agent already declined. The agent gave its reason and the reviewer raised it again, so only you can settle it. Titles match when at least half their words are shared, since reviewers reword them between rounds.
- **Recurring:** a blocking finding came back with nothing it rests on changed: the review sent it last round and the files it cites haven't changed since, or it sent it in each of the two rounds before. This doesn't depend on the agent saying it declined.

It shows:

- why it stopped, including the spend when it hit the cost limit, or the agent's last message when it changed nothing
- one line per review round so far, such as `round 2: fix: 2 major/blocker finding(s)`
- the last check failure, if checks failed
- every open finding, blocking ones first, each with its file, line and the reviewer's reason

The full review report for the last round is linked from the gate. Options:

- **`retry`** grants `delivery.retryAttempts` more attempts and starts the cost count again. Notes you add go to the agent. After a stuck round, a retry without a note that settles the finding runs one round and comes back.
- **`accept`** takes the work as it is and moves on to the walkthrough and the merge gate. The gate leaves it out when the agent changed nothing.
- **`abort`** ends the run, after you confirm.

## Fixing comments before you merge

When the review passes with minor comments, or you accept work with open findings, the merge gate numbers them. `fix` sends them back for `delivery.retryAttempts` more attempts, then the work goes through checks, review and the walkthrough again before you see the merge gate. When the fix changed nothing but code comments, the flow keeps the walkthrough it already wrote.

Your notes pick what goes back:

- No notes: every open comment.
- Numbers, such as `1,3`: those comments. Add text after a colon, such as `1,3: also rename the helper`, to send it too.
- Text alone: only your text.

## Agents

`delivery.agent` in `.flows.yaml` picks who writes the code.

- **`diff-file`**, the default, replays the diff from `--diff-file` (or `git diff --base...--head`) on every attempt. It applies the diff in a git worktree on branch `flows/<task>`, reset to the branch's last commit first, so checks and `merge` act on the change. A diff that doesn't apply to the base sends the run to the escalate gate with git's reason. The sample flow and the tests use it, and `--offline` always does, without a worktree.

  > **Warning:** each `diff-file` attempt discards uncommitted changes in the task's worktree. Don't switch a task from `claude-code` to `diff-file` while the agent's work there is uncommitted.

- **`claude-code`** runs Claude Code headless in a git worktree on branch `flows/<task>`. The code is in `src/agents/claude-code.ts`, and [docs/wiring.md](../../docs/wiring.md#3-coding-agent) explains how to turn it on.

With `claude-code`, each attempt's prompt holds the task with its description and out-of-scope list, the plan, the ADRs by clause, the conventions and the notes from the last failed checks or review. It tells the agent never to edit an existing ADR's decision: to change one, it writes a new ADR from `templates/adr.md` that amends the clause, and you approve it at the merge gate. The prompt also lists the project's `standards` files and tells the agent to read them first, lists the journal's follow-ups for the tasks this one depends on, and tells the agent not to cite plan task ids in code or comments, since the docs review flags each one. In a follow-up round, it tells the agent to fix only those notes and leave the rest alone. `agentPrompt` in `src/nodes/implement.ts` builds the prompt.

Files git doesn't track, such as `.env`, don't reach a new worktree. List them under `delivery.copyToWorktree`, and delivery copies them in so the checks can use them. The agent may use `Read`, `Edit`, `Write`, `Glob` and `Grep`, and may run exactly your check commands in Bash. A `claude-code/<model>` value in `models.implementer` picks its model. Otherwise it uses `claudeCode.model`, which defaults to `opus`. If the agent exits with an error, the flow logs it and carries on, and checks and review decide what happens next.

## Walkthroughs

Before the merge gate, `explainWork` explains the work for someone who hasn't read the code. It uses the `planner` model and the prompt in `prompts/delivery/walkthrough.md`. Each walkthrough has five sections:

1. **In short:** what you can do now that you couldn't before.
2. **How it works:** the steps in order, with every term explained. When parts talk to each other, it adds a [Mermaid](https://mermaid.js.org) diagram.
3. **What changed:** a table of files and their jobs.
4. **How to try it:** steps you can follow to see it working.
5. **Worth knowing:** shortcuts, limits, unfixed review findings and follow-up work.

The merge gate shows the "In short" and "How it works" sections, with each diagram replaced by a pointer to the full text in `walkthrough.md`.

After a later round, `explainWork` compares the worktree with the one the last walkthrough explained. When nothing but code comments changed, it keeps that walkthrough and logs `kept the last walkthrough`, since comments don't change what the code does.

Walkthroughs help you follow the work. They are not project documentation, so they stay under `runs/` and never go into the project repo.

On `merge`, once the base holds the work, the flow adds the walkthrough's summary and a link to `runs/<project>/journal.md`. Read that one file to follow the whole project, task by task. Offline runs skip the journal.

Each entry lists the follow-ups the merge leaves open: the minor findings from the last review, and every finding the agent declined or the flow left for you that no later round raised again, with the agent's reason. The agent for a task that depends on this one sees them in its prompt, and fixes one when its change touches that code and the fix is small. `flows plan --amend --include-follow-ups` turns them into feedback items.

To write a walkthrough outside a delivery run, for example for work you merged earlier, use `flows explain`:

```bash
pnpm flows explain --repo /path/to/project --task T-003
```

It explains the changes in the task's worktree when one exists. A merged task has none, so give it the task's commit range, such as `--base <commit>^ --head <commit>`. Otherwise it explains the diff you give it with `--diff-file`, or the commits on `--head` that aren't on `--base`, which default to `HEAD` and `main`. It also reuses the plan and review from the task's latest delivery run that used real models, skipping `--offline` runs.

## Writing rules

`prompts/_writing.md` holds the writing rules: Orwell's six rules and the main points of Google's developer documentation style guide. Three places use them:

- **`explainWork` and `flows explain`:** every walkthrough follows them.
- **The Claude Code agent:** its prompt tells it to follow them in any docs or comments it writes, and to leave out comments that restate the code.
- **The `docs` reviewer:** it checks docs and comments in each diff against them. See [the review flow](../review/README.md#specialists).

## Run output

Each run writes to `runs/<project>/<run id>/` in the engine:

- `state.json` holds the final state, including the log.
- `review-<round>.md` holds each round's review report.
- `agent-<round>.json` holds Claude Code's final result for each round, and `agent-<round>.jsonl` every event it streamed. A failed agent run writes `agent-<round>.log` instead.
- `review.md` holds the last review report.
- `walkthrough.md` holds the plain-language walkthrough.

`runs/<project>/journal.md` lists every merged task.

## Tests

`test/routing.test.ts` covers every conditional edge, the cost limit and how `fix` picks comments. `test/worktree.test.ts` runs the worktree helpers against a throwaway git repo and covers how agent steps print. `test/walkthrough.test.ts` covers how the gate picks the walkthrough's summary. Run them with `pnpm test` from the engine root.
