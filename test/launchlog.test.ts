// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendLaunch, rotateLaunchLog, countHelpers, decideLaunch, DEFAULT_HELPERS, launchEntry, launchReport, parseUnixProcesses, parseWindowsProcesses, readLaunchLog, type LaunchEntry, type Machine } from "../src/swarm/launchgate.ts";
import { runSwarm, type Verify, type WorkerHandle } from "../src/swarm/orchestrator.ts";
import { patchId } from "../src/swarm/verdict.ts";

const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
process.env.RATCHET_HOME = tmp("launchlog-home");

const calm: Machine = { ramPercent: 40, cpuPercent: 10, processes: 5, workers: 0 };

test("LG2: helpers are counted from command lines, shown after the raw count, and the decision is unchanged", () => {
  const rows = [
    ...Array.from({ length: 6 }, () => ({ image: "node.exe", command: '"C:\\Program Files\\nodejs\\node.exe" "...\\npm\\bin\\npx-cli.js" "@playwright/mcp@latest"' })),
    ...Array.from({ length: 6 }, () => ({ image: "node.exe", command: '"node" "...\\node_modules\\@playwright\\mcp\\cli.js"' })),
    ...Array.from({ length: 10 }, () => ({ image: "node.exe", command: "node server.mjs" })),
    ...Array.from({ length: 3 }, () => ({ image: "claude.exe", command: "claude.exe --resume" })),
    { image: "python.exe", command: "python -m modelcontextprotocol" },
  ];
  assert.equal(countHelpers(rows), 12);
  assert.equal(countHelpers(rows, DEFAULT_HELPERS, 7), 7, "never more than the raw count");
  const d = decideLaunch({ ...calm, processes: 25, helpers: 12 });
  assert.equal(d.start, false, "the cap still counts helpers: changing that is the owner's call (LG3)");
  const reason = d.start ? "" : (d.reasons[0] ?? "");
  assert.equal(reason, "25 claude and node processes are running, limit 12 (12 of them idle helpers)");
  // Callers parse the raw count and the limit; that still works.
  const m = /(\d+) claude and node processes are running, limit (\d+)/.exec(reason);
  assert.deepEqual([m?.[1], m?.[2]], ["25", "12"]);
  // Without helpers, the text is exactly what it was.
  const plain = decideLaunch({ ...calm, processes: 13 });
  assert.equal(plain.start ? "" : plain.reasons[0], "13 claude and node processes are running, limit 12");
});

test("LG2: the process listings parse in every shape they come in", () => {
  assert.deepEqual(parseWindowsProcesses(""), []);
  assert.deepEqual(parseWindowsProcesses('{"Name":"node.exe","CommandLine":"node a.js"}'), [{ image: "node.exe", command: "node a.js" }]);
  assert.deepEqual(parseWindowsProcesses('[{"Name":"claude.exe","CommandLine":null},{"Name":"node.exe","CommandLine":"x"}]'), [{ image: "claude.exe", command: "" }, { image: "node.exe", command: "x" }]);
  assert.deepEqual(parseUnixProcesses("  12 /usr/bin/node /x/@playwright/mcp/cli.js\n 345 claude --resume\n"), [{ image: "node", command: "/usr/bin/node /x/@playwright/mcp/cli.js" }, { image: "claude", command: "claude --resume" }]);
});

const entry = (at: string, start: boolean, reasons: string[] = [], helpers = 0): LaunchEntry => ({ at, caller: "cli", ramPercent: 50, cpuPercent: 10, processes: 20, helpers, workers: 0, start, reasons });

test("LG1: an entry records the reading and the decision; the report gives go per hour, the main reason, and the best hours", () => {
  const e = launchEntry({ ramPercent: 91.234, cpuPercent: 12.06, processes: 25, helpers: 12, workers: 1 }, { start: false, reasons: ["RAM is 91.2%, limit 90%"] }, "swarm", new Date("2026-11-28T03:00:00Z"), 4);
  assert.deepEqual(e, { at: "2026-11-28T03:00:00.000Z", caller: "swarm", ramPercent: 91.2, cpuPercent: 12.1, processes: 25, helpers: 12, workers: 1, start: false, reasons: ["RAM is 91.2%, limit 90%"], polls: 4 });
  const local = (h: number): string => new Date(2026, 10, 28, h, 15).toISOString();
  const entries = [
    entry(local(2), true),
    entry(local(2), true),
    entry(local(2), false, ["RAM is 92.0%, limit 90%"]),
    entry(local(14), false, ["RAM is 95.0%, limit 90%", "20 claude and node processes are running, limit 12 (8 of them idle helpers)"], 8),
    entry(local(14), false, ["RAM is 97.0%, limit 90%"], 8),
  ];
  const report = launchReport(entries, 7, new Date(2026, 10, 28, 23, 0));
  assert.match(report, /Launch decisions in the last 7 day\(s\): 5, of which 2 said go \(40%\)\. Most frequent reason to wait: RAM\./);
  assert.match(report, /^02:00 +3 +67% +RAM/m);
  assert.match(report, /^14:00 +2 +0% +RAM +20 \(8\)/m);
  assert.match(report, /Best hours: 02:00 \(67% go of 3\)\./, "an hour that never said go is not a best hour");
  assert.match(report, /the shares lean toward waits/);
  assert.equal(launchReport([], 7, new Date()), "No launch decisions recorded yet.");
  assert.equal(launchReport(entries, 1, new Date(2026, 11, 28)), "No launch decisions in the last 1 day(s); 5 older ones are in the log.");
  assert.equal(launchReport([entry(local(5), false, ["RAM is 99.0%, limit 90%"])], 7, new Date(2026, 10, 28, 23, 0)).split("\n").pop(), "Best hours: none yet (no hour with three or more decisions ever said go).");
});

test("LG1: entries append one line each, survive a foreign line, and the log moves aside past its size, once", () => {
  const file = path.join(tmp("launchlog"), "launch.jsonl");
  appendLaunch(entry("2026-11-28T01:00:00.000Z", true), file);
  fs.appendFileSync(file, "not json\n");
  appendLaunch(entry("2026-11-28T01:01:00.000Z", false, ["RAM is 95.0%, limit 90%"]), file);
  assert.equal(readLaunchLog(file).length, 2);
  // Past the size, the file is moved to launch.1.jsonl and a new one is started; both are read, oldest first.
  appendLaunch(entry("2026-11-28T01:02:00.000Z", true), file, 10);
  assert.ok(fs.existsSync(file.replace(/\.jsonl$/, ".1.jsonl")));
  assert.deepEqual(readLaunchLog(file).map((e) => e.at), ["2026-11-28T01:00:00.000Z", "2026-11-28T01:01:00.000Z", "2026-11-28T01:02:00.000Z"]);
  // A log that cannot be written does not throw.
  assert.doesNotThrow(() => appendLaunch(entry("x", true), path.join(file, "inside-a-file", "launch.jsonl")));
});

const handle = (id: string): WorkerHandle => ({ author: `w-${id}`, done: Promise.resolve({ report: "", diff: "" }), probe: () => ({ transcriptBytes: 1, fileMtimes: {} }), stop: () => {} });
const verify: Verify = async (_h, diff) => ({ verifier: "v", patchId: patchId(diff), verdict: "VERIFIED", evidence: ["log"], status: "PASS", method: "ran", checks: [{ command: "node --test", exit: 0 }] });
const swarmRun = async (machine: () => Machine, hold?: { after: number }) => {
  const dir = tmp("launchlog-swarm");
  const logged: LaunchEntry[] = [];
  let calls = 0;
  const reading = (): Machine => {
    calls += 1;
    if (hold && calls === hold.after) fs.writeFileSync(path.join(dir, "HOLD"), "stop\n");
    return machine();
  };
  const r = await runSwarm({ slices: [{ id: "s1", files: ["a.ts"], prompt: "p", root: dir }], spawnWorker: ({ slice }) => handle(slice.id), verify, holdFile: path.join(dir, "HOLD"), recordFile: path.join(dir, "rec.json"), root: dir, machine: reading, pollMs: 1, log: (e) => logged.push(e) });
  return { r, logged };
};

test("LG1: the swarm logs a slice's first wait and its final go or hold, never every poll", async () => {
  let n = 0;
  const waitThenGo = await swarmRun(() => (++n <= 4 ? { ...calm, ramPercent: 95 } : calm));
  assert.deepEqual(waitThenGo.logged.map((e) => [e.start, e.polls]), [[false, 1], [true, 5]]);
  assert.equal(waitThenGo.r.launchWaits.length, 1);
  assert.equal(waitThenGo.r.outcomes[0]?.state, "no-patch", "the slice ran");
  const goAtOnce = await swarmRun(() => calm);
  assert.deepEqual(goAtOnce.logged.map((e) => [e.start, e.polls]), [[true, 1]]);
  const held = await swarmRun(() => ({ ...calm, ramPercent: 95 }), { after: 3 });
  assert.deepEqual(held.logged.map((e) => [e.start, e.polls]), [[false, 1], [false, 3]], "the first wait and the last wait before the hold");
  assert.equal(held.r.held, true);
});

test("LG1: without a log option the swarm writes no log", async () => {
  const dir = tmp("launchlog-quiet");
  await runSwarm({ slices: [{ id: "s1", files: ["a.ts"], prompt: "p", root: dir }], spawnWorker: ({ slice }) => handle(slice.id), verify, holdFile: path.join(dir, "HOLD"), recordFile: path.join(dir, "rec.json"), root: dir, machine: () => calm, pollMs: 1 });
  assert.equal(fs.existsSync(path.join(process.env.RATCHET_HOME ?? "", "launch.jsonl")), false);
});

test("LG1: rotation moves a full log aside once, puts back a fresh one another writer started, and a missing log reads as empty", () => {
  const file = path.join(tmp("launchlog-rot"), "launch.jsonl");
  assert.deepEqual(readLaunchLog(file), []);
  fs.writeFileSync(file, `${JSON.stringify(entry("2026-11-28T01:00:00.000Z", true))}\n`);
  rotateLaunchLog(file, 10);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readLaunchLog(file).length, 1, "the old entries are in launch.1.jsonl");
  // A second writer saw the old size (its first look says big), but what it moves aside is a small fresh file another
  // writer started: that is put back, and launch.1.jsonl keeps the old entries.
  fs.writeFileSync(file, `${JSON.stringify(entry("2026-11-28T01:01:00.000Z", true))}\n`);
  let looks = 0;
  rotateLaunchLog(file, 1000, (f) => (++looks === 1 ? 1e9 : fs.statSync(f).size));
  assert.equal(looks, 2, "the second look ran");
  assert.ok(fs.existsSync(file), "the fresh file is back");
  assert.equal(fs.readdirSync(path.dirname(file)).some((n) => n.endsWith(".rotating")), false);
  assert.deepEqual(readLaunchLog(file).map((e) => e.at), ["2026-11-28T01:00:00.000Z", "2026-11-28T01:01:00.000Z"]);
  // A long caller name is cut.
  assert.equal(launchEntry(calm, { start: true }, "x".repeat(500), new Date()).caller.length, 64);
});
