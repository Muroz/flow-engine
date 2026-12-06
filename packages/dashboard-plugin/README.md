# @flows/dashboard-plugin

The repo dashboard's flow-engine plugin. It shows each engine project's tasks, open runs, recent deliveries, style experiment and doctor findings in [Repo Dashboard](https://github.com/Muroz/repo-dashboard), through plugin protocol version 0. It reads only: it calls no model, writes nothing and, with `tasks.store: github`, reads the task cache the last `flows` command left instead of calling GitHub.

## Adding it to the dashboard

1. Run `pnpm install` in the engine root. The plugin runs on the engine's own `tsx` and needs `node` on your `PATH`.
2. In the dashboard, open Settings, Add plugin, and pick this folder, `packages/dashboard-plugin`. The review screen shows what it declares.
3. Enable it. Repos with a `.flows.yaml` get its card slot and page.

## What it shows

| Where | View | What |
|---|---|---|
| Repo card | `card` | One badge: a run waiting at a gate first, then one running, then tasks in review, then tasks ready, and "All N tasks done" last. Open goes to the page. |
| Repo page | `repo` | Task counts; open runs with what each gate asks, its spend and age, and the `flows resume` command for each; open tasks by state; the last 10 deliveries; the style experiment, when `experiments.enabled`; and the doctor's blocking and weakening findings with their fixes. |

The card skips the git calls the page makes, since the dashboard asks for it on every Refresh. The page loads only when you open it (`statusOnRefresh: false`).

Until the dashboard can answer gates (protocol phases 2 and 3), you answer them in the terminal with the command the page shows, or with `flows resume <run> --answer <choice>`.

## Files

| File | What it does |
|---|---|
| `dashboard-plugin.json` | The manifest: everything `describe` prints, plus the command. `describe` prints it without `command`, so it is the one copy. |
| `bin/flows-dashboard` | The command the dashboard runs. It starts `src/plugin.ts` on the engine's `tsx`. |
| `src/plugin.ts` | Reads the verb and options, loads the project's tasks, runs, deliveries, experiment and doctor report through the engine's own functions, and prints the view. |
| `src/views.ts` | Turns that data into protocol primitives. Pure functions, tested in `test/plugin.test.ts`. |
| `protocol/` | `plugin-check` and the schemas, copied from repo-dashboard at a pinned commit (see `protocol/PINNED.md`). The tests run the plugin through it. |
