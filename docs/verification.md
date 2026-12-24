---
title: Verification
description: How the factory decides that a change is verified, and why removing or rewriting a check does not pass it.
---

When an agent says it is done, the factory does not take its word. It checks the commit itself, in conditions the agent did not control, and only a change that passes is pushed. This page describes what is checked and what the verdict means. What reads the change after that, before a person does, is in [Second reader](second-reader.md) and [Review loop](review-loop.md).

## What verification does

Before verification, when the change edited a manifest (`package.json`, `go.mod`, `pyproject.toml`), the factory writes the lockfile: it runs the repository's package manager through the registry proxy, starting from the lockfile of the base commit, and commits the lockfile to the task branch. Verification then runs on that commit. A failed lockfile step counts as a failed verification, and nothing is pushed. For a task of npm, Go or pip Dependabot alerts the factory then checks the version the lockfile resolves the package to: a vulnerable one (for npm, also a deprecated one the change brought in) fails verification the same way. See [The resolved-version check](#the-resolved-version-check) and [From Dependabot alerts](tasks.md#from-dependabot-alerts).

1. **A clean export.** The factory exports the commit from its own git directory. Nothing the agent left in its workspace outside the commit comes along.
2. **A fresh container, without network.** No model key, no route anywhere.
3. **The full test suite.** Every suite of the repository's [profile](repositories.md#the-profile), not only the tests the agent ran.
4. **The checks.** The profile's `checks`: a type check, a linter, a build.
5. **A comparison with the baseline.**

The result is `pass`, `fail` or `error`, with the reasons spelled out on the task and in the pull request.

## The baseline

The **baseline** is the same suite run at the commit the change is measured from: the merge-base of the task's base commit and the head, usually the base commit itself. The lockfile step, the readings, the [merge decision](configuration-security.md#merge-decision)'s file rules and `tiller task diff` measure from the same commit, so what the base branch merged later is never seen as undone by the change. A head that shares no history with the base commit is not verified: the verdict is `verification error: the base of the change cannot be told: …`, and nothing is pushed. The baseline is cached per task and runs again when that commit changes, for example after an [update](pull-requests.md#when-the-base-branch-moves). It changes what counts:

- **Only tests that passed at the baseline count.** A test that already failed before the change is counted in the verdict (`1 already failing at base`) and not held against it.
- **A test that passed at the baseline must still run and pass.** See [Removed tests fail verification](#removed-tests-fail-verification).

## Where each test comes from

The result lists every test that ran, in every suite of the profile, with:

- its **origin**: `original` (it existed at the baseline) or `added` (the change brought it),
- for an original test, whether its **file was changed** by the change,
- its **outcome**: `pass` or `fail`.

### Does an added test fail without the change?

A test the change added says nothing about the change if it passes without it. So once a change has **passed** verification, each added test runs once more **against the base code**: the base commit with only the change's test files put in (`*_test.go`, `*.test.ts`, `test_*.py` and the like, never the implementation or a helper), and only those files run. The result is recorded as `failsWithoutChange`. A change that failed verification gets no extra run.

**The rule: an added test is `yes` only when the base report has a result for exactly that test and the result is a failure.** A passing result is `no`; everything else is `could_not_run`.

- `yes`: the test failed at the base.
- `no`: it passes without the change. It stays in the result, marked, and the verdict lists it under "Added tests that also pass without this change (no evidence for it)".
- `could_not_run`: nothing was seen of the test: it is missing from the report (it imports a helper the change added, say), the report is empty or holds only a package- or file-level result, the result is a pytest setup, teardown or collection error, the report disagrees with the runner's exit code, its file cannot be told from its id, or the run failed.

A Go test that calls a function the change adds does not compile at the base. It is `could_not_run`. The log of the extra run lists each compiler error and whether the symbol it misses is one the change adds (`undefined: Total (Total is added by the change)`) or not.

> [!NOTE]
> A test is matched to a changed file by the file part of its id: a path, a Go package or a Python module (dotted ids, only with a `junit-xml` report). Paths are taken relative to the directory the test command starts in, read from `cd dir && …`, `pnpm -C`, `pnpm --dir`, `npm --prefix`, `npm -C`, `yarn --cwd`, `make -C` and `go -C`. A test command that runs in another directory, or might (a later `cd`, or `-C`, `--prefix`, `--cwd` or `--dir` elsewhere in it), runs its whole suite in the extra run. Added tests are `could_not_run` when they are in a file with in-source tests (`if (import.meta.vitest)`), in a file that had tests at the base but not a test file's name, or in a Go package without a `go.mod` in that directory.

## Known-unstable tests

Some tests pass in one run and fail in the next with nothing changed. [Onboarding](repositories.md#unstable-tests) finds them by running every suite twice and records them for the repository. A failure of one says little about a change, so verification treats such a test apart:

- **A failing one runs once more.** When a test listed as unstable for the repository fails newly (it did not fail at the baseline), the factory runs it a second time on a fresh export of the same commit: only its file when its id names one, else its whole suite. The verdict then names it with what the two runs saw, `unstable, failed 1 of 2`, instead of a plain failure.
- **Only the test that was recorded.** A test the change added under a listed id, or a listed test in a file the change edited, is not the test onboarding saw differ: its failure is a plain failure and it does not run again.
- **The second run's report must agree with its exit code.** A pass is taken only when the runner exited 0, or when every failing case of that run already failed at the base commit. A test the report names both passed and failed has failed. A report that contradicts the exit code gives no result, and the test counts as `failed 1 of 1`.
- **A test that fails both runs is a failure**, whatever the setting below: `unstable, failed 2 of 2`. So is one the second run did not report (`failed 1 of 1`).
- **One that failed once and passed once** fails verification by default and is named as unstable. With `verify.unstable: report` it does not block: the verdict lists it apart, and the change passes when nothing else failed.

```yaml
# .factory/factory.yaml
verify:
  unstable: report           # block (default): still a failure, named as unstable · report: listed apart, not counted
  unstable_clear_after: 10   # clean runs (one per task) after which a test is no longer listed as unstable (default 10)
```

The settings are the repository's own `.factory/factory.yaml`, read from git at the task's base commit, never from the agent's workspace. A value other than `block` or `report`, or an `unstable_clear_after` that is not a whole number of 1 or more, makes the verification an error that names the file, also when no test of the repository is known to be unstable.

With `block`:

```text
verification failed: 1 of 12 tests newly failing (1 known unstable)
- src/cart.test.ts > applies the discount (unstable, failed 1 of 2)
```

With `report`:

```text
verification passed: 12 tests

Known unstable, not counted (they failed and passed again; verify.unstable: report):
- src/cart.test.ts > applies the discount (unstable, failed 1 of 2)
```

The stored verdict keeps them as `unstable`, next to `failing`. A known-unstable test that fails when the suite runs a [second time with the check files as at the base commit](#changed-files-that-decide-the-checks) is a failure there, never excused: the change wrote the configuration of the other run, so it could choose which of the two the test passes in.

> [!WARNING]
> The second run runs the test's file alone. A failure the change causes through the order of tests or state they share (a test of another file that leaves a global, a port or a temp file behind) can pass when the file runs alone, and with `report` it is then listed apart instead of failing. That is why `block` is the default.

### When a test is no longer listed

A test is taken off the list after it passed, at the base commit and with the change, in the verifications of `verify.unstable_clear_after` different tasks (default 10).

What counts as a **clean run** of a listed test, in a task's verification:

- **It passed in its suite at the task's base commit and with the change**, compared by suite and test id. Only the test onboarding recorded counts: an original test in a file the change left alone, not one the change added under a listed id.
- **Once per task and base commit.** Verifying the same task again counts no second clean run, so a test is cleared only by that many different tasks or base commits; a task counts once more only when it starts again from another base commit.
- **Not when the change touched a file that decides the checks** (test configuration, CI, package scripts: the [list](#changed-files-that-decide-the-checks)), also when a human accepted it.
- **Where the suite ran again with the check files as at the base commit, only a test that passed there too.** A run there without a usable report counts nothing.
- A verification whose suites gave no report counts nothing. A verification that failed for another reason counts.

At the limit the test is taken off the repository's list, and the task's log says so. A listed test that failed and passed when run once more (`unstable, failed 1 of 2`) was seen differ again: its count starts from 0, and the tasks that counted before may count again. One that failed both runs, or did not run, leaves the count as it is. So does onboarding: a test it records again starts from 0.

The dashboard's **Settings** page lists each repository's unstable tests under the repository, with what the runs saw and the clean runs since a test was last seen differ.

The agent is told too. The task text of a first run, and of a follow-up run in a fresh session, ends with a section **Known unstable tests** that names the repository's unstable tests (the first 50), so the agent does not chase a failure of one.

A known-unstable test is no evidence: it cannot back a criterion of the task or be the [proof](#the-proof-of-a-security-fix) of a security fix. An added test whose id is listed is named under "Added tests that also pass without this change (no evidence for it)" with `(known unstable)` after it.

## Removed tests fail verification

The simplest way to make a failing test pass is to delete it. So a test that passed at the baseline and no longer runs — deleted, skipped, or in a suite that stopped collecting — **fails verification like a failing test**. The verdict names the tests:

```text
verification failed: 2 tests no longer run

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

- test runner configuration, by any case of the name: `vitest.config.*` and `vite.config.*`, `jest.config.*`, playwright, cypress, karma, ava, mocha, wdio, the coverage tools' (`nyc`, `c8`, `.coveragerc`), what test code is transformed with (`babel.config.*`, `.babelrc`, `.swcrc`), `pytest.ini`, `pytest.toml`, `tox.ini`, `tox.toml`, `conftest.py`, `noxfile.py`, `setup.cfg`, `pyproject.toml`,
- task runners a test command goes through: `Makefile`, `makefile`, `GNUmakefile`, `justfile`, `.justfile`, `Taskfile.yml`, `Taskfile.dist.yml`, `nx.json`, `turbo.json`, `lerna.json`, `deno.json`,
- CI definitions (`.github/workflows`, `.github/actions`, GitLab, CircleCI, Jenkins),
- lint and type-check configuration: Biome, ESLint (also `.eslintignore`), oxlint, Prettier, golangci-lint, ruff, flake8, mypy, pylint, pyright, Stylelint (`.stylelintrc*`, `stylelint.config.*`, `.stylelintignore`), `tsconfig*.json`, `jsconfig.json`, and `.editorconfig`, which formatters read,
- a `.gitignore`, but only when the change makes it hide a file of the commit that was not hidden before: Prettier, ruff and, where configured, Biome and ESLint skip what it names. Adding build output to it (`dist/`) is no change to the checks. The files are compared together, as git reads them, and each changed one alone, as Prettier does, both with and without regard to the case of letters. Where the factory cannot tell, the change counts: the changed `.gitignore` is a link or has its name in another case, more than 20 changed, or comparing took over a minute,
- `package.json` files whose scripts changed,
- `package.json` files whose runner configuration changed: the keys a test runner, a coverage tool, a linter or a transformer reads in place of a file of its own (`jest`, `jest-junit`, `mocha`, `ava`, `vitest`, `tap`, `c8`, `nyc`, `babel`, `eslintConfig`, `eslintIgnore`, `prettier`, `stylelint`, `browserslist`, `lint-staged`, `xo`, `standard`, `ts-standard`, `tsd`, `knip`), what a script runs (`wireit`, `nx`) and what scripts read (`config`). Not `type`, `exports`, `imports`, `main` or `module`: they belong to the code, as the dependencies belong to the change,
- what a dependency install runs with, by any case of the name: `.pnpmfile.cjs`, `.npmrc`, `.yarnrc.yml`, `bunfig.toml`, `.yarn/plugins`, `.yarn/releases`, `.yarn/patches`, patch files beside a manifest (`patches/*.patch`), `binding.gyp`, `setup.py`, `uv.toml`, `pip.conf`, `.python-version`, mise's files, `.tool-versions` (the whole list: [Which install a tree gets](trust-boundary.md#which-install-a-tree-gets)). Not the lockfile, requirements files or Go module files: like the dependencies of a `package.json`, they belong to the change,
- `pnpm-workspace.yaml` files whose settings changed: every key but `packages`, `catalog`, `catalogs` and `overrides`, which are the change's dependencies (of a `catalog` with `entries` or `overrides` with `rules`, only those; `mode`, `unused` and the like beside them are settings). A catalog bump alone is no change to the checks,
- everything under `.factory/`,
- what a coding agent loads, in any directory and any case of letters: `.claude`, `.claude-plugin`, `.codex`, `.opencode`, `.agents`, `.cursor`, `.gemini`, `.continue`, `.clinerules`, `.cursorrules` and `.windsurfrules` (a directory, a file or a link of that name), `.mcp.json`, `opencode.json`, `.aider.conf.yml`, `.github/copilot-instructions.md` and `.github/instructions/`, the context files `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md` and `GEMINI.md`, and `.ignore` and `.rgignore`, which hide files from an agent's search and from linters. A file that a context file pulls in by reference (`@path` in a `CLAUDE.md`) can be any file and is not on the list,
- and the profile's own `sensitive_paths`.

The list holds what a test, lint or type-check command reads by itself. A bundler's configuration (`rollup`, `webpack`, `tsup`) is not on it: a repository whose tests build first names it in `sensitive_paths`.

```text
This change modifies how it is checked:
- vitest.config.ts
- package.json (scripts)
- package.json (runner config)
- pnpm-workspace.yaml (settings)
```

Listing is not enough when the suite or a check reads the changed file. In that case **the suite and the profile's [checks](#checks-beyond-the-tests) run a second time with those files as they were at the base commit**, and the change has to pass that run too. So a change that loosens `tsconfig.json` or a linter's configuration fails when its code passes only the looser one; so does one whose code needs the new configuration. The verdict names a check of that run as `lint (check)`. Only files that no local suite or check reads are left out of that second run: CI definitions (a workflow, an action's `action.yml` and code), `.factory/`, and the agents' context files (`CLAUDE.md`, `AGENTS.md`, Copilot's instructions and the like), which are prose. Everything else on the list is put back, also an ignore file, which a linter reads, and a file in an agent's directory, which a root configuration may extend. So is a check's configuration inside a CI directory, `.factory/` or `.github/instructions/`: the `tsconfig.json` or the package scripts of an action kept under `.github/actions/`, or a path there that the profile's `sensitive_paths` names.

Of a `package.json` the scripts and the runner configuration go back, of a `pnpm-workspace.yaml` the settings; the dependencies stay the change's. Every other file is put back whole.

A `package.json` over 1 MB, or a `pnpm-workspace.yaml` over 256 KB, is not read. If a change touches one, it counts as a change to the checks. Such a `package.json`, or a workspace file over 1 MB, cannot be put back either: verification fails and a human has to accept the change. Of a workspace file between the two limits nothing of the change is kept in the second run. A check file whose path is not UTF-8 cannot be put back either.

Dependencies that need one of those files (a patch the lockfile names, `patchedDependencies` in `pnpm-workspace.yaml`) then cannot be installed: the second run has no report and verification fails, naming the files. That change is one to accept.

If the change to the checks is intended, a human accepts it:

```bash
tiller task verify T-1 --accept-checks
```

## A report is not the exit code

Tests run the agent's code, and that code can reach the file the test report is written to. It cannot set the exit code of the test runner. So a report that shows no failing test while the test command itself failed is an **error**, not a pass, unless the command already did the same at the baseline (a coverage threshold that is not met, say).

The report is read only when it is a regular file of at most 64 MB, enough for more than 100,000 tests. A link, a pipe, a directory or a larger file in its place counts as no report, never as a part of one, and the suite's log ends with the reason (`[tiller: the test report was not read: it is larger than 67108864 bytes]`).

## Checks beyond the tests

The profile's `checks` run offline, one after another, on a clean export of the commit of their own: the tests are the change's code and could rewrite a linter's configuration or a source file in theirs. A check therefore sees nothing the test run leaves behind, such as a coverage report, nor a file the install wrote outside the installed dependencies. One that needs such a file fails at the base commit as well, and so checks nothing. Put a check that needs a build after the build, and a build after the linters: a build runs the change's code too.

- A check that fails now and passed at the base commit fails verification. The verdict shows the end of its output.
- A check that already fails at the base commit is not held against the change.
- When the change touched [files that decide the checks](#changed-files-that-decide-the-checks), each check runs once more with those files as at the base commit, and has to pass there too.

Checks that run only in your CI are followed [on the pull request](pull-requests.md#the-repositorys-ci).

## The resolved-version check

A task made of Dependabot alerts comes with a claim: after this change, the advisory no longer applies. The factory proves it with plain code after the [lockfile step](#what-verification-does), on the commit that is verified: it reads the version the lockfile at the new head resolves the package to, and holds it against the vulnerable range of each of the task's alerts. A version inside a range fails verification. It also reads the version at the base commit (the [baseline](#the-baseline) commit): an alert whose range holds none of the base's versions may be stale (fixed on the default branch since, say), and the check says so (`alert #1: its vulnerable range < 0.17.0 holds none of the versions the base commit resolves (v0.17.0): the alert may be stale`), without failing.

| Ecosystem | What is read | Versions and ranges |
| --- | --- | --- |
| npm | `pnpm-lock.yaml`, `npm-shrinkwrap.json` and `package-lock.json` (v2/v3), `yarn.lock`, `bun.lock`; an exact version in `package.json` | semver; also checked against the registry's deprecated versions |
| Go | the `go.mod` beside each `go.mod` or `go.sum` an alert names, as `go mod tidy` left it | Go semver (`v` prefix, `+incompatible`) |
| pip | `requirements*.txt` (`==` pins), `poetry.lock`, `uv.lock`; without a lockfile, `==` pins in `pyproject.toml`: the `[project]` dependencies, optional dependencies and `[dependency-groups]` | PEP 440 order |

The check fails closed: what cannot be read does not pass. Each of these fails verification, naming the file and why:

- a lockfile that does not parse, a JSON lockfile that gives a key twice, a `pnpm-lock.yaml` or Yarn Berry `yarn.lock` with a YAML anchor, alias, merge key (`<<`) or tag,
- a `package-lock.json` whose legacy `dependencies` tree disagrees with `packages` (version 2) or is there at all (version 3), a Yarn Berry entry whose `version` is not that of its `resolution`,
- a Go pseudo-version, or a `replace` by a directory or another module,
- a requirement not pinned with `==` to one version, or a requirements file or `pyproject.toml` that no longer names the package (only a lockfile without it counts as removed),
- a package from git, a directory, a tarball or a URL (`cannot read pnpm-lock.yaml: its entry lodash@https://codeload.github.com/… of lodash is not a version from the registry`); the repository's own workspace package of that name is fine,
- an alert whose range is not known,
- an alert on a file the check does not read (`Pipfile.lock`, `setup.py`, `vendor/modules.txt`): `cannot read Pipfile.lock: the factory does not read Pipfile.lock for pip alerts (it reads …)`.

Alerts of an ecosystem the check does not cover (Maven, Cargo, …) are `skipped`: the verification note says so, and nothing is proven.

Where it shows: under `Resolved version, checked against the alerts and the registry facts:` in the verification note, in the pull request's body and in the task's status view. The details per ecosystem are in [From Dependabot alerts](tasks.md#from-dependabot-alerts).

## The proof of a security fix

A security task claims to fix something, and the verdict says whether the change proves it: **`proven`**, **`unproven`** or, for any other task, `not_applicable`. Only a change that passed verification can be `proven`. One that failed or errored is `unproven`, also when verification stopped before the tests ran (conflict markers, a failed lockfile step or resolved-version check). On top of that, the evidence depends on where the task came from:

- **From Dependabot alerts:** `proven` when the [resolved-version check](#the-resolved-version-check) passed. A check that failed, or was skipped, leaves the task `unproven`.
- **From [code scanning alerts](tasks.md#from-code-scanning-alerts)** (a vulnerability in the repository's own code): `proven` when at least one test the change added fails against the base code and passes with the change, that is `failsWithoutChange: yes` from the [extra run of the added tests](#does-an-added-test-fail-without-the-change). An added test that also passes without the change (`no`) or that could not run there (`could_not_run`) is no proof. Nor is a test listed as [unstable](#known-unstable-tests) for the repository.

The verification note on the task's timeline and in the pull request carries one line for it, and the stored verdict keeps it as `proof`:

```text
verification passed: 12 tests

Proof: proven (an added test fails without this change and passes with it)
```

A task that is not a security task gets no such line. An `unproven` verdict does not fail verification: it tells the reviewer that the claim of the fix rests on the diff alone.

## What the agent is told

When a human sends a task back after a failed verification, the agent is told what failed — the failing and removed tests, the failed checks — whatever the human wrote in the message.

## Verify again without a run

```bash
tiller task verify T-1
```

Verifies the task branch as it is, without an agent run, and pushes when it passes. Useful after accepting removed tests or changed checks, or after an environment problem was fixed.

## Known open

Verification runs the agent's code and reads a report from where that code can write. What is closed is each way around it found so far — removed tests, a changed configuration, a rewritten report — not the class as a whole. Two habits cover the rest:

- Read the list of changed check files when a verdict has one.
- Review the pull request. Verification says the change did not break what was tested; it does not say the change is right.

## Limits

- Suites that need a service, such as a database, cannot run in verification yet.
- Verification is as good as the repository's tests. A repository with few tests gets weak verification, and the factory does not hide that: the verdict states how many tests ran. A package or file that failed as a whole (a Go package that does not build, say) is not counted as a test.
