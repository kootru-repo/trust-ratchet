// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BUSY_NOTE_AT, busyCounts, runAuto, unmapCounts } from "../src/harness/auto.ts";
import { skipCause, turnStats } from "../src/harness/limits.ts";
import { ensureBaseline } from "../src/harness/session.ts";
import { projectDir, projectFile, readConfig, writeJson } from "../src/harness/state.ts";
import { busyBefore, judgeCommand, MACHINE_BUSY, runTurn } from "../src/harness/turn.ts";

const temps: string[] = [];
const tmp = (name: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ratchet-${name}-`)));
  temps.push(d);
  return d;
};
process.on("exit", () => {
  // A timed-out command's child can still be running in its folder for a few seconds (turn.ts runCommand): never fail on it.
  for (const d of temps) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // left for the system's temp cleanup
    }
  }
});
process.env.RATCHET_HOME = tmp("busy-home");
delete process.env.RATCHET_CHILD;

const gitIn = (repo: string, ...args: string[]): string => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
const newRepo = (files: Record<string, string>): string => {
  const repo = tmp("busy-repo");
  gitIn(repo, "init", "-q", "-b", "main");
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), text);
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "start");
  return repo;
};

const BUSY_NOTE = `${MACHINE_BUSY} (RAM 95% before it started, limit 90%): did not finish inside its time limit`;
const check = { name: "slow", command: "node --test slow.test.ts" };
const j = (over: Partial<Parameters<typeof judgeCommand>[0]>) => judgeCommand({ check, kind: "test", command: check.command, status: 1, output: "", timedOut: true, changed: ["src/a.ts"], knownGreen: true, seconds: 15, ...over });

test("TE1: a timeout on a machine that was busy before the start is noted as busy, holds nothing, and is not owed", () => {
  const busy = j({ busy: "RAM 95% before it started, limit 90%" });
  assert.deepEqual(busy.outcome, { kind: "test", name: "slow", command: check.command, seconds: 15, status: "not-run", note: BUSY_NOTE });
  assert.equal(busy.finding, null);
  assert.equal(skipCause(busy.outcome), null, "not owed to the next turn end");
  assert.equal(j({}).outcome.note, "did not finish inside its time limit");
  assert.equal(j({ timedOut: false, busy: "RAM 95% before it started, limit 90%" }).outcome.status, "fail", "a finished command is judged as always");
});

test("TE1: busy is judged unrounded on the memory before the start, at the launch gate's limit", () => {
  assert.equal(busyBefore(89.6), undefined, "the launch gate lets 89.6% through, and so does this");
  assert.equal(busyBefore(90), "RAM 90% before it started, limit 90%");
  assert.equal(busyBefore(97.2, 95), "RAM 97% before it started, limit 95%");
});

test("TE1 at the turn end: a true timeout on a busy machine is busy, one on a quiet machine is not, a crash is a failure, and a budget cut stays a budget cut", () => {
  const repo = newRepo({ "a.py": "x = 1\n", "sleep.js": "setTimeout(() => {}, 13000);\n", "crash.js": "process.kill(process.pid, 'SIGKILL');\n" });
  writeJson(projectFile(repo, "config.json"), { tests: [{ name: "sleepy", command: "node sleep.js", when: ["a.py"], timeoutS: 1 }, { name: "crashy", command: "node crash.js", when: ["a.py"], timeoutS: 10 }] });
  const turn = (id: string, ram: number, stopDeadline: number) => {
    const { baseline } = ensureBaseline(id, repo);
    fs.writeFileSync(path.join(repo, "a.py"), `x = ${id.length}\n`);
    return runTurn({ sessionId: id, baseline, stopDeadline, ram: () => ram })?.outcomes ?? [];
  };
  const busy = turn("t1", 95, Date.now() + 60_000);
  assert.match(busy.find((o) => o.name === "sleepy")?.note ?? "", /^machine busy \(RAM 95% before it started, limit 90%\)/);
  assert.equal(busy.find((o) => o.name === "crashy")?.status, "fail", "a crash is not a timeout, busy or not");
  const quiet = turn("t22", 40, Date.now() + 60_000);
  assert.equal(quiet.find((o) => o.name === "sleepy")?.note, "did not finish inside its time limit");
  // Both commands get less than their own limit, so a timeout is the budget's, never the machine's.
  writeJson(projectFile(repo, "config.json"), { tests: [{ name: "sleepy", command: "node sleep.js", when: ["a.py"], timeoutS: 60 }] });
  // A deadline far enough for the file checks on a loaded machine, and well under the command's own 60 s.
  const deadline = Date.now() + 10_000;
  const cut = turn("t333", 95, deadline);
  // The budget is the turn's, never the machine's: cut short, or skipped when the file checks used it up on a loaded machine.
  const note = cut.find((o) => o.name === "sleepy")?.note ?? "";
  assert.match(note, /^(cut short by the time budget|time budget used up)/);
  assert.doesNotMatch(note, /machine busy/);
  assert.ok(Date.now() < deadline + 5_000, `the turn returned ${Date.now() - deadline} ms after the deadline`);
});

test("TE1: busy timeouts stay out of the limit numbers", () => {
  const rec = { time: "t", sessionId: "0a1b2c3d-1111-2222-3333-444455556666", wallS: 30, outcomes: [{ kind: "test", name: "a", command: "a", status: "pass", note: "", seconds: 10 }, { kind: "test", name: "b", command: "b", status: "not-run", note: BUSY_NOTE, seconds: 15 }] };
  const [s] = turnStats([rec as never]);
  assert.deepEqual(s?.testSeconds, [10]);
  assert.equal(s?.wallS, 15);
  const after = { ...rec, outcomes: [...rec.outcomes, { kind: "test", name: "c", command: "c", status: "not-run", note: "cut short by the time budget of the turn checks after 3 s (its own limit is 60 s)", seconds: 3 }] };
  assert.deepEqual(turnStats([after as never])[0]?.cut, [], "a cut after a busy timeout does not count against the limits");
  const skipped = { ...rec, outcomes: [...rec.outcomes, { kind: "test", name: "d", command: "d", status: "not-run", note: "time budget used up", seconds: 0 }] };
  assert.deepEqual(turnStats([skipped as never])[0]?.outOfBudget, [], "a budget skip after a busy timeout is not counted");
});

const rec = (name: string, status: string, note: string) => [{ kind: "test", name, status, note }];

test("TE1: busy timeouts do not count toward taking a mapped test out; other timeouts and failures elsewhere still do", () => {
  assert.deepEqual(unmapCounts([rec("a", "not-run", BUSY_NOTE), rec("a", "not-run", BUSY_NOTE), rec("a", "not-run", BUSY_NOTE)]), {});
  assert.deepEqual(unmapCounts([rec("a", "not-run", "did not finish inside its time limit"), rec("a", "fail-elsewhere", "fails, but no line names a file"), rec("a", "not-run", "could not run: missing")]), { a: 3 });
  assert.deepEqual(unmapCounts([rec("a", "not-run", "over the limit of 3 mapped tests per turn end")]), {});
  assert.deepEqual(unmapCounts([[{ kind: "check", name: "types", status: "not-run", note: "did not finish inside its time limit" }]]), {});
  assert.equal(busyCounts(Array.from({ length: BUSY_NOTE_AT }, () => rec("plant", "not-run", BUSY_NOTE))).plant, BUSY_NOTE_AT);
});

test("TE1 in the loop: a busy test is named at 10 of the last 30 turn ends, once, again after it drops and rises; plain timeouts still take a test out", () => {
  const repo = newRepo({ "a.py": "x = 1\n" });
  const slow = { name: "slow", command: "python -B slow.py", when: ["a.py"], origin: "auto" as const };
  const quiet = { name: "quiet", command: "python -B quiet.py", when: ["a.py"], origin: "auto" as const };
  writeJson(projectFile(repo, "config.json"), { auto: true, tests: [slow, quiet] });
  const dir = path.join(projectDir(repo), "records");
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const write = (outcomes: object[]) => writeJson(path.join(dir, `2026-11-28T00-${String(Math.floor(n / 60)).padStart(2, "0")}-${String(n++ % 60).padStart(2, "0")}-000Z-0a1b2c3d.json`), { time: "t", sessionId: "0a1b2c3d-1111-2222-3333-444455556666", mode: "enforce", held: false, findings: [], outcomes });
  const busyOf = (name: string, command: string) => ({ kind: "test", name, command, status: "not-run", note: BUSY_NOTE, seconds: 15 });
  const named = (r: { notes: string[] }) => r.notes.filter((x) => /test slow timed out on a busy machine/.test(x)).length;
  // Five busy results that fall out of the window, then 30 records ending in 9 busy ones: not named.
  for (let i = 0; i < 5; i++) write([busyOf("slow", slow.command)]);
  for (let i = 0; i < 30; i++) write(i >= 21 ? [busyOf("slow", slow.command)] : []);
  assert.equal(named(runAuto({ memory: () => 10, root: repo })), 0, "9 of the last 30");
  write([busyOf("slow", slow.command), { kind: "test", name: "quiet", command: quiet.command, status: "not-run", note: "did not finish inside its time limit", seconds: 15 }]);
  assert.equal(named(runAuto({ memory: () => 10, root: repo })), 1, "10 of the last 30");
  assert.equal(named(runAuto({ memory: () => 10, root: repo })), 0, "named once");
  assert.ok((readConfig(repo).tests ?? []).some((t) => t.name === "slow"), "a busy test stays mapped");
  // It drops below 10 as quiet records push busy ones out, then rises again: named again.
  for (let i = 0; i < 25; i++) write([]);
  runAuto({ memory: () => 10, root: repo });
  for (let i = 0; i < 10; i++) write([busyOf("slow", slow.command)]);
  assert.equal(named(runAuto({ memory: () => 10, root: repo })), 1, "named again after dropping below");
  // Plain timeouts still take a test out at three.
  write([{ kind: "test", name: "quiet", command: quiet.command, status: "not-run", note: "did not finish inside its time limit", seconds: 15 }]);
  write([{ kind: "test", name: "quiet", command: quiet.command, status: "not-run", note: "did not finish inside its time limit", seconds: 15 }]);
  write([{ kind: "test", name: "quiet", command: quiet.command, status: "not-run", note: "did not finish inside its time limit", seconds: 15 }]);
  runAuto({ memory: () => 10, root: repo });
  assert.equal((readConfig(repo).tests ?? []).some((t) => t.name === "quiet"), false, "three plain timeouts: taken out");
});
