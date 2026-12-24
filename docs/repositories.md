---
title: Add a repository
description: Onboarding proposes how a repository is installed and tested, proves it by running it, and leaves you a file to commit.
---

Before the factory can work on a repository it needs to know three things: which image to run in, how dependencies are installed, and how the tests run and report. That knowledge is the repository's **sandbox profile**. Onboarding works it out for you.

## Onboard

```bash
tiller repo add acme/shop
```

The command:

1. **Looks at the repository** at its default branch. If it already has a `.factory/factory.yaml` with a `sandbox:` section, that is used as is.
2. **Otherwise proposes a profile** from what is in the repository: lockfiles, package manifests, test runners, checking scripts.
3. **Checks the profile by running it.** Dependencies are installed through the registry proxy, and every test suite runs twice at the default branch. This is the baseline check. A test whose outcome differs between the two runs is recorded as [unstable](#unstable-tests).
4. **Prints the result** and, when the profile was proposed, the file to commit.

```text
acme/shop at 4be7c1d2
  · JS: pnpm (pnpm-lock.yaml), workspace with 1 packages
  · Go: module at apps/api
  · checks: typecheck (apps/web), go vet (apps/api)

baseline check
  main             103 tests, 0 failing at the base  (41 s, again 39 s)
    unstable: src/cart.test.ts > applies the discount  (pass then fail)
  apps-api         32 tests, 0 failing at the base  (9 s, again 9 s)
  check typecheck (apps/web)   passes  (12 s)

proposed .factory/factory.yaml (commit it to the repository; until then the factory uses this copy):
```

The command exits with code 2 when the profile does not run: the install failed, or a suite wrote no report. The output shows the end of the failing command's log. Each suite shows the time of both runs. A second run that wrote no report, timed out or could not start is shown with its log, but does not fail the command.

| Option | Meaning |
| --- | --- |
| `--config <name>` | The agent config tasks of this repository run with. Default `default`. |
| `--label <label>` | Open issues carrying this label are imported as tasks. Default `tiller`; `none` turns intake off. |
| `--no-check` | Do not install and run the tests. |
| `--single-baseline` | Run each suite once. Onboarding takes about half as long and finds no unstable tests. |

`tiller repo list` shows the repositories the factory knows (onboarded, or listed under `factory.projects`), how their last baseline check went, which of their tests are unstable and what [security work](configuration-security.md#security) is switched on for them. `tiller repo remove <owner/name>` forgets a repository; its tasks stay.

## Unstable tests

A test that passes in one run and fails in the next, at the same commit and with nothing changed, says nothing about a change. Onboarding finds such tests by running every suite twice and comparing the outcome of each test. A test that passed in one run and failed in the other is recorded as unstable for the repository, with what each run saw. Before the second run the checked-out tree is reset (`git checkout -- .`, `git clean -fdx`), so it starts from the tree as committed, as verification does; installed dependencies live in volumes and stay, and so do the directories in the tree they are mounted on (the profile's `deps` paths).

What is not compared:

- **A test only one run reported.** A crash or a panic cuts the rest of a run short (in Go, the rest of the package), so a missing test says nothing about the test itself.
- **A whole package or file** (`<package> > (package)`, `<file> > (file)`). These stand for a failure outside any test and fail along with whatever failed in them, including a package that no longer compiles.
- **A run that timed out.** Its report holds only what ran before the limit. When either run of a suite timed out, nothing of that suite is compared and the output says so.

`tiller repo list` shows them per repository:

```text
acme/shop                        onboarding profile         label tiller  ok at 4be7c1d2: main: 103 tests, 0 failing; apps-api: 32 tests, 0 failing
                                 security: off
                                 unstable tests: 1
                                   main · src/cart.test.ts > applies the discount  (pass then fail, seen 2026-12-19)
```

> [!NOTE]
> Two runs find a test only when it happens to differ between them: a test that fails one run in twenty is likely missed. Onboarding again (`tiller repo add`) runs the suites twice more; a test found then is added, and one found before stays recorded as long as a run still reports it. One that neither run reports any more (renamed or deleted) is forgotten, unless its file or package did not get through in one of the runs (a file that does not load, a package that does not compile or panicked, a Python module pytest could not collect): its tests are then missing without being gone, and their records stay. pytest stops after a collection error without running any test, so then every record of that suite stays. A suite whose runs did not complete keeps its records. `tiller repo remove` forgets them with the repository.

Verification runs a failing one once more and reports it apart; the run's instructions name them. A test that passed at the base commit and with the change in the verifications of `verify.unstable_clear_after` different tasks (default 10) is taken off the list. The dashboard's Settings page lists them under each repository. See [Known-unstable tests](verification.md#known-unstable-tests) and [When a test is no longer listed](verification.md#when-a-test-is-no-longer-listed).

## What is recognised

| Stack | Package managers | Test runners |
| --- | --- | --- |
| JavaScript, TypeScript | npm (`package-lock.json`, or `npm-shrinkwrap.json`, which wins), pnpm, yarn, bun | vitest, jest, `node --test` |
| Go | Go modules | `go test` |
| Python | uv (`uv.lock`), pip (`requirements.txt`), a `pyproject.toml` or `setup.py` alone; only where there are `test_*.py` or `*_test.py` files | pytest |

Several of them in one repository work: a web app next to a Go service becomes one profile with two suites. Checking scripts are picked up by name: `typecheck`, `type-check`, `tsc`, `lint` and `build` of the root `package.json`, or of each package when the root has none of them, and `go vet` for Go modules. A `build` script is run as a check, so a change that breaks the build (a bundle, a package that does not compile with its own tsconfig) fails verification. Like every check it also runs at the base commit, so a build lengthens verification; and checks run offline, so a build that needs the network fails at the base as well and checks nothing.

Detection says what it could not work out instead of guessing. A root `package.json` without a lockfile, or a test runner that is not recognised, is named in the notes, and you complete the file by hand. JavaScript is recognised only with a `package.json` at the root of the repository (one only in a subdirectory is skipped without a note); Go modules and Python projects up to three directories deep.

## Commit the profile

The proposed file belongs in the repository, at `.factory/factory.yaml`. Until it is merged the factory uses its own copy, so tasks can start right away.

Keeping it in the repository matters for two reasons. The people who know the repository maintain it, in review, like any other file. And the factory reads it **from git at the commit a task started from**, never from the workspace the agent writes to: an agent cannot change the sandbox it runs in. A change to anything under `.factory/` is flagged in verification like any change to how a task is checked.

## The profile

```yaml
sandbox:
  toolchains:
    - lockfile: pnpm-lock.yaml
      setup: pnpm install --frozen-lockfile
      lock: pnpm install --lockfile-only --ignore-scripts
      deps: [node_modules, apps/web/node_modules]
      test: cd apps/web && PATH="$PWD/node_modules/.bin:/workspace/node_modules/.bin:$PATH" vitest run --reporter=json --outputFile={{out}} {{files}}
      cache: { volume: tiller-pnpm-store, path: /home/node/.pnpm-store }
  parser: vitest-json
  suites:
    - name: apps-api
      lockfile: apps/api/go.mod
      setup: (cd apps/api && go mod download)
      deps: [/home/node/go/pkg/mod]
      test: cd apps/api && go test -json ./... > {{out}}
      parser: go-test-json
  checks:
    - name: typecheck (apps/web)
      run: cd apps/web && npm run --silent typecheck
    - name: go vet (apps/api)
      run: cd apps/api && go vet ./...

preflight:
  max_files: 20
```

| Key | Meaning |
| --- | --- |
| `image` | The image every sandbox of this repository runs in. |
| `toolchains` | Ways to install and test. The first one whose `lockfile` exists at the checked-out commit is used. |
| `toolchains[].lockfile` | Its content keys the dependency volumes, together with the tree's [install inputs](trust-boundary.md#which-install-a-tree-gets) (package scripts and settings, package manager configuration and hooks): a change to any of them is a new install. |
| `toolchains[].setup` | The install command. It runs in its own container, with access to the package registries through the proxy and to nothing else. Keep it to the package manager's install (`pnpm install --frozen-lockfile`, `go mod download`, `uv sync`, joined with `&&` and `cd`). A setup that does more (`make deps`, a script, `pnpm build`), or that installs the repository as a copy (`pip install .`, `uv sync --no-editable`), puts something made from the sources into the volume: every commit then gets an install of its own ([Which install a tree gets](trust-boundary.md#which-install-a-tree-gets)). Prefer an editable install (`-e .`). |
| `toolchains[].lock` | The command that updates the lockfile from the manifests. After a change to a manifest the factory runs it through the registry proxy and commits the lockfile; see [From Dependabot alerts](tasks.md#from-dependabot-alerts). The factory's own command for that lockfile starts from the lockfile of the base commit; any other command given here runs on the change as it is, the agent's lockfile included, and the second reader is told so. Absent: derived from the lockfile's name, except for `poetry.lock` and `bun.lockb`, where a changed manifest fails the lockfile step until you name a command here; for Go, `go mod tidy` in each module whose `go.mod` changed and is still there at the head (a `lock` given for Go runs once, and each changed module's `go.mod` and `go.sum` are taken back). A suite with a `lockfile` takes one too. |
| `toolchains[].deps` | Where installed dependencies live: paths in the workspace (`node_modules`, `.venv`) or absolute ones (Go's module cache). Each is a volume filled once by `setup` and mounted read-only into agent and test containers. Default `node_modules`. |
| `toolchains[].test` | The test command. `{{out}}` is the path the report must be written to; `{{files}}` is replaced by test files when only some are run. |
| `toolchains[].cache` | A volume for the package manager's cache, one per repository, so a reinstall downloads little. Only installs on the repository's own commits (a task's base commit, onboarding) read and write it. An install for a change's tree runs without it and downloads through the registry proxy. |
| `parser` | The format of the report: `vitest-json`, `jest-json`, `go-test-json` or `junit-xml`. |
| `suites` | Further test commands, each with its own `parser`, and its own install when it has a `lockfile` and a `setup`. A suite cannot be named `main`: that is the toolchain's own test command. |
| `checks` | Commands that must exit 0 for a change to pass verification, beyond the tests: a type check, a linter, a build. |
| `sensitive_paths` | Regular expressions over changed paths: files of this repository that decide how a change is checked, on top of the built-in list. A change to one is flagged for review. |

The same file carries the repository's [preflight limits](tasks.md#limits-per-repository-and-per-model) under `preflight:`, its [second reader settings](review-loop.md) under `review:` (only toward less spend: it may switch the readers off or lower `max_rounds`, but not turn them or `fix: auto` on, pick a model, or set the proving settings or `budget_usd`; see [Who decides what](configuration-review.md#who-decides-what); with `review.deep`, the paths that get a [deeper reading](second-reader.md#a-deeper-reading-of-guarded-paths)), what verification does with a [known-unstable test](verification.md#known-unstable-tests) under `verify:` (`unstable: block` or `report`, and `unstable_clear_after`, the [clean runs](verification.md#when-a-test-is-no-longer-listed) after which a test is no longer listed), and the directory `.factory/skills/` holds the repository's [skills](skills.md).

A `security:` section is refused: what the factory may do on a repository of its own accord is granted by the factory's operator in [tiller.yaml](configuration-security.md#security), not by the repository.

A report in JUnit XML is what most test runners can write, so a runner the detection does not know can usually be added by hand with `parser: junit-xml`.

## A repository's own image

`image` is optional. Without it the repository runs in the sandbox image of the factory, which has Node (npm, pnpm, yarn, bun), Go, Python (venv, pip, uv), common tools and the agents' command line tools: Claude Code, OpenCode 2.2.5 and Codex 0.177.4 (Codex has no adapter that runs yet). The profile `tiller repo add` proposes leaves `image` out, so the repository follows the factory through upgrades. A file that names the factory's own image (`ghcr.io/tt-labs/codetiller-base:<release>` or `codetiller/base:dev`, as proposals of earlier releases did) is treated the same: it runs in the image of the factory's current release. A repository that needs more — a system library, another runtime — can name its own image. Two conditions:

- The image must already be on the host (or pullable by the cluster on Kubernetes). The factory does not build it.
- It must contain the command line tool of the agent the task runs (Claude Code, or OpenCode for the [`opencode` harness](configuration-models.md#the-opencode-harness)). Derive it from `ghcr.io/tt-labs/codetiller-base`.

`tiller tools` shows which commands agents tried and did not find, which tells you what an image is missing.

## Issue intake

With a GitHub token that can read issues, the factory imports open issues that carry the repository's label (`tiller` unless you chose another) as tasks, once each. Import never queues a run: the task appears as `IMPORTED` and waits for a human. See [Tasks](tasks.md#from-github-issues).

With `security.sources: [dependabot]` in the repository's [`factory.repos` entry](configuration-security.md#security), it also imports the repository's open Dependabot alerts, grouped per package, one task each. See [From Dependabot alerts](tasks.md#from-dependabot-alerts). With `code-scanning` in `security.sources`, it imports the open code scanning alerts, one task per alert. See [From code scanning alerts](tasks.md#from-code-scanning-alerts). With [`security.queue: auto`](configuration-security.md#automatic-queueing), the factory queues the tasks from alerts itself, within daily limits; a task from an issue always waits for a human.

## Limits

- **Services for tests.** A suite that needs a database or another service next to it cannot run yet.
- **Private registries.** Installs read the public npm registry, the Go module proxy and PyPI through the proxy, without credentials.
- **JVM** projects (Maven, Gradle) are not recognised.
- **Building a repository's image** from a Dockerfile in the repository is not built; the image must exist.
- Only GitHub repositories.
