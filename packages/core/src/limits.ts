/**
 * Hard CPU limits for every process the engine starts on your machine: the
 * coding agent, Claude Code model calls and the repo's checks. Agents follow
 * the hardware safety rule in `prompts/_hardware.md`, but a rule is only
 * text. These limits hold whatever the process runs.
 *
 * - Each process runs at `nice -n 10`, in its own process group, so it yields
 *   to your own work.
 * - A watchdog samples the group's CPU every 5 seconds and kills the whole
 *   group when its average over the last 2 minutes passes half the machine.
 *   A normal check suite stays well under that: repo-dashboard's unit tests
 *   average about 2.6 cores for a minute. The load script an agent once wrote
 *   held over 5 cores for minutes.
 * - When the process exits, whatever it left running in its group dies too.
 *
 * macOS's background QoS (`taskpolicy -c background`) would confine a group
 * to the efficiency cores, but it also throttles disk I/O: repo-dashboard's
 * unit tests took 396s instead of 58s and seven timed out. So the cap is the
 * watchdog, not the scheduler.
 */
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { cpus } from "node:os";

/** The command and arguments that run `command` at low priority. */
export function clamped(command: string, args: string[]): [string, string[]] {
  return ["nice", ["-n", "10", command, ...args]];
}

/** The most CPU a process group may average, in percent of one core: half the machine. */
export const CPU_CAP_PERCENT = Math.max(100, Math.floor(cpus().length / 2) * 100);
/** The window the watchdog averages over. */
export const CPU_CAP_MS = 120_000;
const SAMPLE_MS = 5_000;

/** The total CPU use, in percent of one core, of every process in the group, from `ps`. */
export function groupCpu(pgid: number, psOutput?: string): number {
  let out = psOutput;
  if (out === undefined) {
    try {
      out = execFileSync("ps", ["-Ao", "pgid=,pcpu="], { encoding: "utf8" });
    } catch {
      return 0;
    }
  }
  let total = 0;
  for (const line of out.split("\n")) {
    const [g, c] = line.trim().split(/\s+/);
    if (Number(g) === pgid) total += Number(c) || 0;
  }
  return total;
}

/**
 * Watches a process group started with `detached: true`. When its average
 * CPU use over the last `forMs` passes the cap, it sends SIGKILL to the whole
 * group and calls `onTrip` with the reason. Returns a function that stops
 * watching.
 */
export function watchCpu(pgid: number, onTrip: (reason: string) => void, opts: { cap?: number; forMs?: number; sampleMs?: number; sample?: (pgid: number) => number } = {}): () => void {
  const cap = opts.cap ?? CPU_CAP_PERCENT;
  const forMs = opts.forMs ?? CPU_CAP_MS;
  const sampleMs = opts.sampleMs ?? SAMPLE_MS;
  const sample = opts.sample ?? ((g: number) => groupCpu(g));
  const size = Math.max(1, Math.round(forMs / sampleMs));
  const window: number[] = [];
  const timer = setInterval(() => {
    window.push(sample(pgid));
    if (window.length > size) window.shift();
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    if (window.length < size || mean <= cap) return;
    clearInterval(timer);
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
    onTrip(`stopped: it averaged ${Math.round(mean)}% CPU over ${Math.round(forMs / 1000)}s, over the ${cap}% cap. Tests must emulate load, never produce it.`);
  }, sampleMs);
  timer.unref();
  return () => clearInterval(timer);
}

const live = new Set<number>();
let exitHook = false;

/** Stops every limited group still running when the engine itself exits, so none outlives the run. */
function hookExit(): void {
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const pgid of live) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
}

export type Limited = {
  child: ChildProcess;
  /** Why the limits stopped the process, or undefined when they didn't. */
  stopped: () => string | undefined;
};

/**
 * Spawns `command` at low priority, in its own process group, with the
 * CPU watchdog and a time limit that stop the whole group. When the command
 * exits, the rest of its group is stopped too, so nothing it left running in
 * the background, such as a load script, survives it.
 */
export function spawnLimited(command: string, args: string[], opts: Omit<SpawnOptions, "detached" | "timeout" | "shell"> & { timeoutMs: number }): Limited {
  const { timeoutMs, ...spawnOpts } = opts;
  const [cmd, cmdArgs] = clamped(command, args);
  const child = spawn(cmd, cmdArgs, { ...spawnOpts, detached: true });
  let reason: string | undefined;
  const pgid = child.pid;
  if (!pgid) return { child, stopped: () => reason };
  hookExit();
  live.add(pgid);
  const stopWatch = watchCpu(pgid, (why) => (reason = why));
  const timer = setTimeout(() => {
    reason = `stopped: it ran past its ${timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)}-minute` : `${Math.ceil(timeoutMs / 1000)}-second`} limit.`;
    try {
      process.kill(-pgid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }, timeoutMs);
  timer.unref();
  child.on("close", () => {
    stopWatch();
    clearTimeout(timer);
    live.delete(pgid);
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Nothing left in the group.
    }
  });
  return { child, stopped: () => reason };
}
