// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";

/**
 * TE2 (RATCHET_CI_PLAN.md): when a turn-end command runs out of time, Node stops the shell only. On Windows the children
 * it started keep running, still naming the dead shell as their parent, and hold memory at the next reading. This finds
 * them after the timeout, and only then, so a command that finishes pays nothing: one read of the process table, then a
 * kill of each descendant of the dead shell.
 *
 * Windows only. On Linux and macOS an orphan is re-parented (to pid 1 or a subreaper) the moment its parent dies, so no
 * process names the dead shell any more; catching those needs the command in a process group of its own, which is
 * another change.
 *
 * Safety, every rule failing closed: the shell's own id must be absent from the table (else the id was given to a new
 * process); every descendant must have a start time, started at or after the command did, and no earlier than its parent;
 * a direct child of the shell must have started before spawnSync returned.
 */

export type ProcRow = { pid: number; ppid: number; /** Epoch ms the process started, when the system says. */ startedMs?: number };

/** Pure: every process below `root` in the table that is surely the command's, given when it started and when it was stopped. */
export const descendants = (rows: ProcRow[], root: number, since: number, ended: number = Number.POSITIVE_INFINITY): number[] => {
  if (rows.some((r) => r.pid === root)) return []; // the shell's id is in use again: nothing below it is the command's
  const kids = new Map<number, ProcRow[]>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const queue: { pid: number; started: number; depth: number }[] = [{ pid: root, started: since, depth: 0 }];
  while (queue.length > 0) {
    const p = queue.shift() as { pid: number; started: number; depth: number };
    for (const c of kids.get(p.pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (c.startedMs === undefined || c.startedMs < since || c.startedMs < p.started) continue;
      // The shell was gone when spawnSync returned: a "child" started after that has a reused id for its parent.
      if (p.depth === 0 && c.startedMs > ended) continue;
      out.push(c.pid);
      queue.push({ pid: c.pid, started: c.startedMs, depth: p.depth + 1 });
    }
  }
  return out;
};

/** Pure: rows from PowerShell's ConvertTo-Json of Win32_Process (ProcessId, ParentProcessId, Started as epoch ms). */
export const parseWindowsRows = (json: string): ProcRow[] => {
  if (json.trim() === "") return [];
  const parsed = JSON.parse(json) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((p) => {
    const r = p as { ProcessId?: unknown; ParentProcessId?: unknown; Started?: unknown };
    if (typeof r.ProcessId !== "number" || typeof r.ParentProcessId !== "number") return [];
    const ms = typeof r.Started === "number" ? r.Started : undefined;
    return [{ pid: r.ProcessId, ppid: r.ParentProcessId, ...(ms !== undefined ? { startedMs: ms } : {}) }];
  });
};

const WINDOWS_QUERY = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Started';e={[long]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds}} | ConvertTo-Json -Compress";

/** The process table now (Windows), or [] when it cannot be read or elsewhere: then nothing is killed. */
export const readProcRows = (timeoutMs = 20_000): ProcRow[] => {
  if (process.platform !== "win32") return [];
  try {
    return parseWindowsRows(execFileSync("powershell", ["-NoProfile", "-Command", WINDOWS_QUERY], { encoding: "utf8", windowsHide: true, timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }));
  } catch {
    return [];
  }
};

/** Kills what a stopped command left running below its shell (Windows). Returns the ids it tried; never throws. */
export const killLeftovers = (shellPid: number | undefined, since: number, ended: number, rows: () => ProcRow[] = readProcRows): number[] => {
  if (!shellPid) return [];
  const pids = descendants(rows(), shellPid, since, ended);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already, or not ours to stop
    }
  }
  return pids;
};
