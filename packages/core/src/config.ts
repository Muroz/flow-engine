import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import YAML from "yaml";
import { DEFAULT_CATEGORIES, parseCategories, type CategoryTable } from "./categories";
import type { Risk, Severity } from "./types";

/**
 * Per-project configuration, read from `.flows.yaml`.
 *
 * It lives next to the project's artifacts: inside the project repo for your
 * own projects, or in a shadow workspace you own for client repos that
 * shouldn't carry your planning files.
 */
export type ProjectConfig = {
  project: string;
  /** Absolute path of the code checkout the flows act on. */
  repoDir: string;
  /** Absolute path the document paths below are relative to: the repo, unless `artifacts:` moves them. */
  artifactsDir: string;
  /** Where each planning document lives, relative to `artifactsDir`. See `resolvePaths`. */
  paths: DocPaths;
  /** How ad hoc tasks are named. */
  /**
   * `idPattern` for ad hoc ids. `store` says where tasks live: `file`, the
   * task list in the repo, or `github`, one issue per task in the repo's
   * GitHub remote, labelled `flows:task`.
   */
  tasks: { idPattern: string; store?: "file" | "github" };

  models: {
    default: string;
    planner?: string;
    implementer?: string;
    /** Use a different vendor than the implementer so the checker isn't grading its own work. */
    reviewer?: string;
    /** Only used when the judge engine is "llm". */
    judge?: string;
    /** Checks each review finding against the code, the ADRs, the standards and earlier rounds. Falls back to `judge`. */
    verifier?: string;
    /**
     * Checks the findings a reviewer rated minor or nit, which never block a
     * merge, in place of `verifier`. A cheaper model fits, such as
     * `claude-code/sonnet`. Falls back to `verifier`.
     */
    verifierMinor?: string;
    /**
     * A model for one review specialist, by id, in place of `reviewer`. Use
     * it to put a specialist that rarely finds anything on a cheaper model,
     * such as `architecture: claude-code/opus@low`.
     */
    reviewers?: Record<string, string>;
  };

  /**
   * Passed straight to OpenRouter as `provider`. Use it to honour a client's
   * AI policy, e.g. { data_collection: "deny", only: ["anthropic"] }.
   */
  openrouterProvider?: Record<string, unknown>;

  /** "jev" = TypeSafe Jev, "llm" = structured LLM call, "auto" = Jev if a key is set. */
  judgeEngine: "auto" | "jev" | "llm";

  review: {
    reviewers: string[];
    /** Findings the judge is less sure about than this are dropped as noise… */
    minConfidence: number;
    /** …unless they're at least this severe, in which case a human looks. */
    escalateAtSeverity: Severity;
    /** Severities that never reach you, whatever the confidence. */
    dropSeverities: Severity[];
    /** Files left out of every review and walkthrough. Added to DEFAULT_REVIEW_IGNORE. */
    ignore: string[];
    /** The triage table: each kind of problem and its severity. DEFAULT_CATEGORIES with the project's changes merged in. */
    categories: CategoryTable;
    /**
     * Which reviewers run after the first round. "changed": those whose area
     * the round's changes touch, plus those with a finding from the last
     * round. "all": every reviewer, every round.
     */
    laterRounds: "changed" | "all";
    /**
     * With `models.verifierMinor` set, the share of minor findings that
     * `verifier` also checks, from 0 to 1, so the two can be compared. The
     * minor model's verdict still decides. Each finding is picked by its
     * title and file, so a rerun picks the same ones.
     */
    verifierShadowRate: number;
  };

  delivery: {
    /** Stop rule for the implement → check → review loop. */
    maxAttempts: number;
    /** Plans at or below this risk skip the human plan gate. */
    autoApproveRisk: "none" | "low" | "medium";
    /** Shell commands run after each implementation attempt, in the agent's worktree when there is one. */
    checks: string[];
    /** The branch delivery starts from and merges into, when `--base` doesn't name one. Defaults to main. */
    base?: string;
    /** Runs of the same project take turns running their checks, so one suite's load can't fail another's timing test. On unless set to false. */
    checksLock?: boolean;
    /** With false, a failing check counts at once instead of running a second time. */
    rerunChecks?: boolean;
    /**
     * How the merge gate finishes a task: `merge` fast-forwards the base, `pr`
     * pushes the branch and opens a pull request. `flows deliver --finish`
     * overrides it for one run.
     */
    finish?: "merge" | "pr";
    /** Comment on a task's issue when work starts and when it merges. On unless set to false. */
    issueComments?: boolean;
    /**
     * Who writes the code. "diff-file" replays the diff from --diff-file (or
     * --base...--head) on every attempt, for demos and tests. "claude-code"
     * runs Claude Code headless in a git worktree per task.
     */
    agent: "diff-file" | "claude-code";
    /** Claude Code tool allow-list. Defaults to read/edit tools plus one Bash rule per check. */
    agentTools?: string[];
    /** Files git doesn't track, such as .env, copied from the repo into the agent's worktree when it lacks them. */
    copyToWorktree: string[];
    /**
     * Shell commands run in the repo after a merge lands, such as
     * `pnpm install`, so your own checkout matches the merged code. They stop
     * at the first failure, which the merge note reports; the merge stands.
     */
    afterMerge: string[];
    /**
     * Model spend in US dollars after which a run stops and asks you: one
     * limit, or one per plan risk. 0 turns the limit off. See `costLimit`.
     */
    maxCostUsd: number | Partial<Record<Risk, number>>;
    /** Extra attempts a "retry" at the escalate gate or a "fix" at the merge gate grants. */
    retryAttempts: number;
  };

  /** The model for local Claude Code when a role doesn't name one: an alias such as "opus", or a full model name. */
  claudeCodeModel: string;

  /** Free-text team conventions handed to reviewers ("we use pnpm", "no default exports"). */
  conventions: string[];

  /** Project standards files. The coding agent reads them all; each reviewer gets the ones listed for it. */
  standards: StandardRef[];

  /** Style experiments: shadow deliveries of each task in other writing styles. Off unless `experiments.enabled`; a hand-built config may leave it out. */
  experiments?: ExperimentConfig;
};

/** The task writing styles a shadow delivery can use. `current` is the task as written. */
export const TASK_STYLES = ["current", "ste", "ears", "gwt"] as const;
export type TaskStyle = (typeof TASK_STYLES)[number];

/**
 * Off by default, and nothing in a live delivery changes when it is off. On,
 * a live delivery records the commit it started from, and `flows experiment`
 * (or `auto`) delivers the same task again in each style from that commit,
 * without merging, to compare loops, cost, results, code quality and time.
 */
export type ExperimentConfig = {
  enabled: boolean;
  /** The styles each task is delivered in. Include `current` so the task as written runs under the same rules as the others. */
  styles: TaskStyle[];
  /** Run the shadow deliveries right after a live delivery merges or opens a pull request. Otherwise run `flows experiment`. */
  auto: boolean;
  /** The share of tasks `auto` runs shadows for, from 0 to 1. Each task is picked by its id, so a rerun picks the same ones. */
  sample: number;
  /** Tasks with every style finished before `flows report --experiment` names a leader. */
  minTasks: number;
  /** Times the quality judge scores each final diff. The spread between its scores is its noise. */
  judgeRuns: number;
};

/** The config's experiment settings, or the defaults (off) when a hand-built config has none. */
export const experimentsOf = (config: Pick<ProjectConfig, "experiments">): ExperimentConfig => config.experiments ?? DEFAULT_EXPERIMENTS;

export const DEFAULT_EXPERIMENTS: ExperimentConfig = { enabled: false, styles: ["current", "ste", "ears", "gwt"], auto: false, sample: 1, minTasks: 30, judgeRuns: 2 };

/** `experiments:` from `.flows.yaml`, with unknown styles dropped and numbers kept in range. */
export function parseExperiments(raw: unknown): ExperimentConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const styles = Array.isArray(r.styles) ? r.styles.map(String).filter((x): x is TaskStyle => (TASK_STYLES as readonly string[]).includes(x)) : DEFAULT_EXPERIMENTS.styles;
  const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  return {
    enabled: r.enabled === true,
    styles: [...new Set(styles.length ? styles : DEFAULT_EXPERIMENTS.styles)],
    auto: r.auto === true,
    sample: num(r.sample, DEFAULT_EXPERIMENTS.sample, 0, 1),
    minTasks: Math.round(num(r.minTasks, DEFAULT_EXPERIMENTS.minTasks, 1, 10_000)),
    judgeRuns: Math.round(num(r.judgeRuns, DEFAULT_EXPERIMENTS.judgeRuns, 1, 5)),
  };
}

/** Where the planning documents live, each relative to `artifactsDir`. `feedback` holds feedback files and the amend's feedback maps. */
export type DocPaths = { adrs: string; prd: string; tasks: string; feedback: string };

/** Where the engine keeps its documents: one folder, so they don't litter the repo's root. */
export const FLOW_PATHS: DocPaths = { adrs: "docs/flow/adr", prd: "docs/flow/prd.md", tasks: "docs/flow/tasks.yaml", feedback: "docs/flow/feedback" };
/** Where an engine-planned repo kept its documents before `docs/flow/`. `flows doctor --fix layout` moves them. */
export const LEGACY_PATHS: DocPaths = { adrs: "docs/adr", prd: "docs/prd.md", tasks: "plan/tasks.yaml", feedback: "plan" };
/** Where an adopted repo kept them before `docs/flow/`. `flows doctor --fix layout` moves them. */
export const ADOPTED_PATHS: DocPaths = { adrs: ".flows/adr", prd: ".flows/prd.md", tasks: ".flows/tasks.yaml", feedback: ".flows/feedback" };
/** ADR folders other tools use, checked in this order when `.flows.yaml` names none. */
export const KNOWN_ADR_DIRS = ["docs/adr", "docs/adrs", "docs/decisions", "doc/adr", "docs/architecture/decisions", "adr", "decisions"];

/**
 * Ad hoc task ids: `A-` and three digits, unless `tasks.idPattern` says
 * otherwise. A prefix of their own keeps them apart from planned `T-` ids,
 * which the planner numbers on from the highest one.
 */
export const DEFAULT_TASK_ID_PATTERN = "^A-\\d{3}$";

/**
 * Each document's path. A path `.flows.yaml` names wins. Otherwise the first
 * that exists of `docs/flow/`, the older engine layouts and, for ADRs, any
 * folder another tool uses; and else `docs/flow/`. So a repo not moved yet
 * keeps working, and a new one gets a single folder. Feedback sits next to
 * the task list: `plan/` beside the old `plan/tasks.yaml`, else `feedback/`
 * in the task list's folder.
 */
export function resolvePaths(artifactsDir: string, declared: Partial<Record<keyof DocPaths, unknown>> = {}, exists: (path: string) => boolean = existsSync): DocPaths {
  const pick = (key: keyof DocPaths, candidates: string[]): string => {
    const named = declared[key];
    if (typeof named === "string" && named.trim()) return named.trim().replace(/\/+$/, "");
    return candidates.find((c) => exists(join(artifactsDir, c))) ?? FLOW_PATHS[key];
  };
  const tasks = pick("tasks", [FLOW_PATHS.tasks, LEGACY_PATHS.tasks, ADOPTED_PATHS.tasks]);
  const folder = tasks.includes("/") ? tasks.slice(0, tasks.lastIndexOf("/")) : ".";
  return {
    adrs: pick("adrs", [FLOW_PATHS.adrs, ...KNOWN_ADR_DIRS, ADOPTED_PATHS.adrs]),
    prd: pick("prd", [FLOW_PATHS.prd, LEGACY_PATHS.prd, ADOPTED_PATHS.prd]),
    tasks,
    feedback: typeof declared.feedback === "string" && declared.feedback.trim() ? declared.feedback.trim().replace(/\/+$/, "") : folder === "plan" ? "plan" : `${folder}/feedback`,
  };
}

/** The config's document paths, or an engine-planned repo's when a hand-built config has none. */
export const docPaths = (config: Pick<ProjectConfig, "paths">): DocPaths => config.paths ?? LEGACY_PATHS;

export type StandardRef = {
  /** Relative to the artifacts folder, such as docs/standards/testing.md. */
  path: string;
  /** Reviewer IDs that check against this file. */
  reviewers: string[];
};

/** A plain path is shorthand for a standard only the architecture reviewer checks. */
export function parseStandards(raw: unknown): StandardRef[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): StandardRef[] => {
    if (typeof entry === "string") return [{ path: entry, reviewers: ["architecture"] }];
    if (entry && typeof entry.path === "string") {
      const reviewers = Array.isArray(entry.reviewers) ? entry.reviewers.map(String) : ["architecture"];
      return [{ path: entry.path, reviewers }];
    }
    return [];
  });
}

const DEFAULTS: Omit<ProjectConfig, "project" | "repoDir" | "artifactsDir" | "paths" | "tasks" | "experiments"> = {
  // Slugs from https://openrouter.ai/models. Keep the reviewer on a different vendor from the implementer.
  models: {
    default: "anthropic/claude-sonnet-5.5",
    reviewer: "openai/gpt-5.5",
    judge: "openai/gpt-5.4-mini",
  },
  openrouterProvider: { data_collection: "deny" },
  judgeEngine: "auto",
  review: {
    reviewers: ["spec", "correctness", "security", "tests", "architecture", "docs"],
    minConfidence: 0.6,
    escalateAtSeverity: "blocker",
    dropSeverities: ["nit"],
    ignore: [],
    categories: DEFAULT_CATEGORIES,
    laterRounds: "changed",
    verifierShadowRate: 0,
  },
  delivery: {
    maxAttempts: 3,
    autoApproveRisk: "low",
    checks: [],
    agent: "diff-file",
    maxCostUsd: { low: 10, medium: 15, high: 25 },
    retryAttempts: 1,
    copyToWorktree: [],
    afterMerge: [],
  },
  claudeCodeModel: "opus",
  conventions: [],
  standards: [],
};

/**
 * Load `.flows.yaml`.
 *
 * @param repoDir       the code checkout
 * @param artifactsDir  optional shadow workspace; defaults to the repo itself
 */
export function loadConfig(repoDir: string, artifactsDir?: string): ProjectConfig {
  const repo = resolve(repoDir);
  const artifacts = resolve(artifactsDir ?? repo);
  const file = join(artifacts, ".flows.yaml");

  const raw: Record<string, any> = existsSync(file)
    ? (YAML.parse(readFileSync(file, "utf8")) ?? {})
    : {};

  // `artifacts:` inside the file is relative to the file itself.
  const declaredArtifacts =
    typeof raw.artifacts === "string"
      ? isAbsolute(raw.artifacts)
        ? raw.artifacts
        : resolve(dirname(file), raw.artifacts)
      : artifacts;

  return {
    project: raw.project ?? repo.split("/").pop() ?? "project",
    repoDir: repo,
    artifactsDir: declaredArtifacts,
    models: { ...DEFAULTS.models, ...(raw.models ?? {}) },
    openrouterProvider: raw.openrouter?.provider ?? DEFAULTS.openrouterProvider,
    judgeEngine: raw.judge?.engine ?? DEFAULTS.judgeEngine,
    review: { ...DEFAULTS.review, ...(raw.review ?? {}), categories: parseCategories(raw.review?.categories) },
    delivery: { ...DEFAULTS.delivery, ...(raw.delivery ?? {}) },
    conventions: raw.conventions ?? DEFAULTS.conventions,
    standards: parseStandards(raw.standards),
    paths: resolvePaths(declaredArtifacts, raw.paths ?? {}),
    tasks: {
      idPattern: typeof raw.tasks?.idPattern === "string" ? raw.tasks.idPattern : DEFAULT_TASK_ID_PATTERN,
      store: raw.tasks?.store === "github" ? "github" : "file",
    },
    claudeCodeModel: raw.claudeCode?.model ?? DEFAULTS.claudeCodeModel,
    experiments: parseExperiments(raw.experiments),
  };
}

/** Generated files: they make reviews expensive and no reviewer can judge them. */
export const DEFAULT_REVIEW_IGNORE = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.snap",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/coverage/**",
];

export const reviewIgnore = (config: ProjectConfig) => [...DEFAULT_REVIEW_IGNORE, ...config.review.ignore];

/** The model a given role should use, falling back to the default. */
/** A model role: every key of `models` except the per-specialist map. */
export type ModelRole = Exclude<keyof ProjectConfig["models"], "reviewers">;

export function modelFor(config: ProjectConfig, role: ModelRole): string {
  // The verifier does a judge's job with a longer answer, so it runs on the judge's model unless you name one.
  if (role === "verifier") return config.models.verifier ?? config.models.judge ?? config.models.default;
  if (role === "verifierMinor") return config.models.verifierMinor ?? modelFor(config, "verifier");
  return config.models[role] ?? config.models.default;
}

/**
 * The cost limit for a run whose plan has this risk. A high-risk agent's
 * first attempt alone costs about $7 to $8 at list price, so in the
 * repo-dashboard runs for T-025 and T-026 a single $10 limit stopped both
 * tasks after one round, at $12.18 and $11.59, and you answered "retry"
 * each time. A risk the setting leaves out takes the default for that risk.
 */
export function costLimit(config: ProjectConfig, risk: Risk): number {
  const limit = config.delivery.maxCostUsd;
  if (typeof limit === "number") return limit;
  return limit[risk] ?? (DEFAULTS.delivery.maxCostUsd as Record<Risk, number>)[risk];
}

/** The model one review specialist runs on: its own from `models.reviewers`, or `models.reviewer`. */
export function reviewerModel(config: ProjectConfig, id: string): string {
  return config.models.reviewers?.[id] ?? modelFor(config, "reviewer");
}
