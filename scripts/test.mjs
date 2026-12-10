// Runs the engine's tests with FLOWS_RUNS_DIR set to a temporary folder, so
// the runs, locks and job folders they create never land in the engine's own
// runs/, and removes that folder afterwards. Arguments go to `tsx --test`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runs = mkdtempSync(join(tmpdir(), "flows-test-runs-"));
const tsx = join(import.meta.dirname, "..", "node_modules", ".bin", "tsx");
const r = spawnSync(tsx, ["--test", ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, FLOWS_RUNS_DIR: runs } });
rmSync(runs, { recursive: true, force: true });
process.exit(r.status ?? 1);
