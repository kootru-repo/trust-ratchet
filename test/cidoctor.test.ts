// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ciCacheFile, ciLockFile, ciRefreshDue, ciRefreshPlan, ciSessionLine, classifyRun, doctor, freeCiLock, githubRepoOf, originFromConfig, protectionRequiresCiOk, readCiCache, repoFromUrl, requiresCiOk, takeCiLock, unpinnedGateLines, type CiCache, type Gh, type RunView } from "../src/harness/cidoctor.ts";
import { handle } from "../src/harness/hook.ts";
import { setSwitch, writeJson } from "../src/harness/state.ts";

const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
process.env.RATCHET_HOME = tmp("cidoc-home");

// The two failure shapes are taken from real runs: run 46094751089 (2026-11-28), where billing stopped every
// job before its first step, and run 46083741049, where a step failed. The other endings are written by hand.
const BILLING = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
const neverStarted: RunView = {
  id: 46094751089, status: "completed", conclusion: "failure", headSha: "11c80a0f00000000000000000000000000000000", createdAt: "2026-11-28T01:45:59Z", workflowName: "CI",
  jobs: [
    { id: 140823442963, name: "check (windows-latest)", conclusion: "failure", steps: [] },
    { id: 140823443105, name: "check (ubuntu-latest)", conclusion: "failure", steps: [] },
    { id: 140823443165, name: "scenes", conclusion: "failure", steps: [] },
    { id: 140823444117, name: "mutate", conclusion: "skipped", steps: [] },
    { id: 140823460417, name: "ci-ok", conclusion: "failure", steps: [] },
  ],
};
const STEP = "The engine copy unedited, protected paths, the tuning allowlist, the guard (escape hatches, the rules in .ratchet/rules.json, LF)";
const failedInStep: RunView = {
  id: 46083741049, status: "completed", conclusion: "failure", headSha: "a8035d7000000000000000000000000000000000", createdAt: "2026-11-27T23:39:56Z", workflowName: "CI",
  jobs: [
    { id: 1, name: "scenes", conclusion: "success", steps: [{ name: "Serve this tree", conclusion: "success" }] },
    { id: 2, name: "check (ubuntu-latest)", conclusion: "failure", steps: [{ name: "Run npm ci", conclusion: "success" }, { name: STEP, conclusion: "failure" }] },
    { id: 3, name: "ci-ok", conclusion: "failure", steps: [{ name: "Every required job passed", conclusion: "failure" }] },
  ],
};
const withConclusion = (status: string, conclusion: string | null, createdAt = "2026-11-28T02:00:00Z"): RunView => ({ ...failedInStep, status, conclusion, createdAt, jobs: [] });

test("B4: a run whose failed jobs never got a step is never-started, with the annotation; a failed step is named", () => {
  assert.deepEqual(classifyRun(neverStarted, BILLING), { cause: "never-started", detail: BILLING });
  assert.match(classifyRun(neverStarted).detail, /jobs did not start: check \(windows-latest\)/);
  assert.deepEqual(classifyRun(failedInStep), { cause: "failed", detail: `check (ubuntu-latest): ${STEP}` });
});

test("B4: a job that never started outweighs ci-ok failing because of it, but not a real job that failed at a step", () => {
  const partial: RunView = { ...neverStarted, jobs: [{ id: 7, name: "check (ubuntu-latest)", conclusion: "failure", steps: [] }, { id: 8, name: "ci-ok", conclusion: "failure", steps: [{ name: "Every required job passed", conclusion: "failure" }] }] };
  assert.deepEqual(classifyRun(partial, BILLING), { cause: "never-started", detail: BILLING });
  const mixed: RunView = { ...partial, jobs: [...partial.jobs, { id: 9, name: "lint", conclusion: "failure", steps: [{ name: "Run lint", conclusion: "failure" }] }] };
  assert.deepEqual(classifyRun(mixed, BILLING), { cause: "failed", detail: "lint: Run lint" });
  // ci-ok alone failing a step, with nothing unstarted, is still a failure.
  assert.equal(classifyRun({ ...failedInStep, jobs: [{ id: 3, name: "ci-ok", conclusion: "failure", steps: [{ name: "x", conclusion: "failure" }] }] }).cause, "failed");
});

test("B4: every other ending has its own cause, a run queued too long did not start, and nothing unreadable is green", () => {
  const now = new Date("2026-11-28T03:00:00Z");
  assert.equal(classifyRun(withConclusion("completed", "success"), undefined, now).cause, "passed");
  assert.equal(classifyRun(withConclusion("completed", "cancelled"), undefined, now).cause, "cancelled");
  assert.equal(classifyRun(withConclusion("completed", "timed_out"), undefined, now).cause, "timed-out");
  assert.equal(classifyRun(withConclusion("completed", "startup_failure"), undefined, now).cause, "never-started");
  assert.deepEqual(classifyRun(withConclusion("completed", "action_required"), undefined, now), { cause: "other-red", detail: "action_required" });
  assert.equal(classifyRun(withConclusion("in_progress", null), undefined, now).cause, "running");
  assert.equal(classifyRun(withConclusion("queued", null, "2026-11-28T02:50:00Z"), undefined, now).cause, "running");
  assert.deepEqual(classifyRun(withConclusion("queued", null, "2026-11-28T02:00:00Z"), undefined, now), { cause: "never-started", detail: "queued for 60 minutes: no runner took it" });
  assert.equal(classifyRun(withConclusion("completed", null), undefined, now).cause, "unknown");
});

test("B4: the GitHub repository comes from the origin url in the git config, worktrees included, with no process", () => {
  for (const url of ["https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r", "ssh://git@github.com:22/o/r.git", "https://GitHub.com/o/r", "git://github.com/o/r.git", "https://user@github.com/o/r/"]) assert.equal(repoFromUrl(url), "o/r", url);
  assert.equal(repoFromUrl("https://gitlab.com/o/r.git"), null);
  assert.equal(originFromConfig('[core]\n\turl = nope\n[remote "upstream"]\n\turl = https://github.com/a/b\n[Remote "origin"]\n\tURL = https://github.com/o/r.git\n'), "https://github.com/o/r.git");
  const repo = tmp("cidoc-repo");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:o/r.git\n');
  assert.equal(githubRepoOf(repo), "o/r");
  const wt = tmp("cidoc-wt");
  const wtGit = path.join(repo, ".git", "worktrees", "x");
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wtGit, "commondir"), "../..");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
  assert.equal(githubRepoOf(wt), "o/r");
  assert.equal(githubRepoOf(tmp("cidoc-none")), null);
});

test("B4: required ci-ok by ruleset or branch protection, and gate calls without a pinned commit", () => {
  assert.equal(requiresCiOk([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-ok", integration_id: 15368 }] } }]), true);
  assert.equal(requiresCiOk([{ type: "deletion" }]), false);
  assert.equal(protectionRequiresCiOk({ contexts: ["ci-ok"] }), true);
  assert.equal(protectionRequiresCiOk({ checks: [{ context: "ci-ok" }] }), true);
  assert.equal(protectionRequiresCiOk({ contexts: ["sit"] }), false);
  const pinned = `    uses: kootru-repo/trust-ratchet/.github/workflows/gate.yml@${"a".repeat(40)} # v0.2.2`;
  const text = [pinned, "    uses: kootru-repo/trust-ratchet/.github/workflows/gate.yml@v0.2.2", "    # uses: kootru-repo/trust-ratchet/.github/workflows/gate.yml@main", `    uses: "kootru-repo/trust-ratchet/.github/workflows/gate.yml@${"b".repeat(40)}"`].join("\n");
  assert.deepEqual(unpinnedGateLines([{ name: "ci.yml", text }]), ["ci.yml: uses: kootru-repo/trust-ratchet/.github/workflows/gate.yml@v0.2.2"]);
});

const gitRepo = (): string => {
  const repo = tmp("cidoc-gh");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/o/r.git\n');
  return repo;
};

/** A fake gh that answers from a table keyed by the first arguments, and records every call. */
const fakeGh = (answers: Record<string, { ok: boolean; out: string }>): Gh & { calls: string[][] } => {
  const calls: string[][] = [];
  const gh = ((args: string[]) => {
    calls.push(args);
    const key = Object.keys(answers).find((k) => args.join(" ").startsWith(k));
    return key ? (answers[key] as { ok: boolean; out: string }) : { ok: false, out: `no answer for ${args.join(" ")}` };
  }) as Gh & { calls: string[][] };
  gh.calls = calls;
  return gh;
};

const listed = (id: number, conclusion: string, createdAt: string, headBranch = "master") => ({ databaseId: id, status: "completed", conclusion, headSha: "11c80a0bb", createdAt, workflowName: "CI", headBranch });
const billingAnswers = {
  "repo view o/r": { ok: true, out: JSON.stringify({ defaultBranchRef: { name: "master" } }) },
  "run list --repo o/r --workflow CI": { ok: true, out: JSON.stringify([listed(46094751089, "failure", "2026-11-28T01:45:59Z")]) },
  "run view 46094751089": { ok: true, out: JSON.stringify({ jobs: neverStarted.jobs.map((j) => ({ databaseId: j.id, name: j.name, conclusion: j.conclusion, steps: [] })) }) },
  "api repos/o/r/check-runs/140823442963/annotations": { ok: true, out: JSON.stringify([{ message: BILLING }]) },
  "api repos/o/r/rules/branches/master": { ok: false, out: "HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature." },
  "api repos/o/r/branches/master/protection": { ok: false, out: "HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature." },
};

test("B4: the doctor reads the CI workflow's run on the default branch, names a billing stop, caches it, and says when rules cannot be read", () => {
  const repo = gitRepo();
  const gh = fakeGh(billingAnswers);
  const r = doctor(gh, repo, { now: new Date("2026-11-28T02:00:00Z") });
  assert.equal(r.code, 1);
  const main = r.parts.find((p) => p.name === "main");
  assert.equal(main?.state, "problem");
  assert.match(main?.line ?? "", /master CI: never started at 01:45Z on 11c80a0 \(The job was not started because recent account payments/);
  assert.match(r.parts.find((p) => p.name === "required check")?.line ?? "", /paid plan on a private repository/);
  assert.equal(r.parts.find((p) => p.name === "pinning")?.state, "ok");
  assert.equal(readCiCache(repo)?.cause, "never-started");
  assert.ok(gh.calls.length <= 6, `${gh.calls.length} gh calls`);
  assert.ok(gh.calls.every((c) => !(c[0] === "run" && c[1] === "list") || c.includes("--workflow") || c.includes("--limit")));
  // A second, main-only read takes the branch from the cache: no repo view; list, view and annotation.
  const again = fakeGh(billingAnswers);
  doctor(again, repo, { mainOnly: true, now: new Date("2026-11-28T02:40:00Z") });
  assert.equal(again.calls.some((c) => c[0] === "repo"), false);
  assert.equal(again.calls.length, 3);
});

test("B4: all green gives exit 0; a green main with runs stopped elsewhere is still a problem", () => {
  const repo = gitRepo();
  const green = {
    "repo view o/r": billingAnswers["repo view o/r"],
    "run list --repo o/r --workflow CI": { ok: true, out: JSON.stringify([listed(1, "success", "2026-11-28T01:00:00Z")]) },
    "run view 1": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 1, name: "gate", conclusion: "success", steps: [{ name: "x", conclusion: "success" }] }] }) },
    "run list --repo o/r --limit 1": { ok: true, out: JSON.stringify([listed(1, "success", "2026-11-28T01:00:00Z")]) },
    "api repos/o/r/rules/branches/master": { ok: true, out: JSON.stringify([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-ok" }] } }]) },
  };
  assert.equal(doctor(fakeGh(green), repo, { now: new Date("2026-11-28T02:00:00Z") }).code, 0);
  const stopped = { ...green, "run list --repo o/r --limit 1": { ok: true, out: JSON.stringify([listed(46104522806, "failure", "2026-11-28T03:31:00Z", "CI-B4-ci-doctor")]) }, "run view 46104522806": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 140854173322, name: "sit", conclusion: "failure", steps: [] }] }) }, "api repos/o/r/check-runs/140854173322/annotations": { ok: true, out: JSON.stringify([{ message: BILLING }]) } };
  const r = doctor(fakeGh(stopped), gitRepo(), { now: new Date("2026-11-28T03:40:00Z") });
  assert.equal(r.code, 1);
  assert.match(r.parts.find((p) => p.name === "runs")?.line ?? "", /CI runs are not starting in this repository: the newest run \(on CI-B4-ci-doctor\) at 03:31Z never started/);
});

test("B4: without gh, without a GitHub origin, or without a CI workflow, the doctor could not check and never says passed; a failed refresh keeps the last reading and backs off", () => {
  const repo = gitRepo();
  const offline = doctor(fakeGh({}), repo, { mainOnly: true, now: new Date("2026-11-28T02:00:00Z") });
  assert.equal(offline.code, 2);
  assert.match(offline.parts[0]?.line ?? "", /^could not read the default branch/);
  assert.equal(ciRefreshDue(readCiCache(repo), new Date("2026-11-28T02:10:00Z")), false, "a failed refresh backs off too");
  assert.equal(ciSessionLine(readCiCache(repo), new Date("2026-11-28T02:10:00Z")), null);
  const noRemote = doctor(fakeGh(billingAnswers), tmp("cidoc-plain"), { mainOnly: true });
  assert.match(noRemote.parts[0]?.line ?? "", /no GitHub remote/);
  const noCi = doctor(fakeGh({ "repo view o/r": billingAnswers["repo view o/r"], "run list": { ok: false, out: "could not find any workflows named CI" } }), gitRepo(), { mainOnly: true });
  assert.match(noCi.parts[0]?.line ?? "", /no workflow named CI in o\/r/);
  // A red reading is kept when a later refresh fails: the line does not go away because GitHub could not be reached.
  const red = gitRepo();
  doctor(fakeGh(billingAnswers), red, { mainOnly: true, now: new Date("2026-11-28T02:00:00Z") });
  doctor(fakeGh({}), red, { mainOnly: true, now: new Date("2026-11-28T02:31:00Z") });
  assert.match(ciSessionLine(readCiCache(red), new Date("2026-11-28T02:35:00Z")) ?? "", /never started/);
});

const cacheOf = (cause: CiCache["cause"], at: string): CiCache => ({ at, repo: "o/r", branch: "main", runId: 1, headSha: "5ca8299aaaa", createdAt: "2026-11-28T01:36:00Z", workflowName: "CI", cause, detail: cause === "failed" ? "check (ubuntu-latest): Run npm test" : "billing" });

test("B5: the session line appears only for a fresh red or stopped cache, and stays short", () => {
  const now = new Date("2026-11-28T03:00:00Z");
  assert.equal(ciSessionLine(cacheOf("failed", "2026-11-28T02:30:00Z"), now), "main CI: failed at check (ubuntu-latest): Run npm test on 5ca8299. Run ratchet ci doctor.");
  assert.match(ciSessionLine(cacheOf("never-started", "2026-11-28T02:30:00Z"), now) ?? "", /never started at 01:36Z/);
  for (const cause of ["cancelled", "timed-out", "other-red"] as const) assert.ok(ciSessionLine(cacheOf(cause, "2026-11-28T02:30:00Z"), now));
  for (const cause of ["passed", "running", "unknown"] as const) assert.equal(ciSessionLine(cacheOf(cause, "2026-11-28T02:30:00Z"), now), null);
  assert.match(ciSessionLine({ ...cacheOf("passed", "2026-11-28T02:30:00Z"), stopped: { runId: 2, createdAt: "2026-11-28T02:20:00Z", branch: "x", detail: BILLING } }, now) ?? "", /^CI runs are not starting/);
  assert.ok((ciSessionLine({ ...cacheOf("never-started", "2026-11-28T02:30:00Z"), detail: BILLING }, now) ?? "").length < 200);
  assert.equal(ciSessionLine(cacheOf("failed", "2026-11-27T20:00:00Z"), now), null, "older than 6 h");
  assert.equal(ciSessionLine(null, now), null);
});

test("B5: a refresh starts only with a GitHub origin and a stale cache, and one lock with a token lets one refresh run", () => {
  const now = new Date("2026-11-28T03:00:00Z");
  assert.equal(ciRefreshPlan(null, null, now), "no GitHub origin");
  assert.equal(ciRefreshPlan("o/r", null, now), "start");
  assert.equal(ciRefreshPlan("o/r", cacheOf("passed", "2026-11-28T02:45:00Z"), now), "fresh");
  assert.equal(ciRefreshPlan("o/r", cacheOf("passed", "2026-11-28T02:29:00Z"), now), "start");
  const repo = gitRepo();
  const token = takeCiLock(repo, new Date());
  assert.ok(token);
  assert.equal(takeCiLock(repo, new Date()), null, "a fresh lock is held");
  freeCiLock(repo, "someone-else");
  assert.ok(fs.existsSync(ciLockFile(repo)), "only the holder frees it");
  const later = takeCiLock(repo, new Date(Date.now() + 6 * 60 * 1000));
  assert.ok(later && later !== token, "a stale lock is taken over");
  freeCiLock(repo, token ?? "");
  assert.ok(fs.existsSync(ciLockFile(repo)), "the old holder cannot free the new lock");
  freeCiLock(repo, later ?? "");
  assert.equal(fs.existsSync(ciLockFile(repo)), false);
});

test("B5: the session start states a fresh red cache, starts no refresh while it is fresh, and says nothing when green", () => {
  process.env.RATCHET_HOME = tmp("cidoc-hook-home");
  delete process.env.RATCHET_CHILD;
  const repo = fs.realpathSync(tmp("cidoc-hook-repo"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  git("remote", "add", "origin", "https://github.com/o/r.git");
  setSwitch({ root: repo, enabled: true, mode: "enforce" });
  const context = (id: string): string => ((handle("SessionStart", { session_id: id, cwd: repo }) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "");
  writeJson(ciCacheFile(repo), { ...cacheOf("never-started", new Date().toISOString()), checkedAt: new Date().toISOString() });
  assert.match(context("b5a"), /main CI: never started at 01:36Z on 5ca8299 \(billing\)\. Run ratchet ci doctor\./);
  assert.equal(fs.existsSync(ciLockFile(repo)), false, "a fresh cache starts no refresh");
  writeJson(ciCacheFile(repo), cacheOf("passed", new Date().toISOString()));
  assert.doesNotMatch(context("b5b"), /CI:/);
});

test("B4 review 2: only a queued run waits for a runner, measured from its start; a broken workflow on one branch is not a stop; gate / ci-ok is an aggregator", () => {
  const now = new Date("2026-11-28T03:00:00Z");
  for (const status of ["waiting", "pending", "requested"]) assert.equal(classifyRun(withConclusion(status, null, "2026-11-27T00:00:00Z"), undefined, now).cause, "running", status);
  assert.equal(classifyRun({ ...withConclusion("queued", null, "2026-11-26T00:00:00Z"), startedAt: "2026-11-28T02:55:00Z" }, undefined, now).cause, "running", "a re-run queued 5 minutes ago");
  const viaGate: RunView = { ...neverStarted, jobs: [{ id: 7, name: "gate / test (ubuntu-latest)", conclusion: "failure", steps: [] }, { id: 8, name: "gate / ci-ok", conclusion: "failure", steps: [{ name: "x", conclusion: "failure" }] }] };
  assert.equal(classifyRun(viaGate, BILLING).cause, "never-started");
  const green = {
    "repo view o/r": billingAnswers["repo view o/r"],
    "run list --repo o/r --workflow CI": { ok: true, out: JSON.stringify([listed(1, "success", "2026-11-28T01:00:00Z")]) },
    "run view 1": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 1, name: "gate", conclusion: "success", steps: [{ name: "x", conclusion: "success" }] }] }) },
  };
  const broken = { ...green, "run list --repo o/r --limit 1": { ok: true, out: JSON.stringify([{ ...listed(5, "startup_failure", "2026-11-28T02:00:00Z", "feature"), workflowName: "Deploy" }]) } };
  assert.equal(doctor(fakeGh(broken), gitRepo(), { mainOnly: true, now }).parts.some((p) => p.name === "runs"), false, "startup_failure on a branch");
  const failedStep = { ...green, "run list --repo o/r --limit 1": { ok: true, out: JSON.stringify([listed(6, "failure", "2026-11-28T02:00:00Z", "feature")]) }, "run view 6": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 9, name: "test", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] }) } };
  assert.equal(doctor(fakeGh(failedStep), gitRepo(), { mainOnly: true, now }).parts.some((p) => p.name === "runs"), false, "an ordinary failed pull request");
});

test("B4 review 2: a failed refresh keeps the default branch it read", () => {
  const repo = gitRepo();
  doctor(fakeGh({ "repo view o/r": billingAnswers["repo view o/r"], "run list": { ok: false, out: "could not find any workflows named CI" } }), repo, { mainOnly: true, now: new Date("2026-11-28T02:00:00Z") });
  assert.equal(readCiCache(repo)?.branch, "master");
  const again = fakeGh({ "run list": { ok: false, out: "could not find any workflows named CI" } });
  doctor(again, repo, { mainOnly: true, now: new Date("2026-11-28T02:40:00Z") });
  assert.equal(again.calls.some((c) => c[0] === "repo"), false, "no second repo view");
});

test("B4 review 3: a job failing with no step for a branch's own reason is not a stop of the repository", () => {
  const now = new Date("2026-11-28T03:00:00Z");
  const green = {
    "repo view o/r": billingAnswers["repo view o/r"],
    "run list --repo o/r --workflow CI": { ok: true, out: JSON.stringify([listed(1, "success", "2026-11-28T01:00:00Z")]) },
    "run view 1": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 1, name: "gate", conclusion: "success", steps: [{ name: "x", conclusion: "success" }] }] }) },
    "run list --repo o/r --limit 1": { ok: true, out: JSON.stringify([listed(7, "failure", "2026-11-28T02:00:00Z", "feature")]) },
    "run view 7": { ok: true, out: JSON.stringify({ jobs: [{ databaseId: 70, name: "test", conclusion: "failure", steps: [] }] }) },
  };
  const ownReason = { ...green, "api repos/o/r/check-runs/70/annotations": { ok: true, out: JSON.stringify([{ message: "Error when evaluating 'strategy' for job 'test'." }]) } };
  assert.equal(doctor(fakeGh(ownReason), gitRepo(), { mainOnly: true, now }).parts.some((p) => p.name === "runs"), false);
  const billing = { ...green, "api repos/o/r/check-runs/70/annotations": { ok: true, out: JSON.stringify([{ message: BILLING }]) } };
  assert.equal(doctor(fakeGh(billing), gitRepo(), { mainOnly: true, now }).parts.some((p) => p.name === "runs"), true);
});
