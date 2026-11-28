// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureBaseline } from "../src/harness/session.ts";
import { projectFile, writeJson } from "../src/harness/state.ts";
import { descendants, killLeftovers, parseWindowsRows } from "../src/harness/treekill.ts";
import { runTurn } from "../src/harness/turn.ts";

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ratchet-${name}-`)));
process.env.RATCHET_HOME = tmp("treekill-home");
delete process.env.RATCHET_CHILD;

test("TE2: the descendants of a dead shell are found by parent id, and every doubtful case is left alone", () => {
  const since = 10_000;
  const ended = 20_000;
  const rows = [
    { pid: 200, ppid: 50, startedMs: 10_100 }, // child of the dead shell 50
    { pid: 201, ppid: 200, startedMs: 10_200 }, // grandchild
    { pid: 300, ppid: 50, startedMs: 2_000 }, // names 50, but started before the command: a reused id, left alone
    { pid: 301, ppid: 300, startedMs: 10_300 }, // below the old one: not reached
    { pid: 400, ppid: 401, startedMs: 10_400 },
    { pid: 401, ppid: 400, startedMs: 10_400 }, // a cycle does not loop
  ];
  assert.deepEqual(descendants(rows, 50, since, ended).sort(), [200, 201]);
  // A cycle in the table (400 and 401 naming each other) neither loops nor is reached from the shell.
  assert.deepEqual(descendants(rows, 999, since, ended), []);
  // 400 is in the table, so a shell id of 400 has been reused: nothing below it is killed.
  assert.deepEqual(descendants(rows, 400, since, ended), []);
  // The shell's id is in the table again: a new process holds it, so nothing below is the command's.
  assert.deepEqual(descendants([...rows, { pid: 50, ppid: 7, startedMs: 12_000 }], 50, since, ended), []);
  // No start time: not killed.
  assert.deepEqual(descendants([{ pid: 70, ppid: 50 }], 50, since, ended), []);
  // A child older than its parent in the tree belongs to an earlier holder of the parent's id.
  assert.deepEqual(descendants([{ pid: 200, ppid: 50, startedMs: 15_000 }, { pid: 201, ppid: 200, startedMs: 11_000 }], 50, since, ended), [200]);
  // A direct child that started after spawnSync returned names a reused id for its parent.
  assert.deepEqual(descendants([{ pid: 90, ppid: 50, startedMs: 25_000 }], 50, since, ended), []);
  // Started a moment before the command: not killed (no slack in the unsafe direction).
  assert.deepEqual(descendants([{ pid: 91, ppid: 50, startedMs: 9_900 }], 50, since, ended), []);
  assert.deepEqual(killLeftovers(undefined, since, ended, () => rows), [], "no shell id, nothing killed");
});

test("TE2: the Windows process table parses in the shapes it comes in", () => {
  assert.deepEqual(parseWindowsRows(""), []);
  assert.deepEqual(parseWindowsRows('{"ProcessId":7,"ParentProcessId":3,"Started":1795812100536}'), [{ pid: 7, ppid: 3, startedMs: 1795812100536 }]);
  assert.deepEqual(parseWindowsRows('[{"ProcessId":7,"ParentProcessId":3,"Started":null},{"ProcessId":"x"}]'), [{ pid: 7, ppid: 3 }]);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Windows only: on Linux and macOS an orphan is re-parented at once, so TE2 does not reach it (treekill.ts says why).
test("TE2 at the turn end on Windows: a command that runs out of time leaves no child running", { skip: process.platform !== "win32" }, () => {
  const repo = tmp("treekill-repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  const pidFile = path.join(repo, "pids.txt");
  fs.writeFileSync(path.join(repo, "a.py"), "x = 1\n");
  // The parent starts a child that would sleep a minute, writes both ids, then waits itself.
  fs.writeFileSync(path.join(repo, "parent.js"), `const { spawn } = require("child_process");\nconst c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });\nrequire("fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + c.pid);\nsetTimeout(() => {}, 60000);\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  writeJson(projectFile(repo, "config.json"), { tests: [{ name: "hangs", command: "node parent.js", when: ["a.py"], timeoutS: 10 }] });
  const { baseline } = ensureBaseline("tk1", repo);
  fs.writeFileSync(path.join(repo, "a.py"), "x = 2\n");
  let pids: number[] = [];
  try {
    const out = runTurn({ sessionId: "tk1", baseline, stopDeadline: Date.now() + 90_000, ram: () => 40 });
    const hangs = out?.outcomes.find((o) => o.name === "hangs");
    assert.equal(hangs?.note, "did not finish inside its time limit");
    assert.ok((hangs?.seconds ?? 0) < 13, `the table read is not in the command's seconds (${hangs?.seconds})`);
    assert.ok(fs.existsSync(pidFile), "the parent started its child within the time limit");
    pids = fs.readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(alive(pid), false, `${pid}, started by the timed-out command, is still running`);
  } finally {
    // Read the ids here too, so an earlier failed assert never leaves the processes running.
    if (pids.length === 0 && fs.existsSync(pidFile)) pids = fs.readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});
