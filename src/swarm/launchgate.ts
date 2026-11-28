// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { home } from "../harness/state.ts";

/** What the machine looks like at the moment a worker is asked for. */
export type Machine = {
  /** Percent of RAM in use, 0 to 100. */
  ramPercent: number;
  /** Percent of CPU busy over a short sample, 0 to 100. */
  cpuPercent: number;
  /** Count of running claude and node processes, all projects. */
  processes: number;
  /** Count of this run's workers already running. */
  workers: number;
  /** LG2: how many of `processes` are idle helpers (Playwright MCP and other MCP servers). Shown and logged; the decision
   *  still counts them, because what the process cap counts is the owner's call (LG3). Missing means 0. */
  helpers?: number;
};

export type Limits = { maxRamPercent: number; maxCpuPercent: number; maxProcesses: number; maxWorkers: number };

/** The owner's limits: no start at RAM >= 90% (ram-guard-90), at most 3 workers while the machine is shared, a process ceiling (process-cap-12). */
export const DEFAULT_LIMITS: Limits = { maxRamPercent: 90, maxCpuPercent: 90, maxProcesses: 12, maxWorkers: 3 };

export type LaunchDecision = { start: true } | { start: false; reasons: string[] };

/**
 * before each worker starts, a program reads the load and refuses the launch over any limit.
 * The refusal is data (reasons) so the orchestrator records it; waiting is the caller's loop.
 */
export const decideLaunch = (m: Machine, limits: Limits = DEFAULT_LIMITS): LaunchDecision => {
  const reasons: string[] = [];
  if (m.ramPercent >= limits.maxRamPercent) reasons.push(`RAM is ${m.ramPercent.toFixed(1)}%, limit ${limits.maxRamPercent}%`);
  if (m.cpuPercent >= limits.maxCpuPercent) reasons.push(`CPU is ${m.cpuPercent.toFixed(1)}%, limit ${limits.maxCpuPercent}%`);
  // The raw count comes first, as before: callers parse "N claude and node processes are running, limit L".
  if (m.processes >= limits.maxProcesses) reasons.push(`${m.processes} claude and node processes are running, limit ${limits.maxProcesses}${(m.helpers ?? 0) > 0 ? ` (${m.helpers} of them idle helpers)` : ""}`);
  if (m.workers >= limits.maxWorkers) reasons.push(`${m.workers} workers are running, limit ${limits.maxWorkers}`);
  return reasons.length === 0 ? { start: true } : { start: false, reasons };
};

/** Percent busy between two samples of os.cpus(). */
export const cpuPercent = (before: os.CpuInfo[], after: os.CpuInfo[]): number => {
  let idle = 0;
  let total = 0;
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    const beforeCore = before[i];
    const afterCore = after[i];
    if (!beforeCore || !afterCore) break;
    const b = beforeCore.times;
    const a = afterCore.times;
    total += a.user + a.nice + a.sys + a.idle + a.irq - (b.user + b.nice + b.sys + b.idle + b.irq);
    idle += a.idle - b.idle;
  }
  return total <= 0 ? 0 : (100 * (total - idle)) / total;
};

/** Count lines of a process listing (`tasklist /fo csv /nh` or `ps -eo comm`) whose image is claude or node. */
export const countProcesses = (listing: string): number =>
  listing.split(/\r?\n/).filter((l) => /^(claude|node)(\.exe)?$/i.test(imageName(l))).length;

const imageName = (line: string): string => {
  const t = line.trim();
  const first = t.startsWith('"') ? t.slice(1, t.indexOf('"', 1)) : t;
  return first.replace(/^.*[\\/]/, "");
};

const listProcesses = (): string =>
  process.platform === "win32" ? execFileSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }) : execFileSync("ps", ["-eo", "comm"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** LG2: the command lines of helper processes an open session keeps running: MCP servers, Playwright's above all. */
export const DEFAULT_HELPERS = /@playwright[\\/]mcp|playwright-mcp|mcp-server|modelcontextprotocol/i;

export type ProcessRow = { image: string; command: string };

/** Pure: how many claude and node rows have a command matching the helper pattern, never more than `max` (the two counts
 *  come from separate listings, taken a moment apart). */
export const countHelpers = (rows: ProcessRow[], helper: RegExp = DEFAULT_HELPERS, max = Number.POSITIVE_INFINITY): number =>
  Math.min(max, rows.filter((r) => /^(claude|node)(\.exe)?$/i.test(r.image) && helper.test(r.command)).length);

/** Pure: rows from PowerShell's ConvertTo-Json, which prints an array, one object for a single match, or nothing for none. */
export const parseWindowsProcesses = (json: string): ProcessRow[] => {
  if (json.trim() === "") return [];
  const parsed = JSON.parse(json) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => {
    const r = p as { Name?: unknown; CommandLine?: unknown };
    return { image: typeof r.Name === "string" ? r.Name : "", command: typeof r.CommandLine === "string" ? r.CommandLine : "" };
  });
};

/** Pure: rows from `ps -eo pid=,args=`. The image is the last part of the first word: a binary under a path with spaces is
 *  misread, which only affects the helper count, never the decision. */
export const parseUnixProcesses = (text: string): ProcessRow[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const args = l.replace(/^\d+\s+/, "");
      return { image: (args.split(/\s+/)[0] ?? "").replace(/^.*[\\/]/, ""), command: args };
    });

/** The process rows with command lines, without blocking: PowerShell on Windows takes one to two seconds. Its error
 *  output is dropped, so nothing it prints can reach the output of `ratchet launchgate`, which callers read. */
const listProcessRows = (): Promise<ProcessRow[]> =>
  new Promise((resolve, reject) => {
    const done = (err: Error | null, out: string): void => {
      if (err) return reject(err);
      try {
        resolve(process.platform === "win32" ? parseWindowsProcesses(out) : parseUnixProcesses(out));
      } catch (e) {
        reject(e);
      }
    };
    if (process.platform === "win32") execFile("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='node.exe' or Name='claude.exe'\" | Select-Object Name,CommandLine | ConvertTo-Json -Compress"], { encoding: "utf8", windowsHide: true, timeout: 20_000 }, (err, out) => done(err, out));
    else execFile("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 20_000 }, (err, out) => done(err, out));
  });

/** The helper count is read at most every 30 s for one pattern: a swarm polls every one to two seconds and only logs the
 *  first and the last reading of a wait. */
export const HELPER_CACHE_MS = 30_000;
let helperCache: { at: number; pattern: string; rows: ProcessRow[] } | null = null;
const helperRows = async (helper: RegExp): Promise<ProcessRow[]> => {
  const now = Date.now();
  if (helperCache && helperCache.pattern === helper.source && now - helperCache.at < HELPER_CACHE_MS) return helperCache.rows;
  // A listing that fails is cached too, as no rows, so a hung WMI does not delay every poll by its timeout.
  const rows = await listProcessRows().catch((): ProcessRow[] => []);
  helperCache = { at: now, pattern: helper.source, rows };
  return rows;
};

/** Reads the machine now. The only impure function here; sampleMs is the CPU sample window. Helpers are read after the
 *  sample, so the listing's own start-up is not counted as load; a listing that fails counts no helper; `helper: null`
 *  skips the listing (a caller that does not use the count). */
export const readMachine = async (workers: number, sampleMs = 500, helper: RegExp | null = DEFAULT_HELPERS): Promise<Machine> => {
  const before = os.cpus();
  await new Promise((r) => setTimeout(r, sampleMs));
  const after = os.cpus();
  const processes = countProcesses(listProcesses());
  let helpers = 0;
  if (helper) {
    try {
      helpers = countHelpers(await helperRows(helper), helper, processes);
    } catch {
      helpers = 0;
    }
  }
  return { ramPercent: (100 * (os.totalmem() - os.freemem())) / os.totalmem(), cpuPercent: cpuPercent(before, after), processes, helpers, workers };
};

/** LG1: one launch decision, as logged. `polls` is how many readings a waiting caller made up to this entry. */
export type LaunchEntry = { at: string; caller: string; ramPercent: number; cpuPercent: number; processes: number; helpers: number; workers: number; start: boolean; reasons: string[]; polls?: number };

const oneDecimal = (n: number): number => Math.round(n * 10) / 10;

/** Pure: the log entry of a decision. The caller's name is cut to 64 characters, so a line stays short. */
export const launchEntry = (m: Machine, d: LaunchDecision, caller: string, at: Date, polls?: number): LaunchEntry => ({
  at: at.toISOString(),
  caller: caller.slice(0, 64),
  ramPercent: oneDecimal(m.ramPercent),
  cpuPercent: oneDecimal(m.cpuPercent),
  processes: m.processes,
  helpers: m.helpers ?? 0,
  workers: m.workers,
  start: d.start,
  reasons: d.start ? [] : d.reasons,
  ...(polls !== undefined ? { polls } : {}),
});

export const LAUNCH_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const launchLogFile = (): string => path.join(home(), "launch.jsonl");
const olderFile = (file: string): string => file.replace(/\.jsonl$/, ".1.jsonl");

/** Moves a full log aside, once among several writers: the file is first renamed to a name of this process's own, and only
 *  a file still over the size there becomes launch.1.jsonl; a fresh one another writer started is put back. */
export const rotateLaunchLog = (file: string, maxBytes: number, sizeOf: (f: string) => number = (f) => fs.statSync(f).size): void => {
  try {
    if (sizeOf(file) <= maxBytes) return;
  } catch {
    return;
  }
  const mine = `${file}.${process.pid}.${Date.now()}.rotating`;
  try {
    fs.renameSync(file, mine);
  } catch {
    return; // another writer moved it first
  }
  try {
    if (sizeOf(mine) > maxBytes) return fs.renameSync(mine, olderFile(file));
    if (!fs.existsSync(file)) return fs.renameSync(mine, file);
    fs.appendFileSync(file, fs.readFileSync(mine, "utf8"));
    fs.rmSync(mine, { force: true });
  } catch {
    // what could not be put back stays in the .rotating file, never lost
  }
};

/** LG1: append one decision to the log. Never throws: a log must not stop a decision. The rotation has its own guard,
 *  so a failed rotation never costs the entry. */
export const appendLaunch = (e: LaunchEntry, file: string = launchLogFile(), maxBytes: number = LAUNCH_LOG_MAX_BYTES): void => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return;
  }
  try {
    rotateLaunchLog(file, maxBytes);
  } catch {
    // a log a little over its size is no harm
  }
  try {
    fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  } catch {
    // the log serves the owner's decision on the limits; a launch decision goes on without it
  }
};

/** The entries of the log and its one older file, oldest first; lines that do not parse are skipped. */
export const readLaunchLog = (file: string = launchLogFile()): LaunchEntry[] => {
  const out: LaunchEntry[] = [];
  for (const f of [olderFile(file), file]) {
    let text = "";
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const e = JSON.parse(line) as LaunchEntry;
        if (typeof e.at === "string" && typeof e.start === "boolean" && Array.isArray(e.reasons) && typeof e.processes === "number" && typeof e.helpers === "number") out.push(e);
      } catch {
        // a partial or foreign line
      }
    }
  }
  return out;
};

const reasonKind = (r: string): string => (/^RAM/.test(r) ? "RAM" : /^CPU/.test(r) ? "CPU" : /processes are running/.test(r) ? "processes" : /workers are running/.test(r) ? "workers" : "other");

/** Pure (LG1): per local hour, the decisions, the share that said go, the reason that most often said wait, and the
 *  average process and helper counts; then the best hours. Each entry counts once, however many readings it stands for. */
export const launchReport = (entries: LaunchEntry[], days: number, now: Date): string => {
  const from = now.getTime() - days * 24 * 60 * 60 * 1000;
  const recent = entries.filter((e) => {
    const t = Date.parse(e.at);
    return t >= from && t <= now.getTime();
  });
  if (entries.length === 0) return "No launch decisions recorded yet.";
  if (recent.length === 0) return `No launch decisions in the last ${days} day(s); ${entries.length} older ones are in the log.`;
  const hours = Array.from({ length: 24 }, () => ({ n: 0, go: 0, why: {} as Record<string, number>, helpers: 0, processes: 0 }));
  const allWhy: Record<string, number> = {};
  for (const e of recent) {
    const h = hours[new Date(e.at).getHours()];
    if (!h) continue;
    h.n += 1;
    h.helpers += e.helpers;
    h.processes += e.processes;
    if (e.start) h.go += 1;
    for (const r of e.reasons) {
      h.why[reasonKind(r)] = (h.why[reasonKind(r)] ?? 0) + 1;
      allWhy[reasonKind(r)] = (allWhy[reasonKind(r)] ?? 0) + 1;
    }
  }
  const pct = (a: number, b: number): string => `${Math.round((100 * a) / b)}%`;
  const top = (why: Record<string, number>): string => Object.entries(why).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "-";
  const go = recent.filter((e) => e.start).length;
  const lines = [
    `Launch decisions in the last ${days} day(s): ${recent.length}, of which ${go} said go (${pct(go, recent.length)}). Most frequent reason to wait: ${top(allWhy)}.`,
    "These are Ratchet's decisions, before any caller's own override. A swarm slice that waited writes two entries (its first wait and its go), and a caller that asks for fewer workers in turn writes one per ask, so the shares lean toward waits.",
    "hour   decisions    go  wait mostly   processes (idle helpers), average",
  ];
  hours.forEach((h, i) => {
    if (h.n > 0) lines.push(`${String(i).padStart(2, "0")}:00 ${String(h.n).padStart(11)} ${pct(h.go, h.n).padStart(5)}  ${top(h.why).padEnd(12)}  ${Math.round(h.processes / h.n)} (${Math.round(h.helpers / h.n)})`);
  });
  // Best hours: only hours that ever said go, with at least three decisions, so one lucky reading does not rank first.
  const best = hours
    .map((h, i) => ({ i, n: h.n, rate: h.n > 0 ? h.go / h.n : 0 }))
    .filter((h) => h.n >= 3 && h.rate > 0)
    .sort((a, b) => b.rate - a.rate || b.n - a.n)
    .slice(0, 3);
  lines.push(best.length === 0 ? "Best hours: none yet (no hour with three or more decisions ever said go)." : `Best hours: ${best.map((b) => `${String(b.i).padStart(2, "0")}:00 (${Math.round(b.rate * 100)}% go of ${b.n})`).join(", ")}.`);
  return lines.join("\n");
};
