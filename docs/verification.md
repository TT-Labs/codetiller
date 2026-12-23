---
title: Verification
description: How the factory decides that a change is verified, and why removing or rewriting a check does not pass it.
---

When an agent says it is done, the factory does not take its word. It checks the commit itself, in conditions the agent did not control, and only a change that passes is pushed. This page describes what is checked and what the verdict means.

## What verification does

Before verification, when the change edited a manifest (`package.json`, `go.mod`, `pyproject.toml`), the factory writes the lockfile: it runs the repository's package manager through the registry proxy, starting from the lockfile of the base commit, and commits the lockfile to the task branch (what that means for a lockfile the agent edited is in [From Dependabot alerts](tasks.md#from-dependabot-alerts)). Verification then runs on that commit. A failed lockfile step counts as a failed verification, and nothing is pushed. For a task of npm, Go or pip Dependabot alerts the factory then checks the version the lockfile resolves the package to: a vulnerable one (for npm, also a deprecated one) fails verification the same way. See [The resolved-version check](#the-resolved-version-check) and [From Dependabot alerts](tasks.md#from-dependabot-alerts).

1. **A clean export.** The factory exports the commit from its own git directory. Nothing the agent left in its workspace outside the commit comes along.
2. **A fresh container, without network.** No model key, no route anywhere.
3. **The full test suite.** Every suite of the repository's [profile](repositories.md#the-profile), not only the tests the agent ran.
4. **The checks.** The profile's `checks`: a type check, a linter, a build.
5. **A comparison with the baseline.**

The result is `pass`, `fail` or `error`, with the reasons spelled out on the task and in the pull request.

## The baseline

The **baseline** is the same suite run at the commit the change is measured from: where the verified head left the task's base branch, the merge-base of the task's base commit and the head. That is the task's base commit while the head contains it, which is the usual case. Verification, the [lockfile step](#what-verification-does), the readings, the [merge decision](configuration.md#merge-decision)'s file rules and `tiller task diff` all measure the change from this one commit, so a head from before an [update](pull-requests.md#when-the-base-branch-moves) is never seen as undoing what the base branch merged later. A head whose base cannot be told (it shares no history with the task's base commit) is not verified: the verdict is `verification error: the base of the change cannot be told: …`, and nothing is pushed. The baseline is computed once per task and cached, for the commit it ran at; a change measured from another commit runs it again. It answers the question "what was true before this change", and it changes what counts:

- **Only tests that passed at the baseline count.** A test that already failed before the change is listed as known and not held against it.
- **A test that passed at the baseline must still run and pass.** This is the rule the next section is about.

When a task is [updated](pull-requests.md#when-the-base-branch-moves) to a newer base branch, the baseline is taken again at the new base.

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

## Known-unstable tests

Some tests pass in one run and fail in the next with nothing changed. [Onboarding](repositories.md#unstable-tests) finds them by running every suite twice and records them for the repository. A failure of one says little about a change, so verification treats such a test apart:

- **A failing one runs once more.** When a test listed as unstable for the repository fails newly (it did not fail at the baseline), the factory runs it a second time on a fresh export of the same commit: only its file when its id names one, else its whole suite. The verdict then names it with what the two runs saw, `unstable, failed 1 of 2`, instead of a plain failure.
- **Only the test that was recorded.** A test the change added under a listed id, or a listed test in a file the change edited, is not the test onboarding saw differ: its failure is a plain failure and it does not run again.
- **The second run's report must agree with its exit code.** The change's test code runs there and can write the report. A pass in it is taken only when the runner exited 0, or when every failing case of that run already failed at the base commit; another unstable test that failed again there does not count as one. A test the report names both passed and failed has failed. A report with a failing case while the runner exited 0, or none while it failed, gives no result at all. The test then has a single run, `failed 1 of 1`.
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
> The second run runs the test's file alone. A failure the change causes through the order of tests or state they share (a test of another file that leaves a global, a port or a temp file behind) can pass when the file runs alone, and with `report` it is then listed apart instead of failing. That is one more reason `block` is the default: `report` trades that risk for not being held up by a known flaky test.

### When a test is no longer listed

A test is taken off the list after it passed, at the base commit and with the change, in the verifications of `verify.unstable_clear_after` different tasks (default 10). That count says the test passed that often since it was last seen differ, not that it is stable: a test that fails one run in fifty can pass ten times in a row.

What counts as a **clean run** of a listed test, in a task's verification:

- **It passed in its suite at the task's base commit and with the change**, compared by suite and test id. Only the test onboarding recorded counts: an original test in a file the change left alone, not one the change added under a listed id.
- **Once per task and base commit.** Verifying the same task again counts no second clean run, so a test is cleared only by that many different tasks or base commits; a task counts once more only when it starts again from another base commit.
- **Not when the change touched a file that decides the checks** (test configuration, CI, package scripts: the [list](#changed-files-that-decide-the-checks)), also when a human accepted it. The change's own configuration (retries, `--reruns`) could have made the pass.
- **Where the suite ran again with the check files as at the base commit, only a test that passed there too.** A run there without a usable report counts nothing.
- A verification whose suites gave no report counts nothing, and neither does one of a task whose base result was cached before this was kept per suite. A verification that failed for another reason counts.

At the limit the test is taken off the repository's list, and the task's log says so. From then on a failure of it is a plain failure. A listed test that failed and passed when run once more (`unstable, failed 1 of 2`) was seen differ again: its count starts from 0, and the tasks that counted before may count again. One that failed both runs, or did not run, leaves the count as it is. So does onboarding: a test it records again starts from 0.

The dashboard's **Settings** page lists each repository's unstable tests under the repository, with what the runs saw and the clean runs since a test was last seen differ.

The agent is told too. The instructions of a task's first run end with a section **Known unstable tests** that names the repository's unstable tests (the first 50), so the agent does not chase a failure of one.

A known-unstable test is no evidence, whatever it did: it cannot back a criterion of the task, and it is not [proof](#the-proof-of-a-security-fix) of a security fix, also when it failed without the change and passed with it. An added test whose id is listed as unstable is named under "Added tests that also pass without this change (no evidence for it)" with `(known unstable)` after it.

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

- test runner configuration, by any case of the name: `vitest.config.*` and `vite.config.*`, `jest.config.*`, playwright, cypress, karma, ava, mocha, wdio, the coverage tools' (`nyc`, `c8`, `.coveragerc`), what test code is transformed with (`babel.config.*`, `.babelrc`, `.swcrc`), `pytest.ini`, `pytest.toml`, `tox.ini`, `tox.toml`, `conftest.py`, `noxfile.py`, `setup.cfg`, `pyproject.toml`,
- task runners a test command goes through: `Makefile`, `makefile`, `GNUmakefile`, `justfile`, `.justfile`, `Taskfile.yml`, `Taskfile.dist.yml`, `nx.json`, `turbo.json`, `lerna.json`, `deno.json`,
- CI definitions (`.github/workflows`, `.github/actions`, GitLab, CircleCI, Jenkins),
- lint and type-check configuration: Biome, ESLint (also `.eslintignore`), oxlint, Prettier, golangci-lint, ruff, flake8, mypy, pylint, pyright, `tsconfig*.json`, `jsconfig.json`,
- `package.json` files whose scripts changed,
- `package.json` files whose runner configuration changed: the keys a test runner, a coverage tool, a linter or a transformer reads in place of a file of its own (`jest`, `jest-junit`, `mocha`, `ava`, `vitest`, `tap`, `c8`, `nyc`, `babel`, `eslintConfig`, `eslintIgnore`, `prettier`, `stylelint`, `browserslist`, `lint-staged`, `xo`, `standard`, `ts-standard`, `tsd`, `knip`), what a script runs (`wireit`, `nx`) and what scripts read (`config`). Not `type`, `exports`, `imports`, `main` or `module`: they belong to the code, as the dependencies belong to the change,
- what a dependency install runs with, by any case of the name: `.pnpmfile.cjs`, `.npmrc`, `.yarnrc.yml`, `bunfig.toml`, `.yarn/plugins`, `.yarn/releases`, `.yarn/patches`, patch files beside a manifest (`patches/*.patch`), `binding.gyp`, `setup.py`, `uv.toml`, `pip.conf`, `.python-version`, mise's files, `.tool-versions` (the whole list: [Which install a tree gets](trust-boundary.md#which-install-a-tree-gets)). Not the lockfile, requirements files or Go module files: like the dependencies of a `package.json`, they belong to the change,
- `pnpm-workspace.yaml` files whose settings changed: every key but `packages`, `catalog`, `catalogs` and `overrides`, which are the change's dependencies (of a `catalog` with `entries` or `overrides` with `rules`, only those; `mode`, `unused` and the like beside them are settings). A catalog bump alone is no change to the checks,
- everything under `.factory/`,
- what a coding agent loads, in any directory and any case of letters: `.claude`, `.claude-plugin`, `.codex`, `.opencode`, `.agents`, `.cursor`, `.gemini`, `.continue`, `.clinerules`, `.cursorrules` and `.windsurfrules` (a directory, a file or a link of that name), `.mcp.json`, `opencode.json`, `.aider.conf.yml`, `.github/copilot-instructions.md` and `.github/instructions/`, the context files `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md` and `GEMINI.md`, and `.ignore` and `.rgignore`, which hide files from an agent's search and from linters. A file that a context file pulls in by reference (`@path` in a `CLAUDE.md`) can be any file and is not on the list,
- and the profile's own `sensitive_paths`.

The list holds what a test, lint or type-check command reads by itself. A bundler's configuration (`rollup`, `webpack`, `tsup`) is not on it: a repository whose tests build first names it in `sensitive_paths`. Of a `package.json` only the `scripts` are compared: a runner configured by a key of `package.json` (`jest`, `mocha`, `eslintConfig`, `babel`) is not told apart from the change's dependencies, so such a repository keeps that configuration in the runner's own file.

```text
This change modifies how it is checked:
- vitest.config.ts
- package.json (scripts)
- package.json (runner config)
- pnpm-workspace.yaml (settings)
```

Listing is not enough when the suite itself reads the changed file. In that case **the suite runs a second time with those files as they were at the base commit**, and the change has to pass that run too. A reporter the change wrote cannot vouch for the change. Only files that no local suite reads are left out of that second run: CI definitions, `.factory/`, and the agents' context files (`CLAUDE.md`, `AGENTS.md` and the like), which are prose. Everything else on the list is put back, also an ignore file, which a linter reads, and a file in an agent's directory, which a root configuration may extend.

In the second run a `package.json` has its scripts and its runner configuration as at the base commit (a key the change added is gone) and a `pnpm-workspace.yaml` its settings; their dependencies stay the change's. Every other file on the list is put back whole. A change to the dependencies that needs one of those cannot be installed without it, for example a patch file the lockfile names, or `patchedDependencies` in `pnpm-workspace.yaml`. The second run then has no report and the verification fails, naming the files. That change is one to accept.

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

## The resolved-version check

A task made of Dependabot alerts comes with a claim: after this change, the advisory no longer applies. The factory proves it with plain code after the [lockfile step](#what-verification-does), on the commit that is verified: it reads the version the lockfile at the new head resolves the package to, and holds it against the vulnerable range of each of the task's alerts. A version inside a range fails verification. It also reads the version at the base commit (where the head left the base branch, as the [baseline](#the-baseline) is measured; after an update, a head from before it is measured from its merge-base, not from the later base commit): an alert whose range holds none of the base's versions may be stale (fixed on the default branch since, say), and the check says so (`alert #1: its vulnerable range < 0.17.0 holds none of the versions the base commit resolves (v0.17.0): the alert may be stale`), without failing.

| Ecosystem | What is read | Versions and ranges |
| --- | --- | --- |
| npm | `pnpm-lock.yaml`, `npm-shrinkwrap.json` and `package-lock.json` (v2/v3), `yarn.lock`, `bun.lock`; an exact version in `package.json` | semver; also checked against the registry's deprecated versions |
| Go | the `go.mod` beside each `go.mod` or `go.sum` an alert names, as `go mod tidy` left it | Go semver (`v` prefix, `+incompatible`) |
| pip | `requirements*.txt` (`==` pins), `poetry.lock`, `uv.lock`; without a lockfile, `==` pins in `pyproject.toml`'s `[project]` dependencies | PEP 440 order |

The check fails closed: what cannot be read does not pass. A lockfile that does not parse (`uv.lock` and `poetry.lock` are read by a TOML parser), a JSON lockfile that gives a key twice, a `package-lock.json` of version 3 that still has the legacy `dependencies` tree or one of version 2 whose legacy tree locks the package at other versions than `packages` does (npm 6 installs from that tree, npm 7 and later from `packages`), a `pnpm-lock.yaml` or Yarn Berry `yarn.lock` with a YAML anchor, alias, merge key (`<<`) or tag, a Yarn Berry entry whose `version` is not the version of its `resolution` (yarn installs the resolution), a Go pseudo-version (`v0.0.0-20231011155231-abcdef123456`, a commit and not a release), a `replace` by a directory or another module, a requirement that is not pinned with `==` to one version, a requirements file or `pyproject.toml` that no longer names the package (it lists what the project asks for, not everything installed; only a lockfile without the package counts as removed), a package from git, a directory, a tarball or a URL rather than the registry or index (`cannot read pnpm-lock.yaml: its entry lodash@https://codeload.github.com/… of lodash is not a version from the registry`; not the repository's own workspace package of that name, nor another package's git source), and an alert whose range is not known each fail verification, naming the file and why. An alert of a covered ecosystem on a file the check does not read (`Pipfile.lock`, `setup.py`, `vendor/modules.txt`) fails verification too: `cannot read Pipfile.lock: the factory does not read Pipfile.lock for pip alerts (it reads …)`. Only alerts of an ecosystem the check does not cover at all (Maven, Cargo, …) are `skipped`: the verification note says so, and nothing is proven.

Where it shows: under `Resolved version, checked against the alerts and the registry facts:` in the verification note, in the pull request's body and in the task's status view. The details per ecosystem are in [From Dependabot alerts](tasks.md#from-dependabot-alerts).

> [!NOTE]
> **Why the factory's own resolution, not `osv-scanner`.** The ranges come from GitHub's alert, the same ones that raised the task, kept with it; the check compares versions against them in the same code for every ecosystem, as built for npm first. A scanner would bring its own advisory database, which needs the network (verification has none) or a copy that ages, and could disagree with the alert it is meant to close. For Python, PEP 440 parsing and order are the factory's own code (`pep440.ts`) rather than a library: the check needs only parsing and the order, which PEP 440 specifies exactly, not specifiers; GitHub's ranges are plain comparators.

## The proof of a security fix

A security task claims to fix something, and the verdict says whether the change proves it: **`proven`**, **`unproven`** or, for any other task, `not_applicable`. Only a change that passed verification can be `proven`. One that failed or errored is `unproven`, also when verification stopped before the tests ran (conflict markers, a failed lockfile step or resolved-version check). On top of that, the evidence depends on where the task came from:

- **From Dependabot alerts:** `proven` when the [resolved-version check](#the-resolved-version-check) passed. A check that failed, or was skipped, leaves the task `unproven`.
- **From [code scanning alerts](tasks.md#from-code-scanning-alerts)** (a vulnerability in the repository's own code): `proven` when at least one test the change added fails against the base code and passes with the change, that is `failsWithoutChange: yes` from the [extra run of the added tests](#does-an-added-test-fail-without-the-change). An added test that also passes without the change (`no`) or that could not run there (`could_not_run`) is no proof. Nor is a test listed as [unstable](#known-unstable-tests) for the repository. No second run is made for this; it is the same run.

The verification note on the task's timeline and in the pull request carries one line for it, and the stored verdict keeps it as `proof`:

```text
verification passed: 12 tests

Proof: proven (an added test fails without this change and passes with it)
```

A task that is not a security task gets no such line. An `unproven` verdict does not fail verification: it tells the reviewer that the claim of the fix rests on the diff alone.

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

The reader runs on the harness of its model, not necessarily the task's:

| `review.model` | Harness of the reader |
| --- | --- |
| not set | the task's own model and harness |
| a local model (`factory.local_models.models`) | OpenCode, read-only |
| any other model | Claude Code, read-only, whatever harness the task used |

So a task that ran OpenCode on a local model is read by Claude Code when `review.model` is an Anthropic model. The [preflight](tasks.md#preflight) always runs on the task's model.

Each finding is either a `change` — the reader would not approve without it — or a `note`.

### Concern or note

A finding that is a `change`, or that is about the checks (`verification`), is a **concern**; any other finding is a **note**. A reading with a concern has the verdict `concerns`, one with only notes `notes`, one without findings `ok`.

With [`review.classify: scenario`](configuration.md#factoryreview) (the default), the reader gives every finding its **failing case** (`scenario`): a concrete input or state and the wrong result the change gives for it, such as `package.json and go.mod side by side → both read as npm`, or `null` when there is none. A finding with a failing case is a concern, whatever weight the reader gave it. A note is what has no failing case: style, naming, docs, something outside the task, a follow-up. The failing case is shown with the finding on the timeline, in the pull request, on the task page and in the findings sent to the agent (`(failing case: …)`). With `review.classify: weight`, the reader is not asked for one and its own weight decides, as before. The [deep reader](#a-deeper-reading-of-guarded-paths) is always asked for one (`review-deep.md`), whatever `classify` says: its finding with a failing case is a concern by the same rule, and its other weights stand as it gave them. A failing case given as a string that says there is none (`"null"`, `none`, `n/a (docs)`, `not applicable`, `no failing case`, `-`) counts as none.

The prompts, in `prompts/factory/`, which a working directory overrides file by file like any other:

| Mode | Full reading | Round reading |
| --- | --- | --- |
| `scenario` | `review.md` | `review-round.md` |
| `weight` | `review-weight.md` | `review-round-weight.md` |

So with `weight`, a working directory's own `review.md` or `review-round.md` is not read. Where it has one of them without the matching `weight` file, the shipped `weight` prompt is used and the factory logs a warning, once, with the copy to make (`… copy review.md to review-weight.md in the same directory`). With `scenario`, its own `review.md` is read: a finding is a concern by its failing case only if that prompt asks for one.

To see what the classification changes before you switch, read recorded readings again: `tiller task review --reread --since 2026-12-01 --until 2026-12-08` reads each full reading of the second reader in that week whose verdict was `notes` or `ok` once more, at the commit it read and against the base it read against, with today's prompt (and `--classify` to choose one), and prints the old verdict against the new one. It states the expected cost first, stops at `--max-usd`, waits out the model API's rate limit (within `--max-wait`) instead of counting those readings as errors, and counts toward no budget; what it spends is recorded and shown by [`tiller analyze`](cli.md#analyze-the-factory), apart from the tasks' spend. Of the `notes` readings a human acted on (a human message followed before the task's next run, as [`tiller analyze`](cli.md#analyze-the-factory) counts it), it counts how many are now `concerns`; of the `ok` readings, how many are now `concerns` although no human message followed: false alarms. A reading from before schema version 15, which kept no base, reads against where its head left the base branch; one whose base cannot be told is skipped and counted apart. See [`tiller task review`](cli.md#pull-requests-verification-ci).

When the reader's report (a JSON block at the end of its answer) cannot be read, the change is read once more. The timeline says so, and both readings count toward the cost. If the second report cannot be read either, the reading fails (`second reader failed: …`).

The reader sees only the diff, so it is also told what the factory itself did after the agent's run. When the [lockfile step](#what-verification-does) committed lockfiles that are in the diff (in this delivery or an earlier review round), the prompt lists each file with the command that wrote it and the commit. It vouches for a lockfile (integrity hashes, resolved entries and URLs need no check by hand) only when all of this holds:

- the step made it from the base commit's lockfile, and nobody edited it since;
- the manifests' dependencies, the package manager's settings and the base commit are those it was made from;
- the repository has no code that takes part: no `.pnpmfile.cjs`, Yarn plugin or release, `setup.py`, `backend-path`, `dynamic`, or `[build-system]` without a `[project]` in a `pyproject.toml`;
- every settings file (`.npmrc`, `pnpm-workspace.yaml`, the `pnpm` block of a `package.json`, `.yarnrc.yml`, `.yarnrc`, `bunfig.toml`, `uv.toml`, `[tool.uv]`, `go.work`, mise and `.tool-versions`) can be read and holds only keys the factory knows to be harmless: `https` registries, workspaces, catalogs, overrides, release age, peer and build rules, the linker. Any other key (`cache`, `git`, `yarnPath`, `find-links`), or a variable in an environment file that the package manager loads, means a check by hand;
- no manifest or override names a file or a directory outside the lockfile's own workspaces (`file:`, `link:`, a uv `path`, a Go `replace` to a directory that is not in `go.work`), and there is no committed `.yarn/cache` or `package.yaml`;
- every manifest and settings file is a regular file, not a link.

For every other lockfile in the diff, and for a `go.mod` or what a profile's own `lock` command gave back, the prompt says to check it, and why (`` `.pnpmfile.cjs` is code that decides what goes into it ``). One the factory did not write last is named as the agent's. The reader always judges whether the manifest change that caused a lockfile change is right. For a task of npm, Go or pip Dependabot alerts, the prompt also carries the result of the resolved-version check (allowed, target) when the check passed or failed, so the reader does not work it out again. A skipped check is left out. The section's heading names only what is there: what the factory wrote, what it checked, or both. With nothing to say, the prompt has no such section.

By default the second reader is **advisory**. Its findings are shown on the task and in the pull request and never block anything, because it is an agent reading text an agent wrote. Treat it as a reviewer's first pass, not as a gate.

### The review loop before the pull request

With `fix: auto`, the factory runs the review rounds a person would otherwise run by hand, and hands over a change that has been through them. The final review and the merge stay with a person. One round:

1. **The readers read.** The change passed verification; the second reader reads it, and the [deep reader](#a-deeper-reading-of-guarded-paths) too where `review.deep` matches. Each reads with its own model where `model` or `deep_model` names one.
2. **The findings that count go to the agent in one message.** `level` says which findings may go back, as before: the concerns, or at `level: notes` the notes as well. Of those, with [`counts: evidence`](configuration.md#factoryreview) (the default), a finding counts when:
   - it names a failing case (an input and the wrong result, see [Concern or note](#concern-or-note)), from either reader;
   - a reader [proved it with a test](#proving-a-finding-with-a-test), also a note;
   - it is a concern of the deep reader, proven or not: its brief is to name the input that gets past a guard, so its `change` is that evidence even where it did not prove it (`deep_prove` off, a proof that timed out or did not compile);
   - it is a concern under `review.classify: weight`, by the reader's weight as before: those prompts ask for no failing case;
   - it counted before and is still open, for example a proven finding whose test still fails, which a round reading does not prove again.

   Under `classify: scenario` a note with a failing case is a concern already, so at `level: notes` with `counts: evidence` a note goes back only when proven. Style, naming and ideas start no round: they go to the pull request's section. With `counts: all`, every finding `level` sends counts, as before the loop. The findings are numbered in the message, the second reader's first, then the deep reader's.
3. **The agent fixes or refuses each one.** The message asks the agent to fix a finding that is right with a test that fails without the fix, and to say so in its summary, one line per finding: `Fixed finding <n>: <test path>`. Where a finding is wrong, or asks for what the task does not, it leaves the code and writes `Refuse finding <n>: <reason>`. The colon is required for a refusal. Either line is read as a list item (numbered or not), a quote, in bold or in backticks as well, and a test path with `./`, `/workspace/`, a `:line` or a test's name after `::` is taken as the repository's path. A refusal is not overruled: that finding is never sent again, and it goes to the person with the agent's reason. The number the agent answers by is the finding's place in that round's message; the factory keeps which finding each number is, and from there follows the finding by its id (see [How a finding is followed across readings](#how-a-finding-is-followed-across-readings)). So two concerns of the same title in one file, at lines 3 and 9, are two findings: a refusal of one says nothing of the other. A later finding of a refused one's title further away, or in another file, is a new finding and counts on its own. For a proven finding, `Refuse test <path>: <reason>` refuses it as well (see [A proven finding in the round](#a-proven-finding-in-the-round)).
4. **The answer is verified, then read again.** A round whose verification fails ends the loop. Its findings stay open, and the task goes to the person as after any failed verification (`REVIEW`). A passing answer is read as a [round reading](#reading-only-the-rounds-change): the round's change against the findings it was sent to answer. The deep reader reads the whole change again.

What became of each sent finding is decided by data, not by the agent's word alone:

| Outcome | When |
| --- | --- |
| `refused` | The agent refused it by its number, or refused the test of a proven one. |
| `fixed` | A proven finding: its test passed when it [ran again](#a-proven-finding-in-the-round) on the answer's head; the test is the reader's, or the one the agent named. Any other finding: the reader's reading of that head no longer raises it, and the test the agent named in `Fixed finding` is a file of that head that the round added or changed. |
| `fixed_no_test` | Shown as **fixed (no test)**. The reader's reading of the answer's head no longer raises it, but the agent named no test, or the one it named was not added or changed by the round, or is not in the head. The reason says which. Nothing but the reader's word says it is fixed. |
| `open` | The reader still raises it, the proven test still fails, a finding recorded as fixed whose proven test [fails again on a later head](#a-fixed-finding-whose-test-fails-again), the reader failed, or the answer failed verification or left the branch at the task's base commit. A finding that counts but was not sent because the loop stopped is `open` too, with the reason. An open finding is never taken down to a note by a later reading that raises it without its proof; only a round that sends it again or answers it moves it on. A refused finding stays refused. |
| `note` | It did not count: no failing case, no proof. |

The loop ends when:

- no finding counts (`no_findings`), or a reader failed and left nothing to send (`reader_failed`);
- `max_rounds` rounds have run (`max_rounds`, default 2);
- the task's budget is reached (`budget`, `budget_usd`, default 3 USD): a cap on what the task's readings and the write runs of its rounds cost before the pull request opens. A round's runs are every write run from the round's sending up to the run that answered it, including runs that failed, were cut off by the rate limit or asked a question; while a round is open, every run since it was sent. A round does not start when what was spent plus its expected cost would cross the budget: the expected cost is the mean of the task's earlier rounds (each its runs and the readings of the head it delivered), or `round_cost_usd` (default 1 USD) before its first. Within a round, once the budget is spent, the answer gets no deep reading, and a reader's report that does not parse is not read once more: the timeline says `the task's review budget (review.budget_usd) is spent`, no finding is sent, and the reading counts as failed (a missing deep reading of the head holds the merge). The budget is checked before a round starts, before the deep reading and before each second try, never during a run or a reading, so a round can end above it by at most its run (beyond its expected cost), the second reader's first try on the answer, and one more reading try that started while the budget was not yet spent: the deep reading's first try (with its proof runs), or a second try of a reading. Where no round can start (`budget_usd: 0`, or below `round_cost_usd` on a task without a round), nothing is capped within one: the first readings are made as without the loop;
- a round changed nothing: the agent's answer left the branch where it was, or at the task's base commit (`no_change`);
- a round's answer failed verification (`verification_failed`).

The last two end the loop for the task: a later run (after a person's message) gets no automatic round, and findings can still be [sent by hand](#send-findings-by-hand). After a failed verification no pull request opens: the task goes to `REVIEW`, as after any failed verification. In every other case, `no_change` included, the pull request opens once the loop stops (unless the branch is at the base commit, where there is nothing to push).

The timeline names each round and what it sent: `second reader: 1 concern ([quality] …) sent to the agent (round 1 of 2)`. When a round is answered, it says what became of the findings: `review round 1 answered at 1a2b3c4: 2 fixed (1 without a test), 1 refused, 0 open`. When the loop stops after a round, or before the first round for any reason other than nothing counting, it says why: `review loop stopped after 1 round: the round limit (review.max_rounds) was reached`. Once a pull request exists, the reader is advisory again. Rounds after that are a person's `/tiller` comments, or findings a person sends.

**What the person gets.** The pull request's description has a section, *Review rounds before this pull request*, when a round ran or a finding counted. It gives the rounds run and their cost (the answering run and the readings of its head), the total for readings and round runs, and why the loop stopped. Then each finding that counted, with its outcome: open and refused first, since they are the person's to decide, then fixed without a test (with why), then fixed (with the round and the test), then the notes that did not start a round. The task page shows the same under **Review rounds**. Rounds, findings and outcomes are stored as data (`work_review_rounds`, `work_review_findings`, `work_review_loops`), so [`tiller analyze`](cli.md#analyze-the-factory) counts them.

The rounds are counted and numbered by their rows in `work_review_rounds`, and each row is tied to its `enqueued` entry on the timeline. That entry, like the one for findings sent by hand, carries what it sent as data (`work_events.cause`), so the factory never reads the entry's text to tell a round: the run that answers it is read as a round, `max_rounds` counts it, and `tiller analyze` names the run's trigger `review_round`.

> [!NOTE]
> A task that was in the middle of its loop when it was upgraded to a factory from before round rows existed had an earlier round with no row (its later round was numbered 2 all the same). On the upgrade to schema version 13, the migration makes the missing rows from those timeline entries: the round read the latest reading's head at the time, and was answered by its first write run (before the next round) that delivered a commit, whose cost includes the runs before it in the round. A round none of whose runs delivered a commit stays sent while it is the task's last round, as a round still open does; once a later round was sent it is `superseded`: never answered, and its runs end where the next round starts, so no run's cost counts in two rounds. The round numbers, the count `max_rounds` caps and the timeline stay as they were. What a person sees change on such a task: the pull request's section and the task page's **Review rounds** list the earlier round too, with its cost, and the loop's spend toward `budget_usd` now includes that round's runs, so the loop may stop at the budget one round sooner. A head the migration cannot find is left empty.

> [!NOTE]
> `fix: auto` sends text an agent wrote back to an agent. The reader is read-only and the fixing agent runs in its sandbox as always; the human still reviews the pull request. Each round costs a reading (only the round's change, for the second reader) and a run. A wrong finding the agent obeys can make the code worse: that is why only findings with a failing case or a proof count, why each fix comes with a test, and why the agent may refuse. Two readers on the same model with the same brief are not two checks: give the deep reader another model where you have one.

To see what the loop would have raised on tasks of the past, before you turn it on, read their recorded readings again with today's settings (`tiller task review --reread`). Compare the findings the readers raise by themselves with those a person sent after a reading, and their cost. Once it runs, `tiller analyze` shows the human messages after the loop stopped per task: the findings a person still adds at the final review. See [Recommended for the review loop](configuration.md#factoryreview).

#### How a finding is followed across readings

Every finding of a recorded reading has an id on its task, given when the reading is recorded:

- A finding a [round reading](#reading-only-the-rounds-change) carries over from the reading before it, open or resolved, keeps the id it had.
- Any other finding is the finding of an earlier reading of the same task when it has the same reader, file and title (ignoring case and spacing) and its line is the nearest within 10 lines of that finding's line where it was last seen. It takes that finding's id. Each id goes to one finding of a reading at most, and the findings a round reading resolved count as findings of that reading: a new finding the round brings never takes the id of one it resolved, however close its line.
- A finding that matches none gets a new id.

Everything that refers to a finding uses the id, never its place in a report: the proof of a finding and the results of its test on later heads, the findings sent from a reading (by a round or [by hand](#send-findings-by-hand)), and the review loop's record of each finding. A round reading lists its open findings concerns first, and what the round brought after them, so a finding's place there is not its place in the reading before. A proof made at one head therefore stays with its finding in every later reading that has the finding: the task page and `tiller task review --findings` show it under the finding, with the head it was made at (see [Proving a finding with a test](#proving-a-finding-with-a-test)), and where [`prove_after_fix`](#a-proven-finding-in-the-round) carries it past its reading, its test runs again for that finding and holds the merge for it.

The numbers stay where people and agents use them: the numbered list of `tiller task review --findings`, the numbers a person sends (`--send 1,3`), and the numbers in a round's message that the agent answers by. Each is turned into the finding's id when it is used. Nothing here is configurable.

> [!NOTE]
> On the upgrade to schema version 14, the migration gives ids to the findings of every recorded reading, oldest first, by the rule above. A proof, a result of a test on a later head, a list of findings sent, and a row of the review loop that named a finding by its place now name it by the id of the finding at that place. A place that names no finding (a report that cannot be read) gets an id of its own.

#### A proven finding in the round

A finding a reader [proved with a test](#proving-a-finding-with-a-test) is no longer only a claim, so the round treats it as one a test can settle. With [`review.prove_after_fix`](configuration.md#factoryreview) on (the default, factory only):

1. **The test goes with the finding.** In the agent's message, a proven finding sent by a round or [by hand](#send-findings-by-hand) carries its test: the path, the test's name, how it failed on the branch, and the file as the reader wrote it. The message says that the fix must make this test pass. The agent may adopt the test as the regression test. It may also refuse a test that asserts behaviour the task never asked for, with one line in its summary: `Refuse test <path>: <reason>`.
2. **The test runs again on the fix.** When the run that answers the findings is delivered and its head passes verification, each proven test of the findings sent runs again on that head (with [`prove_every_head`](#a-proven-finding-that-was-not-sent) on, the default, every proven test of an earlier head, sent or not). It runs unchanged, as the reader wrote it, as the reader's tests ran: a fresh export, a fresh container, no network, no credentials, for at most `review.prove_timeout_s`. Each test file runs alone, so that the runner's exit code speaks of that file only. The test **passes** only when the runner exits 0 and its report has the named test as passed. The report is a file that the code under test can write, so a report that says passed while the runner failed counts as no report. The result is stored for the head it ran on, one result per head, and the runner's output is kept with the run (`proof-after-fix.log`). If the agent adopted the test at its own path, byte for byte as the reader wrote it (trailing whitespace aside), it runs there and nothing is added. The file in the export is checked first: it must be a regular file with that content. If the head has another file at that path, for example the test adapted or weakened, the reader's own test runs beside it as `<name>.tiller-proof.test.ts` (or `_tiller_proof_test.go`, `test_<name>_tiller_proof.py`). A test the head has under another name or in another package never stands in for it.
3. **A test that passes closes the finding on that head; one that does not keeps it open there**, whatever the agent's summary says. That includes a test that errors or cannot be run. Two findings whose tests share a file share a run, so a failure of one keeps the other open too. A pass closes the finding on the head it passed on, and on no other. A later round, a human or a push by someone else can bring the failure back. So every proven test of a finding sent to the agent (with `prove_every_head` on, of any proven finding) is run again on every new head the factory delivers that passes verification, including tests that passed before. A head the factory never ran the test on, such as a commit someone else pushed, counts as open. While a proven finding is open at the pull request's head, it holds back the [merge decision](configuration.md#merge-decision).
4. **A refusal goes to the human.** The refusal does not close the finding: while its test fails on the head, it holds back the merge decision, and a person decides. In the [review loop](#the-review-loop-before-the-pull-request) it is recorded as refused: it is not sent to the agent again. The timeline gets the refusal and the test. Before the pull request opens, its description gets a section, *Proven findings still open*, with each proven finding whose test ran again and is still open, and, where the agent refused the test, the refusal and the test. After it opens, each refusal is a comment on the pull request, signed by the factory like its other comments: one per finding and reason. A later run that repeats a refusal the pull request already has (in a comment, or in the description it opened with) puts it on the timeline again, but posts no second comment. A refusal the pull request never got gets a comment when a later run repeats it: for example one made before the pull request opened, on a finding whose test passed by then, or one whose comment failed. A new reason gets a comment of its own. The description is never rewritten.

The timeline says what each test did:

```text
proven findings checked again on 1a2b3c4: 1 closed, 1 open
- [deep reader] symlinked parent accepted: test `src/guard.proof.test.ts` › `guard > through` passes: closed
- [deep reader] audit line dropped: test `src/audit.proof.test.ts` › `audit > drops` still fails: stays open (AssertionError: …)
```

A finding without a proof (claimed, or in words) goes and is read as before. With `prove_after_fix: false`, a proven finding is sent without its test and nothing runs again, so a proof is not carried past the reading that made it. The merge decision still counts the proven findings of a reading of the pull request's head itself: such a finding holds the merge back at that head, as with `prove_after_fix` on. Only a proof of an earlier head stops counting.

#### A fixed finding whose test fails again

A finding the review loop recorded as `fixed` (or `fixed_no_test`) can have a proven test that fails again on a later head: a later round, an update from the base branch or someone else's push brings the bug back. The merge decision counts it as open there (see above). With [`review.reopen_on_failed_rerun`](configuration.md#factoryreview) on (the default, factory only), the loop's record follows the test:

- when the finding's proven test runs again on a head and fails there, the finding is set back to `open`, with the reason `its proven test fails again at 1a2b3c4`. The rerun is linked to the finding by its id (see [How a finding is followed across readings](#how-a-finding-is-followed-across-readings)), whichever reading made the proof;
- the timeline says so: `review loop: "expired token accepted" (second reader), fixed in round 1, is open again: its proven test fails again at 1a2b3c4`;
- the task page's **Review rounds**, `tiller analyze`, and the pull request's section *Review rounds before this pull request* (when it has not opened yet) show it open, with that reason;
- once the pull request is open, its description is not rewritten. The factory posts a comment instead, signed like its other comments, that starts with **Finding reopened.**, names the finding (reader, file and title) and gives the reason. There is one comment per finding and head: a test runs once per head, and only a finding recorded as fixed is reopened, so a later head where it still fails posts nothing more.

Only a failing result of the stored test reopens a finding. A re-run that could not be made (the sandbox, the profile or the dependencies failed, the runner gave no report, the test was not run, or it errored outside its call) says nothing of the fix: the finding is not reopened and the pull request gets no comment. It still holds back the merge decision at that head, as any proven test that did not pass there, and the timeline gets one entry for the head: `proofs could not be re-run at 1a2b3c4: 1 proven test gave no result; the findings stay open for the merge decision, and none is reopened in the review loop`, with each test and why. The next head runs the test again.

A reopened finding is open like any other: it counts again for the next round (`counts: evidence`), and only a round that sends it again and is answered moves it on. A refused finding stays refused, and a finding sent and not answered yet is settled by the round that answers it, by the same test. A test that passes again later does not set the record back to fixed by itself. With `reopen_on_failed_rerun: false`, the record keeps saying fixed while the merge decision holds the merge.

The proofs of a finding are joined by its id over every reading of the task, also where the loop decides: a finding a later reading raises again counts as proven when an earlier reading proved it, it goes to the agent with that test, and the round that answers it is settled by that test's rerun.

#### A proven finding that was not sent

Once the pull request is open, no finding goes to the agent by itself: only a person sends one. A proven finding that nobody sent still has a test that failed on the branch. With [`review.prove_every_head`](configuration.md#factoryreview) on (the default, factory only), it is treated like a sent one from the next head on:

- its test runs again, unchanged, on every new head the factory delivers that passes verification, under the same rules as above: the stored test, a fresh container, a pass only when the runner exits 0 and its report has the named test as passed, in the exact file;
- it is open at each head until its test passes on that very head. A later reading that no longer raises it, or reads `ok`, does not close it. A head the test never ran on (a commit someone else pushed) counts as open;
- while it is open at the pull request's head, it holds back the [merge decision](configuration.md#merge-decision).

This holds for both readers and for any weight: a proven note too. For example, the deep reader proves a bug at the first head and the merge is held. A CI fix or a `/tiller` run pushes a second head, and the deep reading of that head misses the bug. The first head's test runs on the second head and still fails, so the finding stays open there and the merge is still held. With `prove_every_head: false`, a proven finding that was not sent belongs to the reading it is of: it is open only at that reading's head.

```yaml
# tiller.yaml
factory:
  review:
    enabled: true
    model: claude-opus-5-5   # optional; default: the task's model
    fix: auto                # off (default): advisory · auto: findings go back to the agent
    level: concerns          # concerns (default) · notes: the notes go back as well
    max_rounds: 2            # default; review rounds before the pull request opens
    counts: evidence         # default: findings with a failing case or a proof (and deep concerns) start a round
    budget_usd: 3            # default; cap on readings and round runs of one task before the PR (tiller.yaml only)
    round_cost_usd: 1        # default; a round's expected cost before the task has one (tiller.yaml only)
    round_reading: true      # default; false: every reading reads the whole change
    classify: scenario       # default: a finding with a failing case is a concern · weight: as before
```

The spend is the operator's. A repository's own `.factory/factory.yaml` may narrow these settings, field by field, but never widen them. It may switch the reader or the loop off, lower `max_rounds`, and add `deep` paths to the operator's (which add a deep reading of each change that touches them, capped by the operator's `enabled`, `deep_prove` and `budget_usd`). It cannot turn the reader or `fix: auto` on, pick a model, or go above the operator's `max_rounds`. The operator sets that per repository in `tiller.yaml` ([Who decides what](configuration.md#who-decides-what)). The settings for [proving a finding with a test](configuration.md#factoryreview) (`deep_prove`, `prove`, `prove_timeout_s`, `prove_after_fix`, `prove_every_head`), `budget_usd` and `round_cost_usd` are the operator's alone. The file is read from git at the task's base commit, never from the agent's workspace:

```yaml
# .factory/factory.yaml
review: { fix: off }
```

```bash
tiller task review T-1                          # run it on its own; nothing is recorded on the task
tiller task review T-1 --base <sha> --head <sha>
tiller task review T-1 --deep                   # the deep reader on its own (below)
```

### Send findings by hand

Where the round is not automatic (`fix: off`, a reading at `level: concerns` with only notes, the rounds used up, or a pull request already open), a person sends the last reading's findings to the agent in one action. That is the second reader's latest reading, or the [deep reader's](#a-deeper-reading-of-guarded-paths) with [`review.deep_send`](configuration.md#factoryreview) on (the default):

- On the dashboard, the task's status block lists the findings, concerns first, each with a box: the second reader's, and below them the deep reader's, each with its own button. All are ticked at first. The button **Send all to the agent** (or **Send 2 to the agent** when two are ticked) sends the ticked ones of that reader.
- On the command line, `tiller task review T-1 --findings` prints them numbered, with the reading's run id, each with its [proof](#proving-a-finding-with-a-test) when the reading proved. The deep reader's latest reading follows the same way. `tiller task review T-1 --reading <run> --send <which>` sends the second reader's; add `--deep` to send the deep reader's (`--reading` is then the deep reading's run id). `<which>` is `all`, `concerns`, `notes`, or numbers such as `1,3`.
- Over the API, `POST /api/tasks/<id>/review/send` with `findings`, `reading` and `reader` (`second`, the default, or `deep`).

The findings become the agent's next message, from the person who sent them, and a run is queued the way `tiller task enqueue` queues it. The task must be in a state a run can be queued from. A part of a split that waits for the part before it says so and starts when that part is merged. The send is refused:

- when the change was read again (by the same reader) after the dashboard or `--findings` showed the reading, so a person never sends findings they have not seen;
- when the branch moved on after the reading, for example when the agent committed again and verification then failed, so findings it may have worked on already are not sent again.

The timeline records who sent which findings. The message is the person's, as if they had written it (it counts as a human intervention in the [metrics](tasks.md#metrics)), and the line `findings of the second reader sent to the agent by hand: 1 note ([note] …)` follows (`findings of the deep reader sent to the agent by hand: …` for the deep reader's). A proven finding goes with its test, and the findings sent are recorded on their reading, so their tests run again on the head that answers them. Both are under the person's name when the [sign-in proxy](operations.md#sign-in-through-a-proxy) names them. Like a `/tiller` comment, this is not a review round: it is not counted toward `max_rounds` and not capped by it. Once the pull request is open, the run that answers the second reader's findings is read as a [round reading](#reading-only-the-rounds-change): only its change, against the findings sent. The run that answers the deep reader's findings is read in full.

### Reading only the round's change

A full reading reads the whole change again, also after a small fix round. So with [`review.round_reading`](configuration.md#factoryreview) on (the default), a run that only answered findings sent to it is read as a **round reading**, once the pull request is open, and before it when the run answers a round of the [review loop](#the-review-loop-before-the-pull-request): the reader gets the diff of that round alone (from the commit it read last to the new head), the task, and the findings that were sent, numbered. For each finding it says whether the round resolved it, and it reports what the round's own diff brought that it would raise. It reads with the prompt `prompts/factory/review-round.md` (with `review.classify: weight`, the one the table in [Concern or note](#concern-or-note) names), which a working directory can override like any other prompt.

The round reading becomes the task's reading, as any other does:

- A sent finding the reader says is resolved is dropped.
- A sent finding it says is not resolved, or does not answer about, stays open, with what the reader says is still missing.
- A finding of the earlier reading that was not sent stays open as it was. The round did not set out to answer it, and it was not read again.
- What the round's diff brought is added.

The verdict (`concerns`, `notes`, `ok`) is taken over what stays open, so an unresolved concern keeps the task's verdict at `concerns`, on the task page, in the [merge decision](configuration.md#merge-decision) and for a further send. The timeline line starts with `second reader, this round's change since <commit>: resolved …` (or `none of the sent findings resolved`), followed by the findings that stay open.

Only the second reader reads rounds. The [deep reader](#a-deeper-reading-of-guarded-paths) always reads the whole change, and its reading is not changed by a round. Every other reading of the second reader reads the whole change against where its head left the base branch: the task's base commit, which an [update](pull-requests.md#when-the-base-branch-moves) moves to the commit of the base branch it merged. Each reading keeps the base it read against, and `tiller task review --reread` reads against it again:

- every reading before the pull request opens, except the answer to a round of the [review loop](#the-review-loop-before-the-pull-request) (read as a round);
- a run queued by anything besides sent findings, or by sent findings together with something else: a human message, a `/tiller` comment, a CI failure, an [update from the base branch](pull-requests.md#when-the-base-branch-moves);
- a retry, and a run after a failed verification;
- a run after a write run that the model API's [rate limit](operations.md#model-api-rate-limits) cut off. The cut-off run's messages (a `/tiller` comment, say) and a merge of the base branch it left open reach the next run, so that run carries more than the findings;
- a change the factory made without a run (an update from the base branch);
- a run whose head does not descend from the commit the last reading read, such as after the branch was made again from a new base;
- a run after a head that a setting left unread since the last reading (a clean update from the base branch under `review.skip_base_update_readings`): read as a round, its diff would carry what the update merged in as if the run had changed it;
- every run, with `review.round_reading: false`.

When a person sends findings from the same reading twice before the run that answers them, both sends count: the round reading gets the findings of both.

`tiller analyze` shows what full and round readings cost apart, per reading and per task with a reading (see [Analyze the factory](cli.md#analyze-the-factory)). Use `--since` to compare a period before round readings with one after.

### Readings after the pull request opens

Before the pull request opens, the [review loop](#the-review-loop-before-the-pull-request) caps what readings cost (`review.budget_usd`). After it opens, every head the factory delivers is read again, by the second reader and, where the head touches a path of `review.deep`, by the deep reader: an agent run after a `/tiller` comment or a CI failure, an [update from the base branch](pull-requests.md#when-the-base-branch-moves), a verification again. [`review.after_pr_budget_usd`](configuration.md#factoryreview) (default $2) caps that per task:

- Before a head is read, the factory adds up the cost of the task's readings recorded since the pull request opened (both readers, full and round readings). Only readings count, not the agent's runs. A reading that ran but recorded no cost (a harness or model that reports none) counts [`review.after_pr_unknown_cost_usd`](configuration.md#factoryreview) (default 0); one recorded as failed before it ran counts nothing. The sum counts from when the task's pull request was first recorded, also when its record is written again. On a factory upgraded from a release without the cap, only the readings recorded since the upgrade (schema version 17) count: the upgrade does not leave the next head of a pull request that already spent more unread, nor hold its merge.
- Once that reaches the cap, the head is not read, by either reader, and none of its findings are proven. The tests of findings proven before still run again on it, as [`prove_after_fix`](#a-proven-finding-in-the-round) says, and a proven finding whose test still fails still holds the merge.
- The timeline and the pull request's comment on that head say so: `second reader skipped: review.after_pr_budget_usd ($2.00) is spent for this task ($2.04 of readings since the pull request opened)` (`second reader and deep reader skipped: …` where the head touches a guarded path; `deep reader skipped: …` alone when the second reader had already read the head, whose reading then stands as it was).
- By default the cap is checked once per head: the readings of a head below it are all made (the second reader's, the deep reader's, a second try of a report that did not parse), so the readings can end above the cap by one head's readings. With [`review.after_pr_cap_per_reading`](configuration.md#factoryreview) on, it is checked again before each of them: once the second reading reached it, the deep reading of that head is skipped (`deep reader skipped: review.after_pr_budget_usd …`, which holds the merge as any skip does), and a report that did not parse is not read once more (`second reader failed: …; not read once more: review.after_pr_budget_usd …`). The cap can then be passed by one reading, not by one head. A head both readers have already read is not read again and is never skipped.

With [`review.skip_base_update_readings`](configuration.md#factoryreview) on (default off), a clean update from the base branch (merged without conflicts, verified, no agent run) is not read either, whatever is left of the cap: `second reader skipped: review.skip_base_update_readings is on, and this head is a clean update from the base branch`. An update that conflicted, or whose tests failed, goes to the agent, and that run is read as usual.

An unread head still needs a reading for the [merge decision](configuration.md#merge-decision): its `review` step fails and names the setting, for example `review: the second reader did not read the head: review.after_pr_budget_usd ($2.00) is spent for this task (…)`, so auto-merge does not go ahead and a person decides. To have the head read anyway, raise the setting for the repository in `tiller.yaml` and verify the branch again (`tiller task verify`).

### A deeper reading of guarded paths

Some code guards something: the model gateway, the sandbox, verification, a merge decision. A mistake there lets something through that should not pass, and tests that check what a guard lets in rarely check what it should keep out. A repository lists such paths in `review.deep`, as globs. The operator may list some too, in `tiller.yaml` (`factory.review.deep`, or `factory.repos.<owner/name>.review.deep`): those are a floor. The paths that apply are both lists together, the operator's first, each path once, so a repository's own list adds paths but never drops one the operator listed, also not when it is empty. Which paths a change touches is read from where its head left the base branch, as the readings diff: after an [update](pull-requests.md#when-the-base-branch-moves), a path only the base branch changed is not the change's. A change that touches one of them gets one more reading, by the **deep reader**, after the second reader:

```yaml
# .factory/factory.yaml
review:
  deep:
    - packages/core/src/sandbox/**
    - packages/core/src/verify/**
    - "**/merge-decision.ts"
  deep_model: claude-opus-5-5   # optional; default: review.model, else the task's model
```

The deep reader runs like the second reader: its own session, a clean export of the commit, the same limits, on the harness of its model. By default it may [prove its findings with tests](#proving-a-finding-with-a-test), and then reads on a writable throwaway export with a shell; with `deep_prove: false` it is read-only, without editing tools. Its brief is adversarial: find an input that makes the guard pass wrongly, such as a symlinked parent directory, data that leaves through another field than the one checked, or a check of a file's path but not its content. Its prompt lists the guarded paths the change touches next to the diff, as a JSON array of strings: a file name is chosen by the change, so the brief tells the reader that the list is data, like the diff, and a name that reads as an instruction is itself a finding. A finding names the input and the line that lets it through.

Both readers see every file of the diff as text, whatever the change's `.gitattributes` say (`-diff`, `binary`) and without diff drivers, so an attribute cannot turn a change into a binary blob they cannot read. `tiller task diff` stays a binary-safe patch for `git apply`.

The deep reader's diff starts with the diff of the guarded paths, whole, and the rest of the change follows. Only that rest is cut when the prompt is full ([`review.deep_max_diff_chars`](configuration.md#factoryreview), default 80,000 characters), so a large lockfile cannot push the guarded code out of the diff. When the guarded paths' diff alone is longer than that, the deep reader does not read: the reading is an error (`deep reader failed: the diff of the guarded paths is … characters, …`), and a human reads it.

The deep reading is a guard itself, so it fails closed:

- **When.** Only when the second reader is enabled and the change (base to head, a renamed file under both its paths) touches a path a glob matches. Otherwise nothing runs and nothing is recorded.
- **Recorded like a reading.** Its verdict and cost are kept per head next to the second reader's, and count toward the task's cost and the day's. The timeline and the pull request show its word after the second reader's, starting `deep reader:` and ending with the guarded paths it read for. The task page shows its verdict and findings under **Deep reader**, each with its [proof](#proving-a-finding-with-a-test) when it proved. A head already read is not read again.
- **Its findings go the way the second reader's do.** Its concerns count as the change's concerns: with `fix: auto` they go back to the agent in the same review round, after the second reader's, at the same `level` (with `level: notes`, its notes too). Each reader's findings go back on that reader's own verdict: a deep reading that failed sends nothing, and it does not hold back the second reader's findings, which go back as they would without it. Its error still counts for the pull request and the merge decision. A person can [send its findings by hand](#send-findings-by-hand) as well (`review.deep_send`, on by default). A proven one that nobody sent still holds the merge until its test passes ([A proven finding that was not sent](#a-proven-finding-that-was-not-sent)).
- **A reading that cannot be made is a failed one.** It is recorded as an error for the head, said on the timeline and the pull request, and weighs like concerns in the merge decision: a deep reader that fails (`deep reader failed: …`), a process without model credentials (`deep reader skipped: this process has no model credentials to run it`, next to the second reader's skip), and changed paths that cannot be listed (`deep reader failed: the changed paths could not be read: …`).
- **Merge decision.** The [merge decision](configuration.md#merge-decision) works out again, for the pull request's head, whether it touches a path of `review.deep` (from the base commit's `.factory/factory.yaml`, as above). If it does, it needs the deep reader's reading of exactly that head, without concerns and without an error; notes are fine. No such reading, or not being able to tell whether the head touches a guarded path, means a human decides.

The globs match the whole path from the repository's root. `*` and `?` stay within one directory, `**` as a whole segment matches any number of directories (none included), and a trailing `/` means everything below. There are no braces, character classes or negations. So `src/*.ts` does not match `src/a/b.ts`, `src/**` does, and `gateway.ts` matches only a file at the root, while `**/gateway.ts` matches it anywhere.

An entry is read the way a list of paths is meant, so that none silently matches nothing. Whitespace around it is dropped, a leading `/` or `./` is the repository's root, and an entry without `*` or `?` names a file or a directory: the path itself and everything below it (`src/auth` is `src/auth` and `src/auth/**`). An entry that cannot name a path of the repository is an error when the settings are read, naming the entry: an empty entry, a `.` or `..` segment, `//`, a backslash, `[ ]` or `{ }`. In a repository's `.factory/factory.yaml` that error stops the second reader for the task, like any invalid `review` setting.

`tiller task review <id> --deep` runs the deep reader on its own, on the task's change or on `--base`/`--head`, for example to check it against past tasks whose findings came from a human. It reads the paths of `review.deep` the change touches, or every changed path when there are none, and says which. Nothing is recorded on the task. Add `--prove` to replay the proving reading: the output then ends with each finding proven or claimed and what its test did.

#### Proving a finding with a test

A finding is a claim: a reader that is wrong costs the agent a round and the reviewer a look. So a reader may back a finding with a test that fails on the branch for the reason it gives. This is on for the deep reader (`review.deep_prove: true`) and off for the second reader (`review.prove: false`); only the factory's `tiller.yaml` sets either, a repository's `.factory/factory.yaml` that tries is an error. See [`factory.review`](configuration.md#factoryreview) for the settings and why these are the recommended values.

A reader that proves:

1. **Reads on a throwaway export.** The head is exported fresh, its dependencies are installed (or found) on that export, and the reader gets it writable, with a shell, the dependencies read-only, and the model gateway as its only way out, as an agent run has. Its prompt tells it that it may write tests there and run them with the repository's test command. A [round reading](#reading-only-the-rounds-change) never proves. The brief is the prompt `prompts/factory/review-prove.md`, put where `review.md` and `review-deep.md` have `{{prove}}`; their `{{workspace}}` line says whether the tree is read-only. A working directory's own copy of either prompt needs both placeholders, or the reader is not told it may prove.
2. **Names its tests.** A finding it proved carries `test` (the test file's path), `test_name` (as the runner reports it, describe blocks joined with ` > `) and `assertion` (a part of the failure message, at least 8 characters, or `/a regex/`). A finding it could not prove gives the failing case in words, as before.
3. **Gives up only those files.** After the run the factory reads out of the export the files the findings name, and nothing else: a plain path inside the export, no symbolic link on the way, a regular file of at most 64 KiB, at most 20 files. Then the export is deleted, also when the reading failed. Nothing the reader wrote or changed reaches the task's workspace or branch.
4. **Its tests run where the repository's tests run.** On another fresh export of the head, in a fresh container without network or credentials, only the reader's files, for at most `review.prove_timeout_s` per suite. What may be added and when a finding counts as proven is listed under [`factory.review`](configuration.md#factoryreview).

Each finding that names a test is stored with its state (`proven` or `claimed`), the reason it is not proven, what the test did on the branch, and the test as the reader wrote it. The runner's output is kept with the reading's run (`proof.log`). The timeline and the pull request mark every finding of a proving reading:

```text
deep reader: 2 concerns, 1 note, 1 of 3 proven by a test

- [quality, proven] `src/guard.ts:12` symlinked parent accepted: …
  test `src/guard.proof.test.ts` › `guard > lets a symlinked parent through` fails on the branch: AssertionError: accepted a path through a symlinked parent
- [quality, claimed] `src/guard.ts:30` empty path accepted: …
  test `src/guard.proof.test.ts` › `guard > empty` proves nothing (passed): the test passed on the branch
- [note, claimed] `src/guard.ts:41` a case in words: …
```

The task page shows the same per finding, under **Second reader** and **Deep reader**, for the latest reading of each. A finding's proofs are those of any reading of the task that has the same finding (by [its id](#how-a-finding-is-followed-across-readings)), not only of the reading shown: a round reading that carries a finding the reading before it proved shows that proof. A finding proved by more than one reading shows each proof, the newest first. When any finding of the reading has a proof, every finding gets a badge, **proven** or **claimed**, with:

- the test's path and name (a finding without a test says `no test: a claim in words`);
- **On the branch at `<commit>`:** the head of the reading that made the proof, what the test did there (`failed`, `passed`, `errored outside the test`, `no report`, `not run`), the reason a claimed finding is not proven, and what was seen;
- **After the fix:** what the test did when it last ran again after a fix round, and on which commit, or `not run yet`;
- the agent's refusal of the test, if it refused it.

A proven finding that is open at the branch's head, counted as the [merge decision](configuration.md#merge-decision) counts it (see [A proven finding in the round](#a-proven-finding-in-the-round)), is marked **still open**. One whose test passed there is marked **fixed**. A task with no branch yet is judged at the head the reader read, where every proven finding is open. A reading none of whose findings has a stored proof (proving off, or nothing proved) shows its findings without badges. `tiller task review T-1 --findings` prints the same under each finding, for the second reader's reading and the deep reader's:

```text
1. [quality] `src/guard.ts` symlinked parent accepted
   proven, still open: test `src/guard.proof.test.ts` › `guard > through`
   on the branch at 9f8e7d6: failed: AssertionError: accepted a path through a symlinked parent
   after the fix: failed at 1a2b3c4
2. [quality] `src/guard.ts` empty path accepted
   claimed: test `src/guard.proof.test.ts` › `guard > empty`
   on the branch at 9f8e7d6: passed (passed): the test passed on the branch
   after the fix: not run yet
```

The task detail of the API (`GET /api/tasks/<id>`) carries them as `review.proofs` and `deepReview.proofs`: one entry per proof of a finding of that reading, made by it or by another reading of the task of the same finding (newest first per finding), with `finding_id` (the `id` of the finding in the report's `findings`), `run_id` and `head` (the reading that made the proof and the commit it read), `state`, `test_path`, `test_name`, `reason`, `detail`, `result_on_branch`, `result_after_fix` (null = not run yet), `after_fix_head`, `refusal` and `open`.

In the reading itself a proven finding weighs as much as a claimed one: proving does not change the verdict or which findings a round sends. After the reading it does: the finding's test goes to the agent with it, runs again on the fix, and while it fails the finding stays open and holds back the merge decision (see [A proven finding in the round](#a-proven-finding-in-the-round)). When the proof run cannot be made (no dependencies, a container that does not start), the reading stands and every finding that names a test stays claimed (`no_report`), with the reason.

## Known open

Verification runs the agent's code and reads a report from where that code can write. What is closed is each way around it found so far — removed tests, a changed configuration, a rewritten report — not the class as a whole. Two habits cover the rest:

- Read the list of changed check files when a verdict has one.
- Review the pull request. Verification says the change did not break what was tested; it does not say the change is right.

## Limits

- Suites that need a service, such as a database, cannot run in verification yet.
- Verification is as good as the repository's tests. A repository with few tests gets weak verification, and the factory does not hide that: the verdict states how many tests ran. A package or file that failed as a whole (a Go package that does not build, say) is not counted as a test.
