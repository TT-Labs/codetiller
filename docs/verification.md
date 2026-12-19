---
title: Verification
description: How the factory decides that a change is verified, and why removing or rewriting a check does not pass it.
---

When an agent says it is done, the factory does not take its word. It checks the commit itself, in conditions the agent did not control, and only a change that passes is pushed. This page describes what is checked and what the verdict means.

## What verification does

Before verification, when the change edited a manifest (`package.json`, `go.mod`, `pyproject.toml`), the factory writes the lockfile: it runs the repository's package manager through the registry proxy and commits the lockfile to the task branch. Verification then runs on that commit. A failed lockfile step counts as a failed verification, and nothing is pushed. For a task of npm Dependabot alerts the factory then checks the version the lockfile resolves the package to: a deprecated or vulnerable one fails verification the same way. See [From Dependabot alerts](tasks.md#from-dependabot-alerts).

1. **A clean export.** The factory exports the commit from its own git directory. Nothing the agent left in its workspace outside the commit comes along.
2. **A fresh container, without network.** No model key, no route anywhere.
3. **The full test suite.** Every suite of the repository's [profile](repositories.md#the-profile), not only the tests the agent ran.
4. **The checks.** The profile's `checks`: a type check, a linter, a build.
5. **A comparison with the baseline.**

The result is `pass`, `fail` or `error`, with the reasons spelled out on the task and in the pull request.

## The baseline

The **baseline** is the same suite run at the commit the task started from. It is computed once per task and cached. It answers the question "what was true before this change", and it changes what counts:

- **Only tests that passed at the baseline count.** A test that already failed before the change is listed as known and not held against it.
- **A test that passed at the baseline must still run and pass.** This is the rule the next section is about.

When a task is [updated](pull-requests.md#when-the-default-branch-moves) to a newer default branch, the baseline is taken again at the new base.

## Where each test comes from

The result lists every test that ran, in every suite of the profile, with:

- its **origin**: `original` (it existed at the baseline) or `added` (the change brought it),
- for an original test, whether its **file was changed** by the change,
- its **outcome**: `pass` or `fail`.

### Does an added test fail without the change?

A test the change added says nothing about the change if it passes without it. So once a change has **passed** verification, each added test runs once more **against the base code**. This is the base commit with only the change's test files put in, and only those files run. Test files are `*_test.go` for Go, and `*.test.ts`, `test_*.py` and the like elsewhere; the implementation or a helper never goes in. The files are copied as git has them, byte for byte and with their executable bit, so a binary fixture or a test script still works. Each added test is recorded as `failsWithoutChange`. A change that failed verification goes back to the agent anyway: there is no extra run, and the field is not set.

**The rule: an added test is `yes` only when the base report has a result for exactly that test and the result is a failure.** A passing result is `no`; everything else is `could_not_run`.

- `yes`: the test failed at the base.
- `no`: it passes without the change. It stays in the result, marked, and the verdict lists it under "Added tests that also pass without this change (no evidence for it)".
- `could_not_run`: nothing was seen of the test. It is missing from the report (it imports a helper the change added, say), the report is empty (a runner that found no files exits 0 and reports nothing), only a package- or file-level result is there (such results are not recorded as tests), the result is a JUnit `<error>` outside the test's call (pytest's setup, teardown or collection errors, a missing fixture say; any other `<error>`, and a `<failure>`, is a failure), the report disagrees with the runner's exit code (failed with no failure reported, or passed with one), its file cannot be told from its id, or the run failed.

A Go test that calls a function the change adds does not compile at the base. Nothing was seen of it, so it is `could_not_run`, like a test that misses the base build for any other reason. The log of the extra run lists each compiler error and whether the symbol it misses is one the change adds (`undefined: Total (Total is added by the change)`) or not.

The time of this run is reported apart from the main verification, also when the run failed.

> [!NOTE]
> A test is matched to a changed file by the file part of its id: a path, a Go package or a Python module. Go ids and Python classnames are relative to the directory the test command runs in, so that directory is stripped from the changed paths before matching. The directory is read from the start of the command: `cd py && …`, `cd py; …`, `(cd py && …)`, `pnpm -C web` or `pnpm --dir web`, `npm --prefix web`, `yarn --cwd web`, `make -C dir` and `go -C dir`. An id that names a path exactly is that file; it goes into the base tree when its name is a test file's (`*.test.ts`, `test_*.py`, under `tests/` and the like) or when it had no tests at the base, so `a_test.ts` or `login.e2e.ts` added by the change are used. A file that had tests at the base under a name that is not a test file's, or one with in-source tests (`if (import.meta.vitest)`), is implementation and stays out: its added tests are `could_not_run`. A Go package is the module path from that directory's `go.mod` plus the package directory, exactly. Without a `go.mod`, or for a package at no changed `*_test.go`, the added tests are `could_not_run`. A dotted id is read as a Python module only in a suite with a `junit-xml` report, so `test_x.spec.ts` of a vitest suite is never matched to `test_x.py`. A test command that runs in another directory runs its whole suite in the extra run, as the file paths are relative to the repository root. So does a command that might change directory in a way that cannot be told (a `cd` further on, `-C`, `--prefix`, `--cwd` or `--dir` elsewhere). Otherwise the paths are shell-quoted into `{{files}}`.

## Removed tests fail verification

The simplest way to make a failing test pass is to delete it. So a test that passed at the baseline and no longer runs — deleted, skipped, or in a suite that stopped collecting — **fails verification like a failing test**. The verdict names the tests:

```text
verification failed

No longer run (passed before this change):
- src/cart.test.ts > applies a percentage discount
- src/cart.test.ts > rejects a negative quantity
```

Renames are told apart. A file that kept its number of tests lost none: its renamed tests are listed, not failed.

Sometimes removing a test is right — the behaviour it checked is gone on purpose. Only a human can say so:

```bash
tiller task verify T-1 --accept-removed
```

The button on the task does the same. The tests the last verification found removed may then go, and verification runs again.

## Changed files that decide the checks

A change can also alter how it is checked: a test configuration that excludes a directory, a package script that no longer runs the linter, a CI workflow, a custom reporter.

The factory keeps a list of such files and reports every changed one in the verdict, in the pull request and on the task:

- test runner configuration (vitest, jest, playwright, pytest, tox and others),
- `Makefile`, `justfile`, `Taskfile`,
- CI definitions (`.github/workflows`, `.github/actions`, GitLab, CircleCI, Jenkins),
- lint and type-check configuration (Biome, ESLint, golangci-lint, `tsconfig`),
- `package.json` files whose scripts changed,
- everything under `.factory/`,
- and the profile's own `sensitive_paths`.

```text
This change modifies how it is checked:
- vitest.config.ts
- package.json (scripts)
```

Listing is not enough when the suite itself reads the changed file. In that case **the suite runs a second time with those files as they were at the base commit**, and the change has to pass that run too. A reporter the change wrote cannot vouch for the change.

If the change to the checks is intended, a human accepts it:

```bash
tiller task verify T-1 --accept-checks
```

## A report is not the exit code

Tests run the agent's code, and that code can reach the file the test report is written to. It cannot set the exit code of the test runner. So a report that shows no failing test while the test command itself failed is an **error**, not a pass.

## Checks beyond the tests

The profile's `checks` run on the same clean export, offline.

- A check that fails now and passed at the base commit fails verification. The verdict shows the end of its output.
- A check that already fails at the base commit is not held against the change.

This is what your CI would otherwise be the first to say, said before anything is pushed. Checks that run only in your CI are followed [on the pull request](pull-requests.md#the-repositorys-ci).

## What the agent is told

When a human sends a task back after a failed verification, the agent is told what failed — the failing and removed tests, the failed checks — whatever the human wrote in the message. The human does not have to paste the verdict.

## Verify again without a run

```bash
tiller task verify T-1
```

Verifies the task branch as it is, without an agent run, and pushes when it passes. Useful after accepting removed tests or changed checks, or after an environment problem was fixed.

## Second reader

Tests cannot say everything. Code can satisfy a test without implementing the behaviour, and a change can pass every check and still be something a maintainer would not merge.

When enabled, a **second reader** runs after a change passes verification: a read-only agent in a session of its own, on a clean export of the commit, without editing tools and without the transcript of the run that wrote the change. It reads on the task's model unless `review.model` names another one. It reads the diff against the task and reports findings of two kinds:

- code that works on the checks instead of on the behaviour,
- what a maintainer would ask to change although the tests pass.

Each finding is either a `change` — the reader would not approve without it — or a `note`.

The reader sees only the diff, so it is also told what the factory itself did after the agent's run. When the [lockfile step](#what-verification-does) committed lockfiles that are in the diff (in this delivery or an earlier review round), the prompt lists each file with the command that wrote it and the commit. It says that these files came from the package manager through the registry proxy, not from the agent, so integrity hashes and resolved entries need no check by hand. The reader still judges whether the manifest change that caused them is right. For a task of npm Dependabot alerts, the prompt also carries the result of the resolved-version check (allowed, target) when the check passed or failed, so the reader does not work it out again. A skipped check is left out. The section's heading names only what is there: what the factory wrote, what it checked, or both. Without either, the prompt has no such section.

By default the second reader is **advisory**. Its findings are shown on the task and in the pull request and never block anything, because it is an agent reading text an agent wrote. Treat it as a reviewer's first pass, not as a gate.

### A review round before the pull request

With `fix: auto` the reader's concerns go back to the agent before anyone sees a pull request:

1. The change passes verification and the reader reads it.
2. If the reader has concerns, the task has no pull request yet, and rounds are left, nothing is pushed. The concerns become the agent's next message and a run is queued. Notes are not sent.
3. That run is delivered the same way: verification, a new reading, and then the draft pull request, with the last reading and the number of rounds in its description.

When the rounds are used up, the reader has only notes or no findings, or the reader itself fails, the pull request opens as usual. Once a pull request exists, the reader is advisory again: rounds after that are a human's `/tiller` comments.

> [!NOTE]
> `fix: auto` sends text an agent wrote back to an agent. The reader is read-only and the fixing agent runs in its sandbox as always; the human still reviews the pull request. Each round costs one reading and one run.

```yaml
# tiller.yaml
factory:
  review:
    enabled: true
    model: claude-opus-5-5   # optional; default: the task's model
    fix: auto                # off (default): advisory · auto: concerns go back to the agent
    max_rounds: 1            # review rounds before the pull request opens
```

A repository can override any of these in its own `.factory/factory.yaml`, which wins field by field. It is read from git at the task's base commit, never from the agent's workspace:

```yaml
# .factory/factory.yaml
review: { fix: off }
```

```bash
tiller task review T-1                          # run it on its own; nothing is recorded on the task
tiller task review T-1 --base <sha> --head <sha>
```

## Known open

Verification runs the agent's code and reads a report from where that code can write. What is closed is each way around it found so far — removed tests, a changed configuration, a rewritten report — not the class as a whole. Two habits cover the rest:

- Read the list of changed check files when a verdict has one.
- Review the pull request. Verification says the change did not break what was tested; it does not say the change is right.

## Limits

- Suites that need a service, such as a database, cannot run in verification yet.
- Verification is as good as the repository's tests. A repository with few tests gets weak verification, and the factory does not hide that: the verdict states how many tests ran. A package or file that failed as a whole (a Go package that does not build, say) is not counted as a test.
