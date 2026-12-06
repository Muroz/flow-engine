/**
 * The repo dashboard's flow-engine plugin, protocol version 0: `describe`
 * and `status --view card|repo --repo <realpath>`. It reads the engine's
 * own data through the engine's functions, the same ones `flows tasks`,
 * `flows runs`, `flows report` and `flows doctor` print with `--json`.
 *
 * It never calls a model and never writes. With `tasks.store: github` it
 * shows the task cache the last `flows` command left, and never calls GitHub.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_ROOT, experimentsOf, loadConfig, loadTasks, planPathGaps, readyTasks, repoFiles } from "@flows/core";
import { diagnose, inFlight, openReviews, taskBoard } from "@flows/delivery";
import { openRuns, runSummary } from "@flows/cli/src/runs";
import { loadRows } from "@flows/cli/src/report";
import { loadExperiments, summarizeExperiments } from "@flows/cli/src/experiment";
import { cardStatus, repoStatus } from "./views";

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard-plugin.json");

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function out(value: unknown): Promise<void> {
  // Exit only once stdout has taken it all, or a pipe cuts the JSON.
  return new Promise((done) => process.stdout.write(`${JSON.stringify(value)}\n`, () => done()));
}

const [verb, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (verb === "describe") {
  // The manifest is the one copy of what the plugin declares.
  const { command: _command, ...describe } = JSON.parse(readFileSync(MANIFEST, "utf8"));
  await out(describe);
  process.exit(0);
}
if (verb !== "status") fail(`usage: flows-dashboard describe | status --view <card|repo> --repo <dir>`);

const view = opt("view");
const repo = opt("repo");
if (!repo) fail("status needs --repo: both views are for one repo.");
if (view !== "card" && view !== "repo") fail(`Unknown view ${view}. Views: card, repo.`);

const config = loadConfig(repo);
const tasks = loadTasks(config);
const done = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
const runs = openRuns(config.project).map(runSummary);
const base = config.delivery.base ?? "main";
const inReview = new Map(openReviews(config.project, tasks).map((r) => [r.taskId, r.url]));
const ready = new Set(readyTasks(tasks, done).map((t) => t.id));

if (view === "card") {
  // The card runs on every Refresh, so it skips the git calls the repo page makes.
  await out(cardStatus(taskBoard({ tasks, store: config.tasks.store ?? "file", inReview, ready }), runs));
  process.exit(0);
}

const board = taskBoard({
  tasks,
  store: config.tasks.store ?? "file",
  inReview,
  ready,
  running: inFlight(config.project, tasks, base),
  pathGaps: planPathGaps(tasks, repoFiles(config.repoDir)),
});
const projectRuns = join(ENGINE_ROOT, "runs", config.project);
const exp = experimentsOf(config);
await out(
  repoStatus({
    board,
    runs,
    deliveries: loadRows(projectRuns, { last: 10 }),
    ...(exp.enabled ? { experiment: summarizeExperiments(loadExperiments(projectRuns), exp.styles, exp.minTasks) } : {}),
    findings: diagnose(config, base).findings,
    repoArg: repo,
  }),
);
process.exit(0);
