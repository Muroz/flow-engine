import assert from "node:assert/strict";
import { test } from "node:test";
import { clamped, groupCpu, spawnLimited, watchCpu } from "../src/limits";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const closed = (child: { on: (e: "close", f: (code: number | null) => void) => void }) => new Promise<number | null>((done) => child.on("close", done));

test("a limited command runs at nice 10", () => {
  assert.deepEqual(clamped("claude", ["-p", "x"]), ["nice", ["-n", "10", "claude", "-p", "x"]]);
});

test("a group's CPU is the sum over its processes and nobody else's", () => {
  assert.equal(groupCpu(40, " 40  95.5\n 41 300.0\n 40 120.0\n"), 215.5);
  assert.equal(groupCpu(7, " 40  95.5\n"), 0);
});

test("the watchdog stops a group only when its average over the window passes the cap", async () => {
  // Emulated CPU readings: nothing here loads the machine.
  const run = async (readings: number[]) => {
    const trips: string[] = [];
    const stop = watchCpu(999_999_999, (why) => trips.push(why), { cap: 400, forMs: 80, sampleMs: 10, sample: () => readings.shift() ?? 0 });
    await new Promise((r) => setTimeout(r, 160));
    stop();
    return trips;
  };
  assert.deepEqual(await run([229, 392, 507, 209, 228, 314]), [], "a normal suite, from a real run's readings");
  assert.deepEqual(await run([900, 900, 900]), [], "a spike shorter than the window");
  const trips = await run(Array(12).fill(523));
  assert.equal(trips.length, 1, "a load script's steady 523%");
  assert.match(trips[0]!, /averaged 523% CPU over 0s, over the 400% cap\. Tests must emulate load, never produce it\./);
});

test("a child inherits the low priority, and nothing the command left running outlives it", async () => {
  const { child } = spawnLimited("/bin/sh", ["-c", "sleep 30 & echo $!"], { stdio: ["ignore", "pipe", "ignore"], timeoutMs: 10_000 });
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  await closed(child);
  const leftover = Number(out.trim());
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(leftover), false, "the background sleep died with its group");
  const { child: probe } = spawnLimited("/bin/sh", ["-c", "sleep 1 & ps -o nice= -p $!"], { stdio: ["ignore", "pipe", "ignore"], timeoutMs: 10_000 });
  let nice = "";
  probe.stdout!.on("data", (d) => (nice += d));
  await closed(probe);
  assert.equal(Number(nice.trim()), 10, "a child inherits the low priority");
});

test("the time limit stops the whole group and says why", async () => {
  const limited = spawnLimited("/bin/sh", ["-c", "sleep 30"], { stdio: "ignore", timeoutMs: 100 });
  await closed(limited.child);
  assert.match(limited.stopped() ?? "", /ran past its 1-second limit/);
});
