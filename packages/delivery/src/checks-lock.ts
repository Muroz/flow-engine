/**
 * One project's check suites take turns. Deliveries of the same project
 * plan and implement side by side, but their checks share the machine, and
 * a timing test such as repo-dashboard's "lists 100 repos within 3 seconds"
 * missed by a few hundred milliseconds while four suites ran at once. Three
 * tasks each spent two rounds on that, and every agent rightly declined it.
 *
 * The lock is a file under `runs/<project>/`, created exclusively, holding
 * the owner's process id. A lock whose process is gone, or that is older
 * than the longest a suite may run, is taken over.
 */
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ENGINE_ROOT, RUNS_ROOT } from "@flows/core";

/** Longer than any suite: each check has ten minutes, and a suite has a handful. */
export const STALE_LOCK_MS = 60 * 60_000;
const POLL_MS = 2_000;

export const checksLockPath = (project: string) => join(RUNS_ROOT, project, "checks.lock");

type Holder = { pid: number; owner: string; at: number };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
};

/** Tries once to take the lock. Returns the holder that keeps it from us, or undefined when we hold it now. */
export function tryLock(path: string, owner: string, now = Date.now(), isAlive = alive): Holder | undefined {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, owner, at: now }), { flag: "wx" });
    return undefined;
  } catch (e: any) {
    if (e?.code !== "EEXIST") throw e;
  }
  let holder: Holder | undefined;
  try {
    holder = JSON.parse(readFileSync(path, "utf8")) as Holder;
  } catch {
    holder = undefined;
  }
  // A lock from a run that died, or a garbled one, is taken over.
  if (!holder || !isAlive(holder.pid) || now - holder.at > STALE_LOCK_MS) {
    rmSync(path, { force: true });
    return tryLock(path, owner, now, isAlive);
  }
  return holder;
}

/**
 * Runs `fn` while holding the project's checks lock, waiting for another
 * run's checks to finish first. `onWait` hears once whose checks it waits for.
 */
export async function withChecksLock<T>(project: string, owner: string, fn: () => Promise<T>, onWait: (holder: string) => void = () => {}): Promise<T> {
  const path = checksLockPath(project);
  let told = false;
  for (;;) {
    const holder = tryLock(path, owner);
    if (!holder) break;
    if (!told) {
      onWait(holder.owner);
      told = true;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}
