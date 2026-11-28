// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GATE_REPO } from "./ciinit.ts";
import { projectDir, readJson, writeJson } from "./state.ts";

/**
 * B4 (RATCHET_CI_PLAN.md): what a project's CI says about its default branch, read-only, through the gh command.
 * GitHub shows a run whose jobs never started (billing, the spending limit, no runner) as a failure like any other;
 * here it is told apart, so a stopped CI is never read as broken code, and a red main is never read as green.
 */

export type JobView = { id: number; name: string; conclusion: string | null; steps: { name: string; conclusion: string | null }[] };
export type RunView = { id: number; status: string; conclusion: string | null; headSha: string; createdAt: string; /** When this attempt started; a re-run keeps createdAt. */ startedAt?: string; workflowName: string; jobs: JobView[] };
export type RunCause = "passed" | "failed" | "never-started" | "cancelled" | "timed-out" | "running" | "other-red" | "unknown";

/** The causes a session is told about at its start (B5). */
export const RED_CAUSES: readonly RunCause[] = ["failed", "never-started", "cancelled", "timed-out", "other-red"];
/** The workflow `ratchet ci init` writes, and the one the doctor reads. */
export const CI_WORKFLOW = "CI";
/** Jobs that only sum up the others: their failed step is never "the" failure. */
const AGGREGATOR = /(^|\/\s*)ci-ok$/i;
/** A run waiting longer than this for a runner is treated as not started. */
export const QUEUED_TOO_LONG_MS = 30 * 60 * 1000;

const unstarted = (run: RunView): JobView[] => run.jobs.filter((j) => j.conclusion === "failure" && j.steps.length === 0);
const failedStep = (run: RunView, aggregators: boolean): { job: JobView; step: string } | null => {
  for (const j of run.jobs) {
    if (!aggregators && AGGREGATOR.test(j.name)) continue;
    const s = j.steps.find((x) => x.conclusion === "failure");
    if (s) return { job: j, step: s.name };
  }
  return null;
};

/** Pure: does this run need the annotation of a job that did not start, to say why? */
export const needsAnnotation = (run: RunView): boolean => run.status === "completed" && run.conclusion === "failure" && unstarted(run).length > 0 && failedStep(run, false) === null;

/** Pure: why a run ended as it did. "unknown" is never green. A job that never started outweighs an aggregator (ci-ok)
 *  that failed because of it, but a real job that failed at a step is a real failure. */
export const classifyRun = (run: RunView, annotation?: string, now: Date = new Date()): { cause: RunCause; detail: string } => {
  if (run.status !== "completed") {
    // Only "queued" waits for a runner; "waiting" (an environment's approval) and "pending" (a concurrency group) wait on purpose.
    const waited = now.getTime() - Date.parse(run.startedAt ?? run.createdAt);
    if (run.status === "queued" && Number.isFinite(waited) && waited > QUEUED_TOO_LONG_MS) return { cause: "never-started", detail: `queued for ${Math.round(waited / 60000)} minutes: no runner took it` };
    return { cause: "running", detail: run.status };
  }
  const c = run.conclusion ?? "";
  if (c === "success") return { cause: "passed", detail: "" };
  if (c === "cancelled") return { cause: "cancelled", detail: "the run was cancelled" };
  if (c === "timed_out") return { cause: "timed-out", detail: "the run ran out of time" };
  if (c === "startup_failure") return { cause: "never-started", detail: annotation ?? "the workflow failed before any job started" };
  if (c === "failure") {
    const real = failedStep(run, false);
    if (real) return { cause: "failed", detail: `${real.job.name}: ${real.step}` };
    const none = unstarted(run);
    if (none.length > 0) return { cause: "never-started", detail: annotation ?? `jobs did not start: ${none.map((j) => j.name).join(", ")}` };
    const any = failedStep(run, true);
    if (any) return { cause: "failed", detail: `${any.job.name}: ${any.step}` };
    const job = run.jobs.find((j) => j.conclusion === "failure");
    return { cause: "failed", detail: job ? job.name : "a job failed" };
  }
  if (c !== "" && c !== "skipped" && c !== "neutral") return { cause: "other-red", detail: c };
  return { cause: "unknown", detail: c || "no conclusion" };
};

/** A gh call: its arguments, and whether it succeeded with what it printed. Injected, so tests make no network call. */
export type Gh = (args: string[]) => { ok: boolean; out: string };

export const realGh: Gh = (args) => {
  try {
    return { ok: true, out: execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } }) };
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    return { ok: false, out: `${err.stderr ?? ""}${err.stdout ?? ""}`.trim() || (err.message ?? "gh failed") };
  }
};

/** Pure: owner/name from a GitHub remote url (https, ssh, git, with or without a port, any case), or null for another host. */
export const repoFromUrl = (url: string): string | null => {
  const m = /^(?:(?:https?|git|ssh):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|git@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
};

/** Pure: the url of the remote "origin" in the text of a git config file (section and key names in any case). */
export const originFromConfig = (text: string): string | null => {
  let inOrigin = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
    else if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/i.exec(line);
      if (m?.[1]) return m[1].trim();
    }
  }
  return null;
};

/** The GitHub repository of a tree's origin, read from the git config file itself, so no process is started. Worktrees included. */
export const githubRepoOf = (root: string): string | null => {
  try {
    const dotGit = path.join(root, ".git");
    let gitDir = dotGit;
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (!m?.[1]) return null;
      gitDir = path.resolve(root, m[1].trim());
      const common = path.join(gitDir, "commondir");
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, "utf8").trim());
    }
    const url = originFromConfig(fs.readFileSync(path.join(gitDir, "config"), "utf8"));
    return url ? repoFromUrl(url) : null;
  } catch {
    return null;
  }
};

/**
 * The cache. `at` is when the last run was read; `checkedAt` when a refresh last tried, failed or not, so a failing refresh
 * backs off as a good one does. `stopped` is set when the newest run of any branch did not start: billing stops a whole
 * account, and main can still show its last green run.
 */
export type CiCache = { at: string; checkedAt?: string; lastError?: string; repo: string; branch: string; branchAt?: string; runId: number; headSha: string; createdAt: string; workflowName: string; cause: RunCause; detail: string; stopped?: { runId: number; createdAt: string; branch: string; detail: string } };

export const ciCacheFile = (root: string): string => path.join(projectDir(root), "ci.json");
export const ciLockFile = (root: string): string => path.join(projectDir(root), "ci.lock");
export const readCiCache = (root: string): CiCache | null => {
  const c = readJson<Partial<CiCache> | null>(ciCacheFile(root), null);
  return c && typeof c.at === "string" && typeof c.cause === "string" && typeof c.branch === "string" ? (c as CiCache) : null;
};

const parseJson = <T>(text: string): T | null => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** The repository's default branch, from GitHub. */
export const defaultBranchOf = (gh: Gh, repo: string): string | null => {
  const r = gh(["repo", "view", repo, "--json", "defaultBranchRef"]);
  const name = r.ok ? parseJson<{ defaultBranchRef?: { name?: string } }>(r.out)?.defaultBranchRef?.name : undefined;
  return typeof name === "string" && name !== "" ? name : null;
};

type ListedRun = { databaseId: number; status: string; conclusion: string | null; headSha: string; createdAt: string; startedAt?: string; workflowName: string; headBranch?: string };
type ViewedJob = { databaseId: number; name: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] };
const RUN_FIELDS = "databaseId,status,conclusion,headSha,createdAt,startedAt,workflowName,headBranch";

/** A listed run with its jobs, and the annotation of a job that did not start when one is needed: one or two gh calls. */
const viewRun = (gh: Gh, repo: string, listed: ListedRun): { run: RunView; annotation?: string } | { error: string } => {
  const view = gh(["run", "view", String(listed.databaseId), "--repo", repo, "--json", "jobs"]);
  if (!view.ok) return { error: `gh run view failed: ${view.out.split("\n")[0]}` };
  const jobs = (parseJson<{ jobs?: ViewedJob[] }>(view.out)?.jobs ?? []).map((j): JobView => ({ id: j.databaseId, name: j.name, conclusion: j.conclusion, steps: j.steps ?? [] }));
  const run: RunView = { id: listed.databaseId, status: listed.status, conclusion: listed.conclusion, headSha: listed.headSha, createdAt: listed.createdAt, ...(listed.startedAt ? { startedAt: listed.startedAt } : {}), workflowName: listed.workflowName, jobs };
  if (!needsAnnotation(run)) return { run };
  const job = unstarted(run)[0];
  const notes = job ? gh(["api", `repos/${repo}/check-runs/${job.id}/annotations`]) : { ok: false, out: "" };
  const message = notes.ok ? parseJson<{ message?: string }[]>(notes.out)?.[0]?.message : undefined;
  return typeof message === "string" && message !== "" ? { run, annotation: message } : { run };
};

/** The last push run of the CI workflow on a branch, with its jobs: two or three gh calls. */
export const lastMainRun = (gh: Gh, repo: string, branch: string): { run: RunView; annotation?: string } | { error: string } => {
  const list = gh(["run", "list", "--repo", repo, "--workflow", CI_WORKFLOW, "--branch", branch, "--event", "push", "--limit", "1", "--json", RUN_FIELDS]);
  if (!list.ok) return { error: /could not find any workflows|workflow .* not found/i.test(list.out) ? `no workflow named ${CI_WORKFLOW} in ${repo}` : `gh run list failed: ${list.out.split("\n")[0]}` };
  const runs = parseJson<ListedRun[]>(list.out);
  if (!Array.isArray(runs)) return { error: "gh run list did not print a list" };
  const pick = runs[0];
  if (!pick) return { error: `no push run of the ${CI_WORKFLOW} workflow on ${branch}` };
  return viewRun(gh, repo, pick);
};

/** How GitHub says it would not start a job: billing, the spending limit. */
export const STOP_WORDS = /not started|spending limit|payments have failed|billing/i;

/** Is CI stopped for the whole repository (billing, the spending limit)? The newest run on any branch, read only when it is
 *  newer than main's and failed with jobs that never got a step. A broken workflow file on one branch (startup_failure) or a
 *  run waiting on purpose is that branch's business, not a stop. */
const stoppedElsewhere = (gh: Gh, repo: string, mainRun: RunView, now: Date): CiCache["stopped"] | undefined => {
  const list = gh(["run", "list", "--repo", repo, "--limit", "1", "--json", RUN_FIELDS]);
  const newest = list.ok ? parseJson<ListedRun[]>(list.out)?.[0] : undefined;
  if (!newest || newest.databaseId === mainRun.id || Date.parse(newest.createdAt) <= Date.parse(mainRun.createdAt)) return undefined;
  if (newest.status !== "completed" || newest.conclusion !== "failure") return undefined;
  const viewed = viewRun(gh, repo, newest);
  if ("error" in viewed || !needsAnnotation(viewed.run)) return undefined;
  // A job can also fail with no step for one branch's reason (an if: that does not evaluate): only GitHub's own words for a
  // run it would not start make it a stop of the whole repository.
  if (!STOP_WORDS.test(viewed.annotation ?? "")) return undefined;
  const c = classifyRun(viewed.run, viewed.annotation, now);
  return c.cause === "never-started" ? { runId: newest.databaseId, createdAt: newest.createdAt, branch: newest.headBranch ?? "", detail: c.detail } : undefined;
};

/** How long a cached default branch is trusted before it is read again (a renamed default branch is picked up). */
export const BRANCH_TTL_MS = 24 * 60 * 60 * 1000;

/** Reads the default branch's last run and writes the cache. A failure is cached too, as `checkedAt` and `error`, keeping
 *  the last good reading, so it backs off like a success and never turns a red cache green. */
export const refreshMain = (gh: Gh, root: string, now: Date = new Date()): CiCache | { error: string } => {
  const repo = githubRepoOf(root);
  if (!repo) return { error: "no GitHub remote named origin" };
  const cached = readCiCache(root);
  const mine = cached?.repo === repo ? cached : null;
  const fail = (error: string, known: { branch?: string; branchAt?: string } = {}): { error: string } => {
    const base: CiCache = mine ?? { at: "", repo, branch: "", runId: 0, headSha: "", createdAt: "", workflowName: "", cause: "unknown", detail: "" };
    writeJson(ciCacheFile(root), { ...base, ...known, checkedAt: now.toISOString(), lastError: error });
    return { error };
  };
  const branchFresh = mine && mine.branch !== "" && mine.branchAt !== undefined && now.getTime() - Date.parse(mine.branchAt) < BRANCH_TTL_MS;
  const branch = branchFresh && mine ? mine.branch : defaultBranchOf(gh, repo);
  if (!branch) return fail(`could not read the default branch of ${repo}`);
  const branchAt = branchFresh && mine?.branchAt ? mine.branchAt : now.toISOString();
  const last = lastMainRun(gh, repo, branch);
  if ("error" in last) return fail(last.error, { branch, branchAt });
  const { cause, detail } = classifyRun(last.run, last.annotation, now);
  const stopped = cause === "never-started" ? undefined : stoppedElsewhere(gh, repo, last.run, now);
  const cache: CiCache = { at: now.toISOString(), checkedAt: now.toISOString(), repo, branch, branchAt, runId: last.run.id, headSha: last.run.headSha, createdAt: last.run.createdAt, workflowName: last.run.workflowName, cause, detail, ...(stopped ? { stopped } : {}) };
  writeJson(ciCacheFile(root), cache);
  return cache;
};

/** Pure: the lines of workflow files that call Ratchet's gate without pinning a full commit (comments skipped, quotes allowed). */
export const unpinnedGateLines = (files: { name: string; text: string }[]): string[] => {
  const re = new RegExp(`^\\s*(?:-\\s*)?uses:\\s*["']?${GATE_REPO.replace("/", "\\/")}\\/\\.github\\/workflows\\/gate\\.yml@([^\\s"'#]+)`);
  const out: string[] = [];
  for (const f of files) {
    for (const line of f.text.split(/\r?\n/)) {
      const m = re.exec(line);
      if (m && !/^[0-9a-f]{40}$/.test(m[1] ?? "")) out.push(`${f.name}: ${line.trim()}`);
    }
  }
  return out;
};

/** Pure: does a branch-rules answer (rulesets) require the ci-ok check? */
export const requiresCiOk = (rules: unknown): boolean =>
  Array.isArray(rules) &&
  rules.some((r) => {
    const rule = r as { type?: string; parameters?: { required_status_checks?: { context?: string }[] } };
    return rule.type === "required_status_checks" && (rule.parameters?.required_status_checks ?? []).some((c) => c.context === "ci-ok");
  });

/** Pure: does a classic branch protection answer (required_status_checks) require ci-ok? */
export const protectionRequiresCiOk = (answer: unknown): boolean => {
  const a = answer as { contexts?: string[]; checks?: { context?: string }[] } | null;
  return !!a && ((a.contexts ?? []).includes("ci-ok") || (a.checks ?? []).some((c) => c.context === "ci-ok"));
};

const PAID_PLAN = /upgrade to github pro|make this repository public/i;
const hhmm = (iso: string): string => `${/T(\d\d:\d\d)/.exec(iso)?.[1] ?? iso}Z`;
const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/** Pure: one line about the last run, as the doctor and the session start say it. */
export const describeRun = (c: Pick<CiCache, "branch" | "cause" | "detail" | "createdAt" | "headSha" | "workflowName">, max = 400): string => {
  const sha = c.headSha.slice(0, 7);
  const who = `${c.branch} ${c.workflowName || CI_WORKFLOW}`;
  const d = short(c.detail, max);
  switch (c.cause) {
    case "passed":
      return `${who}: passed on ${sha}.`;
    case "running":
      return `${who}: still running on ${sha}.`;
    case "never-started":
      return `${who}: never started at ${hhmm(c.createdAt)} on ${sha} (${d}).`;
    case "failed":
      return `${who}: failed at ${d} on ${sha}.`;
    case "cancelled":
      return `${who}: cancelled on ${sha}.`;
    case "timed-out":
      return `${who}: ran out of time on ${sha}.`;
    case "other-red":
      return `${who}: ended ${d} on ${sha}.`;
    default:
      return `${who}: could not tell how the last run on ${sha} ended (${d}).`;
  }
};

/** Pure: the line about runs that are not starting anywhere in the repository. */
const describeStopped = (s: NonNullable<CiCache["stopped"]>, max = 400): string => `CI runs are not starting in this repository: the newest run${s.branch ? ` (on ${s.branch})` : ""} at ${hhmm(s.createdAt)} never started (${short(s.detail, max)}).`;

/** Pure (B5): the session-start line, only for a fresh cache that says the default branch, or CI as a whole, is red or stopped. */
export const SESSION_LINE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const ciSessionLine = (cache: CiCache | null, now: Date): string | null => {
  if (!cache || cache.at === "") return null;
  const age = now.getTime() - Date.parse(cache.at);
  if (!Number.isFinite(age) || age < 0 || age > SESSION_LINE_MAX_AGE_MS) return null;
  const parts = [...(RED_CAUSES.includes(cache.cause) ? [describeRun(cache, 100)] : []), ...(cache.stopped ? [describeStopped(cache.stopped, 100)] : [])];
  return parts.length === 0 ? null : `${parts.join(" ")} Run ratchet ci doctor.`;
};

/** Pure (B5): is a refresh due? Measured from the last try, good or failed, so a failing one backs off too. */
export const CI_REFRESH_MS = 30 * 60 * 1000;
export const ciRefreshDue = (cache: CiCache | null, now: Date): boolean => {
  if (!cache) return true;
  const age = now.getTime() - Date.parse(cache.checkedAt ?? cache.at);
  return !Number.isFinite(age) || age < 0 || age >= CI_REFRESH_MS;
};

/**
 * B5: the refresh lock, taken by the hook before it starts a refresh, so two sessions starting together start one. It holds
 * a token, handed to the child, which frees the lock only while it still holds that token. A lock older than the stale age
 * is a refresh that died: it is taken over by renaming it away first, so two hooks cannot both take it over.
 * Returns the token, or null when another refresh holds the lock.
 */
export const CI_LOCK_STALE_MS = 5 * 60 * 1000;
export const takeCiLock = (root: string, now: Date = new Date()): string | null => {
  const lock = ciLockFile(root);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, `${token} ${now.toISOString()}\n`);
      fs.closeSync(fd);
      return token;
    } catch {
      // The age and the token come from one open of the lock, so they belong to the same file.
      let age = 0;
      let seen = "";
      try {
        const fd = fs.openSync(lock, "r");
        try {
          age = now.getTime() - fs.fstatSync(fd).mtimeMs;
          seen = fs.readFileSync(fd, "utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue; // gone between the two calls: try again
      }
      if (age < CI_LOCK_STALE_MS) return null;
      // Take over only the stale lock that was looked at: another hook may have replaced it in between, so the moved file
      // must still hold the token read before; if not, it goes back (never over a newer lock) and this hook gives way.
      const away = `${lock}.${token}.stale`;
      try {
        fs.renameSync(lock, away);
      } catch {
        return null;
      }
      let moved = "";
      try {
        moved = fs.readFileSync(away, "utf8");
      } catch {
        return null;
      }
      if (moved !== seen) {
        try {
          fs.linkSync(away, lock); // fails when a newer lock is already there
        } catch {
          // a newer lock holds; the moved one is not needed
        }
        fs.rmSync(away, { force: true });
        return null;
      }
      fs.rmSync(away, { force: true });
    }
  }
  return null;
};

/** B5: free the lock, only while it still holds this token. */
export const freeCiLock = (root: string, token: string): void => {
  const lock = ciLockFile(root);
  try {
    if (fs.readFileSync(lock, "utf8").startsWith(`${token} `)) fs.rmSync(lock, { force: true });
  } catch {
    // no lock: nothing to free
  }
};

/** Pure (B5): should the session start a refresh? "start", or why not. */
export const ciRefreshPlan = (repo: string | null, cache: CiCache | null, now: Date): "start" | "no GitHub origin" | "fresh" => (!repo ? "no GitHub origin" : !ciRefreshDue(cache, now) ? "fresh" : "start");

export type Part = { name: string; state: "ok" | "problem" | "could not check"; line: string };

/** B4: the doctor's parts. --main-only reads the last run alone (what the session-start refresh runs). */
export const doctor = (gh: Gh, root: string, { mainOnly = false, now = new Date() }: { mainOnly?: boolean; now?: Date } = {}): { parts: Part[]; code: 0 | 1 | 2 } => {
  const parts: Part[] = [];
  const main = refreshMain(gh, root, now);
  if ("error" in main) parts.push({ name: "main", state: "could not check", line: main.error });
  else {
    parts.push({ name: "main", state: main.cause === "passed" ? "ok" : RED_CAUSES.includes(main.cause) ? "problem" : "could not check", line: describeRun(main) });
    if (main.stopped) parts.push({ name: "runs", state: "problem", line: describeStopped(main.stopped) });
  }
  if (!mainOnly) {
    const repo = githubRepoOf(root);
    const branch = "error" in main ? readCiCache(root)?.branch || null : main.branch;
    if (!repo || !branch) parts.push({ name: "required check", state: "could not check", line: "no GitHub remote or default branch" });
    else {
      const r = gh(["api", `repos/${repo}/rules/branches/${branch}`]);
      if (r.ok && requiresCiOk(parseJson<unknown>(r.out))) parts.push({ name: "required check", state: "ok", line: `${branch} requires ci-ok (ruleset)` });
      else {
        const p = gh(["api", `repos/${repo}/branches/${branch}/protection/required_status_checks`]);
        if (p.ok && protectionRequiresCiOk(parseJson<unknown>(p.out))) parts.push({ name: "required check", state: "ok", line: `${branch} requires ci-ok (branch protection)` });
        else if (!r.ok && PAID_PLAN.test(r.out)) parts.push({ name: "required check", state: "could not check", line: "branch rules need a paid plan on a private repository (an audit workflow can check after the fact)" });
        else if (r.ok) parts.push({ name: "required check", state: "problem", line: `${branch} does not require ci-ok: a red CI does not stop a merge` });
        else parts.push({ name: "required check", state: "could not check", line: r.out.split("\n")[0] || "gh failed" });
      }
    }
    const dir = path.join(root, ".github", "workflows");
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => ({ name: f, text: fs.readFileSync(path.join(dir, f), "utf8") })) : [];
    const bad = unpinnedGateLines(files);
    parts.push(bad.length === 0 ? { name: "pinning", state: "ok", line: "every call of Ratchet's gate is pinned to a commit" } : { name: "pinning", state: "problem", line: `the gate is called without a pinned commit: ${bad.join("; ")}` });
  }
  const code = parts.some((p) => p.state === "problem") ? 1 : parts.some((p) => p.state === "could not check") ? 2 : 0;
  return { parts, code };
};
