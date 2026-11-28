# Changelog

Notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.3.0] - 2026-11-28

Run `ratchet install` again after updating, so the installed copy the hooks run has these changes.

### Changed
- `ratchet ci init` writes a caller that runs once per change. A push runs CI only on the default branch, and pull requests and the merge queue run it for the rest. Pushes to one pull request share a concurrency group, so a newer push cancels the older run. A run on the default branch is never cancelled. The default branch is read from origin, or from GitHub through `gh`; if neither can tell, `ci init` refuses and asks for `--default-branch`. `--push-branches all` keeps a run for a push to any branch.
  - After you re-run `ci init`, pushes to other branches and tags no longer run CI on their own. If you tag commits outside the default branch, keep `--push-branches all`: `release.yml` refuses a tag without a passing `ci-ok`.
- `ratchet ci codeql` writes CodeQL for pull requests, pushes to the default branch, and weekly.

### Added
- `ratchet ci doctor`: a read-only check of the default branch's last CI run (never started, failed, cancelled, timed out), whether `ci-ok` is required, and whether the gate is pinned. It exits 0 when all is well, 1 on a problem, and 2 when it could not check. At session start, a line says when main CI is red or stopped.
- The launch gate logs each decision to `launch.jsonl` and counts idle helper processes apart. `ratchet launchgate --report` shows decisions by hour and the best hours to launch.
- The gate's `docs-skip` input, off by default. When it is on, lint and tests are skipped for a change that touches only Markdown files and LICENSE; Ratchet's checks still run, and a code file renamed to `.md` counts as code. With it off, nothing changes and no extra job runs. The gate has a new output, `code`. `ratchet ci init --docs-skip` sets the input; leave it off if a test reads Markdown, and use it only with a gate pin that has the input.

### Fixed
- A turn-end test that times out while the machine was already busy keeps its mapping. The timeout is noted, and the test runs again when its files change.
- On Windows, a turn-end command that times out no longer leaves child processes running. Its whole process tree is stopped.

## [0.2.2] - 2026-11-27

### Fixed
- The gate's `ratchet` job cannot read its own commit inside a called workflow, so it stopped. Callers now name it with `ratchet-package`, and `ratchet ci init` writes that, pinned to the gate's commit, for a project with `.ratchet/config.json`. [docs/CI.md](docs/CI.md) says so.

## [0.2.1] - 2026-11-27

### Added
- `ratchet check --base <ref> [--checks a,b]`: the turn-end checks (syntax, project rules, escape hatches, and the project's checks, built-ins included) on everything changed since a commit. Any finding fails. It is for CI, so a change made by hand meets the same checks as an agent's turn.
- The reusable gate's `ratchet-check` input runs it in CI, reading the project config from `.ratchet/`. A commit trailer `Ratchet-Allow-Protected: <glob>` allows a deliberate re-record. See [docs/CI.md](docs/CI.md).

## [0.2.0] - 2026-11-27

Run `ratchet install` again after updating: it brings the new built-in checks to the installed copy the hooks run, and adds two hook entries (seven in all).

### Added
- Built-in checks, which Ratchet runs itself instead of a shell command:
  - `builtin:lf` fails a changed file that git would store with carriage returns. It reads attributes and `core.autocrlf`, and skips binaries, `eol=crlf` files and links.
  - `builtin:protected` fails any change in the session to recorded references such as fixtures, golden files or snapshots, committed or not. A re-record needs `ratchet allow-protected --path <glob> --minutes <n>`, which gives a timed allowance and logs it.
  - `builtin:generated` checks that committed build output still matches its sources. It builds into a temporary folder, never into the working tree.
- `ratchet init` finds more checks and tries each one once:
  - lint, check, type-check and format-check scripts in nested packages;
  - ruff and mypy from `pyproject.toml`;
  - the LF check;
  - protected checks for `fixtures`, `__snapshots__`, `golden` and `testdata` folders.
- Subagents:
  - Ratchet records which files a subagent wrote, with new SubagentStart and SubagentStop hooks.
  - While a background agent is still running, a failure in the agent's own files is reported as pending instead of holding the parent's turn. It holds once the agent stops, or if it is still pending with nothing changed.
- CI for any project ([docs/CI.md](docs/CI.md)):
  - reusable workflows `gate.yml` (lint, test matrix) and `release.yml` (refuses a tag that did not pass `ci-ok`, builds per system, checks the version, checksums, attestation, verified downloads, dry-run rehearsal);
  - `ratchet ci init`, which writes the caller and the ruleset that requires `ci-ok`, and checks that the gate is at the commit it pins;
  - `ratchet ci codeql` and `ratchet ci blame-ignore`.
- Tests that catch more ([docs/TESTING.md](docs/TESTING.md)):
  - `src/modelcheck.ts`, bounded exhaustive model checks with shrinking and reachability;
  - `ratchet mutate`, which breaks a file on purpose in a temporary copy and lists the breaks the test misses.
- `ratchet status --brief`: house rules to paste into a subagent's brief.

### Changed
- `ratchet rule add` refuses a pattern that must match a carriage return, since rules see lines already split, and `rule list` marks stored ones.
- A check-only formatter script (`biome format`, `--check`) and output redirects such as `2>&1` no longer stop a script from being offered as a check.
- Every action in the shipped workflows is pinned to a commit.

### Fixed
- A build that runs out of time is stopped with every process it started, not only its shell.

## [0.1.1] - 2026-11-22

### Added
- The `ratchet` command as an npm package: `npm install -g github:kootru-repo/trust-ratchet && ratchet install`.
- `ratchet --version`; `ratchet help` now opens with the commands to start with and goes to standard output.
- `npm run demo` and [docs/EXAMPLE.md](docs/EXAMPLE.md): what the agent is told, without Claude Code.
- macOS in CI. Licence headers and AUTHORS.md.

### Changed
- An unknown command is named, with the usage of that command when there is one, in place of the whole command list.

### Fixed
- Linux and macOS: removing a dependency link, and a missing command under `sh` is "could not run", not a failure.

## [0.1.0] - 2026-11-22

First public release, under AGPL-3.0.

### Added
- The coding harness for Claude Code: checks after each edit and before each turn ends, `advise` and `enforce` modes, rules from corrections with a census, the escape-hatch ceiling, the comments constraint.
- The autonomous loop (`auto`), with `level`, `lessons`, `limits`, `measure`, `dashboard`, `backtest` and `guides`.
- Code review: `review`, `review-commit`, `review-work`, with language packs for TypeScript and Python and optional reproduction of findings.
- Experimental: the swarm modules, property testing, and the small tools `launchgate`, `gates`, `decisions`, `drivers`, `tokens`.
