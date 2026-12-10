# @flows/dashboard-plugin

The repo dashboard's flow-engine plugin. It shows each engine project's tasks, open runs, recent deliveries, style experiment and doctor findings in [Repo Dashboard](https://github.com/Muroz/repo-dashboard), through plugin protocol version 1. Its views only read: they call no model, write nothing and, with `tasks.store: github`, read the task cache the last `flows` command left instead of calling GitHub. Its actions run the engine: Deliver a task, whose gates you answer in the dashboard, Run the checks, Set up flows for a repo the engine doesn't know yet, and Run doctor fixes.

## Adding it to the dashboard

1. Run `pnpm install` in the engine root. The plugin runs on the engine's own `tsx` and needs `node` on your `PATH`.
2. In the dashboard, open Settings, Add plugin, and pick this folder, `packages/dashboard-plugin`. The review screen shows what it declares.
3. Enable it. Every repo gets its card slot and page. A repo without a `.flows.yaml` shows Flows not set up, with Set up flows and Run doctor fixes in place of the other jobs.

The dashboard disables the plugin whenever its files change, such as after a `git pull` of the engine, until you review it again in Settings.

## What it shows

| Where | View | What |
|---|---|---|
| Repo card | `card` | One badge: a run waiting at a gate first, then one running, then tasks in review, then tasks ready, and "All N tasks done" last, or "Flows not set up" for a repo without a `.flows.yaml`. Open goes to the page. |
| Repo page | `repo` | Task counts; open runs with what each gate asks, its spend and age, and the `flows resume` command for each; open tasks by state; the last 10 deliveries; the style experiment, when `experiments.enabled`; and the doctor's blocking and weakening findings with their fixes. |

The card skips the git calls the page makes, since the dashboard asks for it on every Refresh. The page loads only when you open it (`statusOnRefresh: false`).

## Jobs

| Action | Where | What it runs |
|---|---|---|
| `deliver` | Card and page | `flows deliver --task <task> --run-id <job id>`, with `--finish merge` or `pr` when you pick one and `--claude-code` unless the setting is on. The job id is the run's id, so `flows runs` and the terminal see the same run. |
| `checks` | A choice inside `doctor` | `flows doctor --run-checks`: the repo's checks on its base in a scratch worktree, taking turns with deliveries' checks. A status holds two actions at most, so the page offers it through Run doctor fixes. |
| `setup` | Card and page of a repo without a `.flows.yaml` | Drafts a `.flows.yaml` the way `flows doctor --fix config` does and waits at a decision that shows it. Write saves exactly that draft at the repo root; Skip writes nothing. It is the `sample` action that `plugin-check` runs. |
| `doctor` | Page of every repo | Lists the fixes `flows doctor --fix` can make in the repo, plus Run the checks on a repo with a `.flows.yaml`, and waits for you to pick one. See [Doctor fixes](#doctor-fixes). |

`deliver` and `checks` refuse a repo without a `.flows.yaml`.

## Doctor fixes

Run doctor fixes logs every doctor finding, then waits at a decision named `pick-fix` with one choice for each fix the findings call for:

| Choice | Offered when | What it drafts |
|---|---|---|
| Set up flows | The repo has no `.flows.yaml`. It is then the only fix, since the others read the config. | A `.flows.yaml`, as `flows doctor --fix config` does. |
| Add config keys | A finding names `--fix config`, such as no checks or a missing base. | The keys the doctor would add to `.flows.yaml`. |
| Draft standards | The repo has no standards. | `docs/flow/standards/conventions.md`, each convention `Status: Proposed`, and its entry under `standards` in `.flows.yaml`. Calls a model. |
| Convert ADRs | Some ADRs aren't in the engine's format. | Each such ADR in the template. ADRs the engine wrote earlier need no model call; others do. |
| Move docs under docs/flow | Engine documents sit outside `docs/flow/`. | The moves, and the links they rewrite. |

The pick's text says which fixes may call a model, and whether the calls go to Claude Code or to the models in `.flows.yaml`. Your pick starts a worker that drafts the fix without writing, then waits at `apply-fix`, which shows the files it would change and as much of their new text as fits. Write applies exactly that draft. It refuses, and writes nothing, when a file it would change has changed since the draft. Skip at either decision ends the job with nothing written. Nothing is ever committed: review the change with `git diff`.

A delivery stops at each gate without input. The plugin turns the gate into a decision: its id is the gate's name, `reject`, `abort` and `discard` ask you to confirm, `revise`, `adjust` and `resolve` need notes, and `back` and `pause` stay in the terminal. Your answer runs `flows resume <run> --answer <choice> [--notes <text>]`, which carries the run on to its next gate or its end. Status reports each job's open gate in `openDecisions`, so the dashboard can answer it after a restart.

`events` reads the run's own `events.jsonl`. Engine event n becomes protocol event 2n, and a node line such as `✓ delivery.implement` adds a progress event at 2n + 1, so the numbers stay the same across calls and resumes. A job whose processes are gone, with no final event and no gate waiting for an answer, ends as failed with its output's last lines.

`cancel` sends SIGTERM to the job's process group and ends the job as cancelled. A cancelled delivery keeps its worktree and branch, drops out of `flows runs`, and `flows resume <run>` still picks it up.

Each job keeps `job.json` and the command's output in `runs/dashboard-jobs/<job id>/` in the engine. `message` always refuses: the jobs take no typed replies.

Runs you start in the terminal stay there: the page lists them with the `flows resume` command for each. `FLOWS_DASHBOARD_OFFLINE=1` makes deliveries run with `--offline`, for trying the plugin without model calls.

## Files

| File | What it does |
|---|---|
| `dashboard-plugin.json` | The manifest: everything `describe` prints, plus the command. `describe` prints it without `command`, so it is the one copy. |
| `bin/flows-dashboard` | The command the dashboard runs. It starts `src/plugin.ts` on the engine's `tsx`. |
| `src/plugin.ts` | Reads the verb and options. For `status` it loads the project's tasks, runs, deliveries, experiment and doctor report through the engine's own functions and prints the view; the job verbs go to `src/jobs.ts`. |
| `src/jobs.ts` | Starts, follows, answers and cancels jobs, and turns the engine's events into the protocol's. Tested in `test/jobs.test.ts`. |
| `src/doctor.ts` | Lists the doctor's fixes for a repo, drafts one without writing and applies a draft. Tested in `test/doctor.test.ts`. |
| `src/views.ts` | Turns that data into protocol primitives. Pure functions, tested in `test/plugin.test.ts`. |
| `protocol/` | `plugin-check` and the schemas, copied from repo-dashboard at a pinned commit (see `protocol/PINNED.md`). The tests run the plugin through it. |
