/**
 * The repo dashboard's flow-engine plugin, protocol version 1.
 *
 * - `describe`, and `status --view card|repo --repo <realpath>`: the engine's
 *   own data, read through the functions behind `flows tasks`, `flows runs`,
 *   `flows report` and `flows doctor`. They never call a model and never write.
 * - `run deliver|checks|setup|doctor --repo <realpath> [--input <json>]`, `events`,
 *   `answer` and `cancel`: jobs, in `jobs.ts`. `deliver` runs `flows deliver`
 *   and stops at each gate for your answer; `checks` runs
 *   `flows doctor --run-checks`; `setup` drafts a `.flows.yaml` for a repo
 *   without one and writes it once you approve; `doctor` drafts one of the
 *   doctor's fixes and writes it once you approve. The card shows on every
 *   repo, with Set up flows on the ones without a `.flows.yaml`. Jobs take no typed replies, so `message`
 *   always refuses.
 *
 * With `tasks.store: github` the views show the task cache the last `flows`
 * command left, and never call GitHub.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_ROOT, RUNS_ROOT, experimentsOf, loadConfig, loadTasks, planPathGaps, readyTasks, repoFiles } from "@flows/core";
import { diagnose, inFlight, openReviews, taskBoard } from "@flows/delivery";
import { openRuns, runSummary } from "@flows/cli/src/runs";
import { loadRows } from "@flows/cli/src/report";
import { loadExperiments, summarizeExperiments } from "@flows/cli/src/experiment";
import { cardStatus, notSetUpCard, repoStatus, type Status } from "./views";
import { allJobs, answerJob, cancelJob, isSetUp, JOB_ID, jobEvents, jobName, openDecision, openJob, startChecks, startDelivery, startDoctor, startSetup, work } from "./jobs";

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
/** Settings come from the dashboard as JSON (protocol: "Reading settings values"). */
const settings = (() => {
  try {
    return JSON.parse(process.env.DASHBOARD_PLUGIN_SETTINGS ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
})();
// Every model runs on Claude Code unless you choose the models in .flows.yaml.
const claudeCode = settings["api-models"] !== true;

/** A job named on the command line, or a refusal the app shows as an error card. */
function jobArg() {
  const id = opt("job") ?? opt("thread");
  if (!id || !JOB_ID.test(id)) fail(`Give a job id with --job, not ${id ?? "nothing"}.`);
  const job = openJob(id);
  if (!job) fail(`No job ${id}: this plugin didn't start it.`);
  return job;
}

try {
  switch (verb) {
    case "describe": {
      // The manifest is the one copy of what the plugin declares.
      const { command: _command, ...describe } = JSON.parse(readFileSync(MANIFEST, "utf8"));
      await out(describe);
      break;
    }
    case "status":
      await out(status());
      break;
    case "run": {
      const action = rest[0];
      const repo = opt("repo");
      if (!repo) fail(`${action} runs on one repo: give --repo.`);
      const input = JSON.parse(opt("input") ?? "{}") as { task?: string; finish?: string };
      if (action !== "setup" && action !== "doctor" && !isSetUp(repo)) fail(`${repo} has no .flows.yaml yet. Use Set up flows first.`);
      const job =
        action === "deliver" ? startDelivery(repo, input, claudeCode) : action === "checks" ? startChecks(repo) : action === "setup"
              ? startSetup(repo)
              : action === "doctor"
                ? startDoctor(repo, claudeCode)
                : fail(`Unknown action ${action}. Actions: deliver, checks, setup, doctor.`);
      await out({ protocolVersion: 1, jobId: job.jobId });
      break;
    }
    case "events": {
      const job = jobArg();
      const after = Number(opt("after") ?? "0");
      if (!Number.isInteger(after) || after < 0) fail(`--after takes a whole number, not ${opt("after")}.`);
      const events = jobEvents(job, after, jobName(job));
      await new Promise<void>((done) => process.stdout.write(events.map((e) => `${JSON.stringify(e)}\n`).join(""), () => done()));
      break;
    }
    case "answer": {
      const job = jobArg();
      const decision = opt("decision");
      const choice = opt("choice");
      if (!decision || !choice) fail("answer needs --decision and --choice.");
      answerJob(job, decision, choice, opt("notes"));
      await out({ protocolVersion: 1 });
      break;
    }
    case "cancel":
      await out({ protocolVersion: 1, state: cancelJob(jobArg()) });
      break;
    case "message":
      fail("This plugin's jobs take no typed replies. Answer a gate with its buttons.");
      break;
    case "_work":
      // Internal: the detached half of a checks or doctor job.
      await work(rest[0] ?? "");
      break;
    default:
      fail("usage: flows-dashboard describe | status --view <card|repo> --repo <dir> | run <deliver|checks|setup|doctor> --repo <dir> [--input <json>] | events --job <id> --after <seq> | answer --job <id> --decision <id> --choice <x> [--notes <text>] | cancel --job <id>");
  }
} catch (e: any) {
  fail(String(e?.message ?? e).split("\n")[0]!);
}
process.exit(0);

function status(): Status {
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
  // Gates of the jobs the dashboard started, so it can answer them after a restart.
  const openDecisions = allJobs()
    .filter((j) => j.repo === repo)
    .flatMap((j) => {
      const decision = openDecision(j);
      return decision ? [{ jobId: j.jobId, decision }] : [];
    });

  if (view === "card" && !isSetUp(repo)) return { ...notSetUpCard(), ...(openDecisions.length ? { openDecisions } : {}) };
  if (view === "card") {
    // The card runs on every Refresh, so it skips the git calls the repo page makes.
    return { ...cardStatus(taskBoard({ tasks, store: config.tasks.store ?? "file", inReview, ready }), runs), ...(openDecisions.length ? { openDecisions } : {}) };
  }

  const board = taskBoard({
    tasks,
    store: config.tasks.store ?? "file",
    inReview,
    ready,
    running: inFlight(config.project, tasks, base),
    pathGaps: planPathGaps(tasks, repoFiles(config.repoDir)),
  });
  const projectRuns = join(RUNS_ROOT, config.project);
  const exp = experimentsOf(config);
  return {
    ...repoStatus({
      board,
      runs,
      deliveries: loadRows(projectRuns, { last: 10 }),
      ...(exp.enabled ? { experiment: summarizeExperiments(loadExperiments(projectRuns), exp.styles, exp.minTasks) } : {}),
      findings: diagnose(config, base).findings,
      repoArg: repo,
      setUp: isSetUp(repo),
    }),
    ...(openDecisions.length ? { openDecisions } : {}),
  };
}
