---
title: Tasks
description: Creating tasks, what the preflight decides, queuing runs, choosing a model, and the metrics the factory keeps.
---

A task is a piece of work for the agent on one repository. This page follows a task from creation to the point where a pull request exists; [Pull requests](pull-requests.md) continues from there. Everything here can also be done in the UI.

## Create a task

### From the command line

```bash
tiller task create --repo acme/shop \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
```

The task is created in state `IMPORTED` and gets an id such as `T-1`. Nothing runs yet.

| Option | Meaning |
| --- | --- |
| `--repo <owner/name>` | The repository. It must be onboarded, have a `sandbox:` in its `.factory/factory.yaml`, or be given a profile with `--dataset`. |
| `--title`, `--body`, `--body-file <file>` | What to do. Write it as you would for an engineer who has not seen the code. |
| `--config <name>` | The agent config. Default `default`. |
| `--ref <ref>` | The branch to start from. Default: the repository's [`base`](configuration-factory.md#base) in `tiller.yaml`, else its default branch. The pull request still targets the base branch. |
| `--model <id>` | Run on this model instead of the default. One of `factory.models` for the harness of `--config`. |
| `--enqueue` | Queue the first run right away. |
| `--dataset <name>` | Use the sandbox profile in `datasets/<name>/profile.yaml` of the working directory when the repository has none: its own `.factory/factory.yaml`, then the one from onboarding, come first. |

### From GitHub issues

Open issues that carry the repository's label (`tiller` by default, set at [onboarding](repositories.md)) are imported as tasks, once each. The worker polls for them; `tiller task import` does it now. A repository with more than 1000 open issues and pull requests under the label is an error of the import, and none of its issues are imported; other repositories are. Take the label off some of them, or use a narrower one: `tiller repo add <owner/name> --label <label>`.

Import never queues a run. An imported task waits in `IMPORTED` until a human queues it. Its pull request will say `Closes #N` for the issue it came from.

Intake needs a GitHub credential (the app or `TILLER_GITHUB_TOKEN`) with `Issues: read`. An [MCP client](mcp.md) that opens an issue for each task needs `Issues: read and write`.

### From Dependabot alerts

For a repository with `dependabot` in [`security.sources`](configuration-security.md#security), the open Dependabot alerts are imported next to the labelled issues, by the same poll and by `tiller task import`. The issue label plays no part: a repository onboarded with `--label none` gets its alerts all the same.

- Alerts are grouped by package and ecosystem, per repository: all alerts for `lodash` (npm) make one task, `Update vulnerable lodash (npm)`, whichever file each alert names. Dependabot raises an advisory once for each file that names the package: the manifest and the lockfile that covers it (`apps/web/package.json` and the workspace's `pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`; `go.mod` and `go.sum`; `pyproject.toml` and `poetry.lock` or `uv.lock`). Those alerts land in the same task, and its text lists every manifest and lockfile path. There is one open task per package at a time, so no two pull requests edit the same lockfile.
- Tasks imported before this grouping, one per package and manifest, keep working: a new alert for the package joins one of them while it is `IMPORTED`, and each is cancelled on its own alerts.
- A new alert for a package whose task is still `IMPORTED` joins that task, and the task's text is written again. While that task is queued, running or in review, a new alert waits. Once the task ends, the alert comes in as a task of its own if it is still open.
- Each alert goes into one open task. When its task is cancelled or fails and the alert is still open, the next import makes a new task of it.
- The task's text is made only from the alert's fields: package, ecosystem, manifest path, vulnerable range, first patched version, GHSA and CVE id, severity. The advisory's summary and description are text anyone can write, and never reach the agent. An alert with a field that does not look like one (a package name over several lines, say) is not imported; the import names it.
- The task records where it came from: its source is `dependabot` and it keeps the numbers of its alerts. Its link points to the first alert.
- When every alert of a task is fixed or dismissed and the task has not run yet (`IMPORTED` or `QUEUED`), it is cancelled and its timeline names the alerts. A task that has run is left to a human.

The agent's sandbox has no network but the model gateway, so it cannot resolve a version or learn its integrity hash. The work is split:

- **The factory picks the version.** Before the first run of the task, and before its [preflight](#preflight), the factory reads the registry facts for the package. It reads them at the base commit the run actually starts from: if the base branch moved between the preflight and the run, it reads them again and replaces the section. It looks up the versions the base commit resolves the package to: from the lockfile an alert names, or the nearest lockfile at or above an alert's `package.json`, or an exact version in that `package.json`. Then it reads the package's versions from the registry, in a container on the install network that reaches only the [registry proxy](trust-boundary.md#dependency-installs), without credentials. It asks for npm's abbreviated document (`Accept: application/vnd.npm.install-v1+json`). An answer over 8 MB stops the container and counts as too large. Of the answer it keeps only the version keys, each checked to be a strict version, and whether each version is deprecated. The deprecation message and anything else the publisher wrote are dropped. A version is **allowed** when it is released, not a prerelease, not deprecated and outside every vulnerable range of the task's alerts.
- **A target per vulnerable version.** Each resolved version inside a vulnerable range gets a target of its own: the lowest allowed version above it in its own major, else the lowest allowed one above it, flagged as a major bump. Never a downgrade. A package resolved at two majors (`3.10.1` and `4.17.20`) is required at each by different dependents, so each moves within its own line, and the agent is told not to move them all to one version.
- The timeline gets a `registry` entry with the facts. The task's text gets a `## Registry facts` section: the package, the resolved versions, each vulnerable one with the file it came from and its target with its major-bump flag, up to 5 other allowed versions (the highest of each major) and the deprecated versions that would otherwise be allowed, named by version only. The agent is told to move each version to its target. A run that resumes a session gets the section as a message too; a [fresh follow-up](#how-a-follow-up-round-continues) reads it in the task.
- **Looks fixed**: if no resolved version is inside any alert's range, the registry is not asked. The section says the alerts look fixed already, and tells the agent not to upgrade anything but to stop and report with `TILLER: NEEDS_HUMAN`.
- **Nothing allowed**: if a vulnerable version has no allowed version above it, the task goes to `WAITING_FOR_HUMAN` without running the agent, and the timeline says why. Enqueue it again to run the agent anyway, without a target (the facts are not read again), or cancel it.
- **No registry facts**: the run goes on without the section, and the timeline says why (`no registry facts: …`). Some reasons stay for the task, and the facts are not read again: the ecosystem is not npm (only npm is read yet), there is no registry proxy (none configured, as on Kubernetes without one), no version is found at the base commit, a range cannot be read, the document is too large, or the task's image has no `node` to read the registry with (a Python image in a repository that also has an npm alert). Others may pass: the registry does not answer, times out or sends something unreadable, or GitHub cannot be asked again for an alert imported before the factory kept vulnerable ranges. Those are marked `(read again before the next run)`, and the facts are read again before each run until they are read or the reason is one that stays. This never fails a run.
- **Not imported**: when it reads the facts of an npm package, the factory scans the JS/TS sources under each alert's manifest directory (skipping `node_modules`, `dist` and test fixtures) for a static import, `require` or dynamic `import()` of the package or a subpath of it, and scans the delivered change again before the pull request; when none is found, the timeline, the `## Registry facts` section and the pull request note that the tests say nothing about the new version (an import the change adds is noted as `now imported`, and a scan that cannot run notes nothing). A note only, never a failure.

- **The agent edits the manifest**: `package.json`, `go.mod`, `pyproject.toml`, or an override there for a package that only a dependency needs. The task's text and the prompts tell it so, and tell it not to write lockfile entries by hand. The dependencies installed in its workspace stay the old ones during the run.
- **The factory writes the lockfile.** When the branch changes a manifest, the factory runs the repository's package manager on a clean export of the commit, in an install container that reaches only the [registry proxy](trust-boundary.md#dependency-installs), without credentials, like the dependency install of verification. It takes back the lockfile alone (for Go, each changed module's `go.mod` and `go.sum`) as a regular file, refusing any path that runs through a link, turns the proxy's addresses in it back into the registries' own, commits it to the task branch (`Update pnpm-lock.yaml`), and verification runs on that commit: a fresh install from the new lockfile and the full suite.
- **The lockfile is made from the base's, not from the agent's.** Before the package manager runs, the factory puts the lockfile of the commit the change is measured from (after an [update](pull-requests.md#when-the-base-branch-moves), the updated base) into the export; a package manager keeps every entry that still fits, so an entry the agent wrote would otherwise stay. A lockfile the change moved or renamed starts from the one at the old place. One the base did not have is made from the manifests alone; when the package manager then writes none, the step fails and says to remove it. So **when the dependencies of a manifest (or the package manager's settings) changed, edits of its lockfile are not kept**: the timeline says so (`lockfile edits of the branch not kept: …`), and a version of a package that only a dependency needs goes into the manifest (an override, a resolution, a constraint). **When only the lockfile changed**, or beside it only what decides no dependency (a script, the root package's version), nothing is put back: the edit stays, is checked and verified like any change, and can be delivered; the second reader reads it as the agent's. A [`lock`](repositories.md#the-profile) command of the profile that is not the factory's own runs on the change as it is, with the agent's lockfile.
- **The lockfile is made once.** While the lockfile, the manifests, the package manager's settings and the base commit stay as they were when the step last ran, a later delivery (`tiller task verify`, a review round) keeps it: a new release on the registry does not change a branch nobody touched. A change to one of them that decides a dependency, or an update of the base, makes it from the base's again, and a version range may then resolve to a newer release. That holds for taking a change back too: once an override or a `.pnpmfile.cjs` is gone from the branch, what it brought into the lockfile goes with it, and a lockfile whose manifests are the base's again goes back to the base's.
- **Go: only modules the base commit names.** The registry proxy serves an install the Go modules that a `go.mod`, `go.sum`, `go.work` or `go.work.sum` of the task's base commit names, and for a task made from Go alerts the alerted module; see [Go modules are served by list](trust-boundary.md#go-modules-are-served-by-list). An update that needs a module the repository did not have before (a new dependency of the fixed version) fails in `go mod tidy` with `registry proxy: Go module … is not in a go.mod or go.sum of the base commit`. Add that module on the base branch yourself.
- **A failed lockfile step is a failed verification.** The package manager's error is the verdict, and nothing is verified or pushed. Enqueue the task again and the agent gets the error with the rest of the verdict, as after failing tests; it fixes the manifest, not the lockfile.
- **The factory checks the resolved version.** For a task of npm, Go or pip alerts, once the lockfile step has passed, the factory reads the version(s) the lockfile at the new head resolves the package to, from the same files it read at the base commit. It checks each one against the vulnerable ranges kept with the alerts and, for npm, the registry facts read at the task's current base. Facts read at another base (the base branch was merged in since), or a read that failed in a way that may pass, are read again first, as before a run; an alert whose range is not stored or cannot be read is asked of GitHub again. The check fails closed:
  - **Not allowed**: a version inside any alert's vulnerable range, or a deprecated version the change brought in, fails verification, as a failed lockfile step does. Nothing is tested or pushed. The verdict names the version and why (`resolved lodash 4.18.0: not allowed (deprecated on the registry)`, `… (inside the vulnerable range < 4.17.22 of alert #1)`), and the agent gets it with the rest of the verdict when the task is enqueued again. A vulnerable version fails even if the base commit already had it.
  - **Deprecated, but already there**: a deprecated version the base commit already resolved in the same lockfile is a note, not a failure (`… (deprecated on the registry, but the base commit already resolved it there)`). The same version brought into another lockfile is a new copy, and fails.
  - **Allowed, not the target**: verification goes on, and the verdict notes it (`resolved lodash 5.0.0: allowed, not the target (target: 4.18.1)`).
  - **The target**: verification goes on, with `resolved lodash 4.18.1: allowed (target)`.
  - **Removed**: a lockfile that was read and does not list the package passes (`lodash is in none of pnpm-lock.yaml: removed`). An entry of the package from git, a tarball, a URL or a directory is not "removed": the lockfile cannot tell which version it installs, and verification fails, naming the entry. Only the new head is held to that: a change that replaces such an entry by a fixed version of the registry passes. For npm that includes an override of the `package.json` beside the lockfile, which `package-lock.json` does not record; a tarball URL on any other host counts as a private registry's. The repository's own workspace package of the same name is not an entry of the registry's.
  - **Range not known**: an alert whose vulnerable range is still not known after asking GitHub again holds every version. Verification fails with `cannot read the vulnerable range of alert #1; a human decides`.
  - **Lockfile not read**: a lockfile that is there but cannot be read (`bun.lockb`, `package-lock.json` or `npm-shrinkwrap.json` v1, `pnpm-lock.yaml` from before v6, one that does not parse, a failed `git show`) fails verification, naming the file and why. A lockfile is read the way its package manager reads it, and one the package manager may read another way cannot be read either: a JSON lockfile that gives a key twice, a `package-lock.json` of version 3 that still has the legacy `dependencies` tree or one of version 2 whose legacy tree locks the package at other versions than `packages` does (npm 6 installs from that tree, npm 7 and later from `packages`), a `pnpm-lock.yaml` or Yarn Berry `yarn.lock` with a YAML anchor, alias, merge key (`<<`) or tag, a Yarn Berry entry whose `version` is not the version of its `resolution` (yarn installs the resolution). `uv.lock` and `poetry.lock` are read by a TOML parser, so what TOML rejects (a key given twice, say) does not parse. So does an alert on a file the check does not read at all, and so does a head where no lockfile was read at all and no manifest pins the package. `npm-shrinkwrap.json` is read as `package-lock.json` is, and wins over it in the same directory.

  Deprecation is checked against every version the registry marked deprecated, from the lowest version the base commit resolves the package to upward, prereleases included, not only the ones the task's text lists. A resolved version below that is not checked for deprecation, and the line says so. Facts recorded before the factory kept that full list are checked against the listed ones only, and the line says so. Without registry facts, or when the alerts looked fixed and the registry was not read, the ranges are still checked but deprecation is not, and the line says so.

  **Go and pip.** There are no registry facts (no target, no deprecation; each allowed line says what is not checked: retracted Go versions, yanked Python releases), only the ranges:
  - **Go**: the `go.mod` in the directory of each `go.mod` or `go.sum` an alert names, after `go mod tidy`. A tidy `go.mod` of `go 1.17` or later requires every module the build uses, so a module it does not list is removed. The module is the one the alert names, or the required module whose path is the longest prefix of the alert's package path. A `replace` by the same module at another version counts as that version. Fails closed: a pseudo-version, a `replace` by a directory or another module, and a `go.mod` before `go 1.17` that does not list the module.
  - **pip**: a requirements file an alert names (any `.txt`): each line that names the package must pin it with `==` (extras, markers and `--hash` allowed); `poetry.lock` and `uv.lock`, named by an alert or the nearest one at or above an alert's `pyproject.toml`; without one, `==` pins in `pyproject.toml`'s `[project]` dependencies, optional dependencies and dependency groups. Names compare as PEP 503 normalizes them, versions by PEP 440. A `poetry.lock` or `uv.lock` that no longer lists the package passes as removed; once one is read, the `pyproject.toml` pins are not. Fails closed: an unpinned requirement, a requirements file (or a `pyproject.toml` without a lockfile) that does not name the package (it lists what the project asks for, not everything installed, so a dependency of another package may still bring the vulnerable version in; `-r` and `-c` includes are not followed), a package from git, a directory or a URL, and a `pyproject.toml` that names the package elsewhere (`[tool.poetry.dependencies]`) without a lockfile. The lockfile step does not write `poetry.lock` without a [`lock`](repositories.md#the-profile) command in the profile (see the note below); the check reads it all the same.
  - An alert of npm, Go or pip on a file the check does not read (`Pipfile.lock`, `setup.py`, `.pnpmfile.cjs`) fails verification, as a lockfile that cannot be read does: `cannot read Pipfile.lock: the factory does not read Pipfile.lock for pip alerts (…)`. Only alerts of another ecosystem (Maven, Cargo, …) are skipped: `resolved-version check skipped: the alerts are of maven packages, not proven (…)`.

  **Stale alerts.** The check also holds the versions the base commit resolves against each alert's range. An alert whose range holds none of them may be stale, and a line says so; it never fails the check.

  The result is listed under `Resolved version, checked against the alerts and the registry facts:` in the verification note, in the pull request's body and in the task's status view in the dashboard.

The command comes from the profile's [`lock`](repositories.md#the-profile). A `.factory/factory.yaml` without one gets a command derived from the lockfile's name:

| Lockfile | Command |
| --- | --- |
| `pnpm-lock.yaml` | `pnpm install --lockfile-only --ignore-scripts` |
| `package-lock.json`, `npm-shrinkwrap.json` | `npm install --package-lock-only --ignore-scripts --no-audit --no-fund`; npm writes the `npm-shrinkwrap.json` where there is one, and the step takes back and commits either file of the directory |
| `yarn.lock` | `yarn install --mode update-lockfile` with a `.yarnrc.yml` (Berry), else `yarn install --ignore-scripts --non-interactive` |
| `bun.lock` | `bun install --lockfile-only` |
| `go.sum`, `go.mod` | `go mod tidy` in each module whose `go.mod` changed and is still there at the head |
| `uv.lock` | `uv lock` |
| `requirements.txt`, `pyproject.toml` without a lockfile | none: the manifest is what installs |

> [!NOTE]
> Poetry and bun's binary `bun.lockb` are not supported: a change to a manifest they cover fails the step with a message that says so. Update that lockfile outside the factory, move to `bun.lock`, or name a command in `lock` yourself. A lockfile of a toolchain the factory does not know (`Cargo.lock`, say) without a `lock` is left alone: the step skips it with a note in the log, and the delivery goes on to verification.

> [!WARNING]
> The step runs the repository's package manager, and with it code of the repository: pnpm loads `.pnpmfile.cjs` even with `--ignore-scripts`, Yarn Berry runs the `yarnPath` and plugins of `.yarnrc.yml`, bun's `--lockfile-only` takes no `--ignore-scripts`, and `uv lock` builds source distributions to read their metadata. The exposure is the same as that of verification's dependency install: the install network, which reaches the registry proxy and nothing else, no credentials, and of what the container wrote only the lockfiles are taken back.

uv's index URL is kept in the form the lockfile had (`https://pypi.org/simple`), so a lock changes only the packages that changed.

The first delivery that touches a manifest runs the step even when the lockfile is already in step: that costs one container and no commit.

A manifest the change deletes or moves away is no module of the head: a deleted Go module is not tidied (the module it moved to is), and a lockfile whose own manifest next to it is gone is not updated. A deleted workspace member's `package.json` still updates the lockfile of its workspace.

Import does not queue these tasks unless the repository has `security.queue: auto`. Then the factory queues each new task within the repository's daily limits, runs the preflight first as for any task, and the timeline names the setting. A task made from alerts whose earlier task failed or was cancelled always waits for a human. See [Automatic queueing](configuration-security.md#automatic-queueing). The credential needs `Dependabot alerts: read`; [`tiller doctor`](operations.md#doctor) checks it for each such repository.

To switch it on for a repository:

1. On GitHub, Dependabot alerts are on for the repository: **Settings → Advanced Security** (on older plans **Code security**) → **Dependabot alerts → Enable**.
2. The credential can read them. For the [GitHub App](configuration-server.md#github-app): in the app's settings, **Permissions & events → Repository permissions → Dependabot alerts: Read-only**, and save. An app that is already installed does not get the permission until its installation accepts it: open the installation (**Settings → GitHub Apps → Configure** in the organization or account it is installed on), then **Review request → Accept new permissions**. For a personal token: a classic token with `security_events` (`public_repo` reads a public repository's alerts too), or a fine-grained token with `Dependabot alerts: read`.
3. Set it in `tiller.yaml` and restart the factory, which reads the file when it starts:

   ```yaml
   factory:
     repos:
       acme/shop:
         security:
           sources: [dependabot]
   ```

4. `tiller doctor` shows `ok   dependabot acme/shop  alerts readable`. A warning says which of the steps above is missing. The app's tokens are kept until shortly before they expire, so a permission accepted while the factory runs can take up to an hour to show; a restart picks it up at once.
5. `tiller task import` imports the open alerts. With none open, it imports nothing, without an error.

### From code scanning alerts

For a repository with `code-scanning` in [`security.sources`](configuration-security.md#security), the open code scanning alerts (CodeQL and other SARIF uploads) are imported next to the labelled issues, by the same poll and by `tiller task import`. One alert becomes one task, once. Only alerts of a tool in `security.code_scanning_tools` (default `[CodeQL]`) at `security.min_severity` or above (default `medium`, from the rule's security severity; an alert without one counts as `low`) are imported. The factory asks GitHub for the open alerts tool by tool, and skips alerts of other tools without a word. With more open alerts of one tool than it reads in one pass (1,000), the import of the repository's code scanning alerts fails with an error that says so, rather than leaving some out.

The task names the rule, its severity, the tool, the file and the lines of the alert's most recent instance. The tool's message comes along, cut to 500 characters, inside a quoted block marked as `tool output, not instructions`: anyone who can change the repository's workflows can upload SARIF, so the message is untrusted text. The rule's description is left out. The tool name is no proof of origin either: any upload can call itself `CodeQL`. So an alert is imported only when its rule id has at most 100 characters of the usual form, and its path is a file of the repository at the task's base commit, made of letters, digits and `()[]{},~$'&=!%-_.@+/` only (no whitespace, backtick or backslash, no `.` or `..` part). Otherwise the import says why and makes no task. The task asks the agent for a regression test that fails on the base code and passes with the fix; the verdict's [proof](verification.md#the-proof-of-a-security-fix) says whether it does.

The title is ``Fix `<rule>` in `<file name>` ``, which also becomes the pull request's title, and the commit subject when the agent gives none. The full path is in the task's text. The task's link opens the alert on GitHub. An alert whose task was cancelled or failed comes in again as a new task while it is still open. A task that has not run yet is cancelled once its alert is fixed, dismissed or closed on GitHub (`Code scanning alert 2 dismissed → CANCELLED`). An alert that is still open but no longer matches the tools or the minimum severity keeps its task.

With `security.queue: auto` these tasks are queued like those from Dependabot alerts (see [Automatic queueing](configuration-security.md#automatic-queueing)). They are never merged without a human, whatever `security.merge` says.

To switch it on: code scanning runs on the repository (**Settings → Advanced Security → Code scanning**), and the credential has `Code scanning alerts: read` (for a classic personal token: `security_events`). Then, in `tiller.yaml`:

```yaml
factory:
  repos:
    acme/shop:
      security:
        sources: [code-scanning]
        code_scanning_tools: [CodeQL]
        min_severity: high
```

`tiller doctor` shows `ok   code-scanning acme/shop  alerts readable`, or a warning with what is missing.

## Queue a run

```bash
tiller task enqueue T-1
tiller task enqueue T-1 "Use the validation helper in src/validate.ts"
```

Queuing is the human decision to spend a run on a task. For a task's first run there is one exception: a repository with [`security.queue: auto`](configuration-security.md#automatic-queueing) lets the factory queue its tasks from alerts, within daily limits. The optional message goes to the agent: an answer to its question, feedback on its work, a direction. The worker picks up queued runs; `tiller ui` and `tiller daemon` host it, and `tiller task run` executes the queue in the foreground until it is empty.

A run can be queued when the task is `IMPORTED`, `WAITING_FOR_HUMAN`, `REVIEW`, `PR_OPEN` or `FAILED`.

| Option | Meaning |
| --- | --- |
| `--no-preflight` | Start the first run without the assessment. |
| `--model <id>` | Run on this model from now on. `default` goes back to the default. |
| `--out-of-order` | Start without waiting: for the part before it in a split (also one that was [cancelled and not replaced](#splits)), or for work its files [overlap](#tasks-that-touch-the-same-files) with. Also works on a task that is already queued. |
| `--approach` | Before the first run, have the [approach](#approach) written and wait for a person to approve it. |

### Tasks that touch the same files

Two tasks that change the same files and run side by side meet again later. One of them is merged first, and the other finds its base branch moved: the factory merges the base into its branch, often with conflicts. A task therefore waits before its first run when its files overlap with work in flight on the same repository:

- a task whose run is under way,
- a task of the factory with an open pull request, or
- a task that has run and is not done yet: any state but `COMPLETED`, `CANCELLED` and `FAILED`, with or without a pull request. This covers a task queued for the next round of the [review loop](review-loop.md) before its pull request opens, and a task in `WAITING_FOR_HUMAN` or `REVIEW` after a run. Its next run moves the base just as a running task's does.

A task that has not had a run yet holds no one back, even when its preflight stopped it in `WAITING_FOR_HUMAN`.

The hold is on by default. [`factory.queue.overlap`](configuration-factory.md#factoryqueue) turns it off, for the factory or for one repository. A task that waits for a person (`REVIEW`, `WAITING_FOR_HUMAN`, `PR_OPEN`) stops holding after [`factory.queue.overlap_stale_days`](configuration-factory.md#factoryqueue) without activity (see the rules below), and at once when a person [parks](#park-a-task) it.

The files are the ones the [preflight](#preflight) estimated, for both tasks. A directory or a glob in the estimate stands for every file below it. Brackets that form a whole path segment, as in the dynamic routes of Next.js and SvelteKit (`app/[id]/page.tsx`), are part of the name, and so are parentheses (`app/(marketing)/page.tsx`).

The task is assessed as usual. If the assessment passes and the files overlap, the task goes back to `QUEUED` instead of starting its run. It starts by itself once the other task is done: its pull request merged or closed, or the task `COMPLETED`, `CANCELLED` or `FAILED`. It is not assessed a second time. A task queued again later, with the assessment it already has, waits the same way.

A task that was held back starts from the current head of the branch it started on, so it builds on the change it waited for. The timeline says `base moved to the current default branch: 1a2b3c4d → 5e6f7a8b (it waited for overlapping work)`. Without the hold, a task you created by hand keeps the base it was created at.

The task page, `tiller task show` and the timeline say what the task waits for, why, and what you can do about it, for example:

```text
waits for T-12 (PR #48 open): both are expected to change src/export.ts. Starts when that pull request is merged or closed. Three ways out: wait, park T-12, or send this one out of order
```

or, for a task that has run and has no pull request yet:

```text
waits for T-12 (WAITING_FOR_HUMAN, no open pull request): both are expected to change src/export.ts. Starts once T-12 is done (its pull request merged or closed, or the task completed, cancelled or failed). Three ways out: wait, park T-12, or send this one out of order
```

The three ways out:

- **Wait.** The task starts by itself when the other one is done.
- **Park the other task** ([below](#park-a-task)), when it waits on purpose: no overlapping task waits for it any more.
- **Send this one out of order**: `tiller task enqueue T-1 --out-of-order` (also on a queued task) or **Start without waiting** on the task page. Only this task stops waiting. The timeline records who did it.

A task waiting for a person, and a pull request waiting for its review, hold the tasks that overlap with them until someone acts, for at most [`factory.queue.overlap_stale_days`](configuration-factory.md#factoryqueue) (default 3) without activity.

A few rules:

- **No estimate, no wait.** A task queued without the preflight (`--no-preflight`, or with the preflight off), or whose assessment failed, is never held back. It does not hold anyone else back either.
- **Only the first run waits.** Later runs of a task (answers, review feedback, updates) are not held back.
- **A failed task holds no one back,** even with its pull request open: nothing moves it on until a human does. The task page still names the overlap, for example `overlaps with T-12 (FAILED, PR #48 open): both are expected to change src/export.ts. Does not wait for a failed task`.
- **A stale task holds no one back.** A task in `REVIEW`, `WAITING_FOR_HUMAN` or `PR_OPEN` with no activity for [`factory.queue.overlap_stale_days`](configuration-factory.md#factoryqueue) days (default 3; `0` = never) no longer holds. Activity is what moves the work: a person's action on the task (a message, an enqueue, sending findings, a change of state), a run starting or finishing, a push by the factory, and for a task in `PR_OPEN` a person's comment or review on the pull request. A CI result or rerun, a bot's comment and a push by anyone else do not count: they leave a forgotten pull request stale. [`factory.queue`](configuration-factory.md#factoryqueue) has the full list. A running task, and one queued for its next round, never go stale. A task held back by it starts on the next pass of the queue; any activity on the stale task makes it hold again for tasks that have not started yet. The task page and `tiller task show` still name the overlap, for example `overlaps with T-12 (WAITING_FOR_HUMAN, no activity for 4 days): both are expected to change src/export.ts. Does not wait for a task without activity for 3 days`.
- **`tiller task run`** ends when nothing else can start. It lists each task that stays queued and what it waits for. A later run of the queue starts it.
- **Attempts of one task** ([`tiller task attempts`](#attempts-try-a-task-more-than-once)) do not wait for each other.
- **A task does not wait for work that waits for it.** A part of a [split](#splits) waits for the part before it to be merged. A task that builds on this one, because it waits for it directly, through a split of it, or further down the series, never holds it back by their files. Otherwise each would wait for the other.
- **Turned off.** With `queue.overlap: off` no task waits for overlapping work and the task page names no overlap. See [`factory.queue`](configuration-factory.md#factoryqueue).

### Park a task

A pull request that is finished but must wait, for a release say, would hold every overlapping task for as long as it is open. Park its task:

```bash
tiller task park T-12
tiller task unpark T-12
```

**Park** on the task page does the same, and so does the comment `/tiller park` on the pull request, [written exactly so](pull-requests.md#how-to-write-tiller-park-and-tiller-unpark), from [someone who may command the agent](pull-requests.md#who-may-command-the-agent).

While a task is parked:

- No task waits for it because of overlapping files, and the overlap is not named anywhere. The next part of a [split](#splits) still waits for a parked part before it, because it builds on that work.
- The factory keeps its own [auto-merge](configuration-security.md#auto-merge) off. Auto-merge a person turned on in GitHub is left alone.
- The task page and `tiller task show` say that it is parked, since when and by whom.
- Everything else goes on as before: runs you queue, updates, the repository's CI. You may merge the pull request on GitHub, which completes the task.

Parking is a switch on the task, not a state. A task can be parked when it is being worked on or has run, and is not `COMPLETED` or `CANCELLED`. Any other task holds no one, so parking it is refused with that reason.

Tasks that ran past the parked one may have moved its base branch. **Unpark** therefore brings the task up to date first, as [an update](pull-requests.md#when-the-base-branch-moves) does: a clean merge is verified and pushed, conflicts go to the agent.

| At the time of unparking | What happens |
| --- | --- |
| The base branch has not moved. | Unparked, nothing to update. |
| The base branch moved. | The update runs, and the task is unparked once it has started. |
| The update fails, for example because GitHub cannot be reached. | The task stays parked and the error is shown. Unpark it again. |
| The task waits for a person, is queued or is running, an earlier update is still open, or this host has no workspace of a task with a pull request. | Unparked, without an update. The answer says that an update is needed, and how and when to run it. |

An unparked task holds overlapping tasks again, those that have not started yet.

## Preflight

Before a task's first run, a read-only agent assesses it. It sees the repository mounted read-only and has no editing tools. It reports:

- a summary of the work,
- the files it expects to be created or changed,
- the distinct domain concepts involved,
- new dependencies and risks a reviewer must know about,
- questions where a wrong guess would waste the implementation,
- for a task over the limits, a split into parts that can each be merged on their own.

The factory, not the agent, decides what happens next. It compares the estimate with its limits — by default **10 files and 3 concepts**, with a tolerance of 20 %, so twelve files against a limit of ten is not a reason to stop. A task that is too large, has blocking questions, or whose assessment failed stops at `WAITING_FOR_HUMAN` with the report on the task. Otherwise the run starts.

The agent's report is a JSON block at the end of its answer. When that block is missing, cut off or not valid JSON, the factory runs the assessment once more with the same prompt. The timeline says so (`Preflight report could not be read: …`), and both runs count toward the task's cost. The assessment fails only when the second report cannot be read either. An agent that did not finish (a limit, a full disk) is not run again.

An assessment cut off by the model API's [rate limit](operations.md#model-api-rate-limits) (HTTP 429) is not a failed assessment. The task goes back to `QUEUED` with the same back-off and the same count of retries as a write run (`model API rate limit on <model>; retrying at <time> (retry 1 of 5)`), the preflight shows as `rate_limited`, and the assessment runs again once the back-off ends. No human is needed. What the cut-off assessments spent counts toward the task's cost and is added to the preflight that follows, also when the task is queued later with `--no-preflight`. After 5 retries in a row the task is `FAILED`; queuing it again assesses it anew.

A task is assessed once. When it stops, you have these choices:

- **Run as one task**: the dashboard's button next to the proposed split, or `tiller task enqueue T-1 --as-one`. The task runs regardless of the limits, without the split.
- **Accept recommendations**: the dashboard's button next to the questions, or `tiller task enqueue T-1 --accept-recommendations`. Each question is answered with the option it recommends. It is offered only when every question carries a recommendation. A question carries one only in the form the preflight is asked for, `Recommended: <option>` after the question; a question that merely mentions the word ("the not-recommended API") does not. For a task that was also too large, accepting needs **Run as one task** too, so the timeline records that the split was not taken: the dashboard's button does both, and on the command line add `--as-one`.
- **Queue it again** with your answers as the message.
- **Approve the split** with `tiller task split T-1`.
- **Cancel** it.

An answer to the gate is taken once. A second click, or a task that has moved on meanwhile, is refused and nothing is written.

### Answering with the recommendations by setting

`accept_recommendations: true` under `preflight:` answers the questions without a human: when every question of the report carries a recommendation, the task goes on to its run, and the write run is told to implement the recommended options. The run's task text has that under `From the factory`, apart from what humans said. The preflight's verdict is then `answered`, and the timeline says so (`Preflight passed: questions answered with their recommendations … (accept_recommendations, …). The run starts.`). Off by default.

It answers questions only. A task over the size limits, including the limits of its model in [`factory.model_limits`](configuration-models.md#factorymodel_limits), still stops at `WAITING_FOR_HUMAN`, whatever the setting says. A question without a recommendation also stops the task.

It is set in the factory's `tiller.yaml` only: under `factory.preflight` for all repositories, or under `preflight:` of a repository's entry in `factory.projects` for that one:

```yaml
factory:
  projects:
    - repo: acme/shop
      profile: shop
      config: default
      preflight: { accept_recommendations: true }
```

> [!WARNING]
> A repository's own `.factory/factory.yaml` cannot set it. Whoever can write to the repository must not be able to switch off a human gate. A repository file that sets it, to `true` or `false`, is an error that stops the task's preflight: `.factory/factory.yaml: preflight.accept_recommendations is a setting of the factory's tiller.yaml only (factory.preflight, or preflight: of the repository's entry in factory.projects); a repository cannot set it`.

### Limits per repository and per model

Each limit is looked up on its own, in this order, and the first level that sets it wins:

1. `.factory/factory.yaml` in the repository, read from git at the task's base commit:
   ```yaml
   preflight:
     max_files: 20
   ```
2. The repository's entry under `factory.projects` in `tiller.yaml`.
3. The entry of the model the task's next run uses, under [`factory.model_limits`](configuration-models.md#factorymodel_limits) in `tiller.yaml`. This is the model chosen for the task, else the default model, else the model of its config.
4. `factory.preflight` in `tiller.yaml`.

The report says which model's limits applied. A task you will run on a larger model is judged against that model's limits, so choose the model before you queue the task.

The keys of `preflight:` in the repository file and in a project entry are `enabled`, `max_files`, `max_concepts` and `tolerance`. A project entry also takes [`accept_recommendations`](#answering-with-the-recommendations-by-setting); the repository file does not. A model's entry sets `max_files` and `max_concepts` only. An empty `preflight:` in the repository file sets nothing: the levels below apply, as without it.

### Splits

`tiller task split T-1` turns the parts the preflight proposed into tasks of their own and cancels the original.

Parts run in order. Each part waits for the one before it to be merged, because it builds on that work. A part you queue early stays queued and starts by itself when its turn comes. `enqueue --out-of-order` starts one without waiting. `tiller task show` and the task page name the part a task waits for.

When the part a task waits for is replaced, the task waits for what replaced it:

- **The part is split again.** Its own preflight can propose a split too. Once that split is approved, the task waits for the last of the new parts, because together they are the part it builds on. For example, T-124 is split into T-127 and T-128, and T-128 waits for T-127. If T-127 is then split into T-132 and T-133, T-128 waits for T-133. The task's timeline records the change.
- **Another attempt is picked.** If the part was tried as [several attempts](#attempts-try-a-task-more-than-once) and one of them is picked, the task waits for the picked attempt.

A task that waits for another task and is itself split passes that wait on to its first part. If T-128 above is split, its first part waits for T-133.

A part that waited starts from the current head of its branch, which has the part before it merged. The first run after that merge brings the task there once, even when the task ran before, for example on an earlier base:

- With nothing of its own yet (no commit, no pull request, nothing left in its workspace), its workspace is made again at that head. The timeline says `base moved to the current default branch: 1a2b3c4d → 5e6f7a8b (it waited for T-133)`. If the task is already at that head, nothing moves and the timeline says `starts from the current default branch at 5e6f7a8b (it waited for T-133)`.
- With commits of its own, the factory merges the branch into it first, as [`tiller task update`](cli.md#pull-requests-verification-ci) does. The timeline says `update 1a2b3c4d → 5e6f7a8b (it waited for T-133): merged without conflicts`. If files conflict, the conflict markers stay in them and the agent resolves them in that run.

Only a run that is the first since the merge does this. A task with a run that started after the part before it was merged is left alone, for example a task whose pull request has been open since before. If an earlier update from the base branch is still open (its conflicts not resolved yet), nothing is merged and the catch-up is not tried again. The run resolves the open update, as any run does, and the timeline says:

```text
base not brought up to date (it waited for T-133): an earlier update is still open; after it is resolved run tiller task update
```

Once that update is resolved, bring the task up to date with `tiller task update T-128`.

A part that was cancelled and not replaced (cancelled by hand, or its pull request closed without merging) does not release the task that waits for it. That task stays held, and its state says why and what releases it:

```text
held: T-127, the part before it, was cancelled and not replaced. It starts when a person queues it with --out-of-order, or when T-127 is replaced (split, or another attempt of it picked)
```

To start it anyway, use `tiller task enqueue T-128 --out-of-order` (this also works on a queued task) or **Start without waiting** on the task page.

## Approach

For a task where a wrong approach is expensive to undo, a person can check how the agent will do it before it writes any code. A read-only agent writes the approach in three parts: the rule the change applies, what it deliberately leaves out, and how it will be tested. The first run waits until a person approves that text or replaces it, and is then told the approved text.

The step is on only with [`factory.approach.enabled`](configuration-factory.md#factoryapproach) (default off, recommended on). A task then wants an approach when:

- it was queued asking for one: `tiller task enqueue T-1 --approach`, or **Write the approach first** in the dashboard;
- a file of its [preflight](#preflight) estimate matches its repository's [`approach.paths`](configuration-factory.md#approach);
- its repository lists `approach.paths` and the task has no estimate, because the preflight is off, was skipped (`--no-preflight`) or failed. What the task changes is not known, so the factory asks for the approach to be safe.

The approach is written after the preflight has passed, read-only and with the preflight's limits. While it is written the task shows `PREFLIGHT`; afterwards it is `WAITING_FOR_HUMAN`, and the timeline shows the approach and what to do next. Look at it with:

```bash
tiller task approach T-1
```

Then either approve the agent's text, or replace it with your own from a file or from standard input:

```bash
tiller task approach T-1 --approve
tiller task approach T-1 --correct approach.md
tiller task approach T-1 --correct - < approach.md
```

Either queues the task, and the timeline records who approved or corrected it. A plain `tiller task enqueue`, with or without `--no-preflight`, does not start the run while the approach waits: it is refused and names these two commands. If the agent's run failed, there is nothing to approve: queue the task again to have the approach written again, or write it yourself with `--correct`.

### In the dashboard

- **Request**: on a task that has not run yet, tick **Write the approach first** next to the preflight options and enqueue. The checkbox is shown only with `factory.approach.enabled`.
- **Approve**: while the approach waits, the task page shows it above the composer. **Approve** queues the task with the agent's text. The composer is hidden there, because a plain enqueue does not start the run.
- **Correct**: **Correct it** opens the agent's text, as it is when you click, for editing. **Approve corrected text** approves your text instead, and the first run follows it. If the agent's run failed, the card has an empty box for your own approach, and the composer's **Write it again** has it written again.

The timeline shows each step as an **Approach** entry: who asked for it, the agent's text with its conversation behind **Approach conversation** (as with the preflight's **Assessment conversation**), and who approved or corrected it. On the page the entry leaves out the closing `Next:` with the `tiller task approach` commands: the card's buttons do the same. The API calls behind the buttons are `POST /api/tasks/:id/enqueue` with `"approach": true`, `POST /api/tasks/:id/approach/approve`, and `POST /api/tasks/:id/approach/correct` with `{"text": "…"}`. `GET /api/tasks/:id` returns the approach under `approach`: its `state` (`requested`, `waiting`, `failed`, `approved`), the agent's `text`, `approved_text`, `approved_by` and `corrected`.

> [!NOTE]
> Approving or correcting an approach, and asking for one, is a person's decision. It is refused for [MCP](mcp.md#what-stays-with-a-person) clients.



## What a run does

1. The task's workspace is prepared. A task starts from the repository's base branch ([`base`](configuration-factory.md#base), else the default branch), or from `--ref`. A task imported from an issue or alerts, or a part of a split, starts from the base branch as it is when its first run starts.
2. The agent works in its sandbox, with the task text, the skills and any human messages. It ends its run in one of two ways: with a summary of what it did, or with numbered questions.
3. Questions put the task into `WAITING_FOR_HUMAN`. Answer by queuing a run with the answer as the message.
4. A finished run is [verified](verification.md). A verified commit is pushed and a draft pull request is opened (`PR_OPEN`). Without a GitHub token, or when verification fails, the task goes to `REVIEW` and nothing is pushed.
5. A run that errors or times out leaves the task `FAILED`. It can be queued again. A run that stops at one of its [limits](configuration-models.md#agent-configs) shows on the timeline which limit and its value, for example `the run hit its turn limit of 150 turns (limits.max_turns)`. The same goes for `limits.timeout_s` and `limits.budget_usd`. A limit set for the run's model is named by that setting instead, for example `(factory.model_limits.claude-opus-5-5.max_turns)`. When the agent fails with any other error (a full disk, a sandbox that did not start), the timeline shows the last lines of its `agent.stderr.log`. A failed assessment shows them too. See [Operations](operations.md#disk).
6. A run cut off by the model API's rate limit (HTTP 429) does not fail its task. The task goes back to `QUEUED`, and its timeline says `model API rate limit on <model>; retrying at <time> (retry 1 of 5)`. No run on that model starts before that time. The wait is 5 minutes, doubled after each further cut-off run of the task in a row, up to an hour, or longer if the model API asked for longer. The retry continues the same session (a new one with [`factory.followup.continue: fresh`](#how-a-follow-up-round-continues)) and gets the same messages: the human's, the second reader's findings, or the conflicts of an [update from the base branch](pull-requests.md#when-the-base-branch-moves). The cut-off run gets no delivery and no pull request comment. Its cost counts. After 5 retries in a row the task is `FAILED`. Queue it again to start the count over. See [Operations](operations.md#model-api-rate-limits).

Every run is bounded by the limits of its agent config: turns, time and budget. An entry for the run's model under [`factory.model_limits`](configuration-models.md#factorymodel_limits) replaces them. `tiller task show` prints the limits of each run and where each came from. The budget is enforced by the model gateway, not by the agent. See [Trust boundary](trust-boundary.md#model-and-budget).

### How a follow-up round continues

A follow-up run is any run of a task after its first: after an answer, a message, the second reader's findings, a CI failure, the conflicts of an update, or a retry after a rate-limit cut-off. [`factory.followup.continue`](configuration-factory.md#factoryfollowup) decides how it goes on:

- `resume` (default): the run continues the agent's session (Claude Code `--resume`), so the agent remembers what it did and why. Its prompt holds only what is new: the open messages, under the factory's own notes.
- `fresh`: the run starts a new session. Its prompt (`prompts/factory/continue-fresh.md`) carries the task as the first run read it (with what the factory said with it, such as the setting's answer to the preflight's questions, and every earlier message from a human), the diff of the task's branch against its base, and then the same notes and open messages a resumed run gets. A diff over 60,000 characters is cut at a line end; a note then says how much is shown and names every file the branch changes. Work the workspace holds that no commit has yet (a run cut off during an update from the base branch leaves the merge and its work uncommitted) follows under its own heading: its diff against the branch head, cut at 20,000 characters the same way, and the new files by name. The new session's id is recorded on the run and the task as usual.

A task that has run but has no session to go on from starts a fresh one in either mode, with the prompt above. That is so when the agent failed before it started a session, when the factory was stopped or killed during the first run, when the task's config names another agent now, and when the session could not be resumed: Claude Code said that the session is gone, or two runs in a row failed before their first turn. One such failure (a container that did not start, a model server that is down) keeps the session. A run that reached its time limit is resumed like any other, and told that the last run ended early.

A run that ended early is not taken to have dealt with what it was told. The next run gets those messages again, a human's and the factory's, under a note that the last run was interrupted. A resumed session gets them after a run that was killed with the factory, or failed before its first turn, since its session may not have them; a fresh one after any run that ended with an error or at a limit. The run's manifest lists them with the new ones.

In both modes the factory adds the same notes: that verification of the last commit did not pass, that the last run was cut off by the rate limit or interrupted, or that a merge of the base branch is still open. The cut-off note is worded for the mode: a resumed session is told to go on where it stopped, a fresh one that the work may be unfinished and where to find it. The run's manifest names the prompt template it used (`continue.md` or `continue-fresh.md`, `implement.md` for a first run), and the log line of a run says `resumed` or `fresh session`.

Before every follow-up run, in both modes, the factory copies the task's agent state (its sessions) to `.cache/work/task-<id>.state.before-<run id>`, so a round can be replayed from where it started: [`tiller task followups --replay`](cli.md#follow-up-rounds) runs recorded rounds both ways to measure which setting delivers fixes for less. See [Disk](operations.md#disk) for what the copies cost.

## Look at a task

```bash
tiller task list
tiller task show T-1               # timeline: human messages, agent questions and summaries, runs
tiller task diff T-1               # the change against its base, as a patch
tiller task manifest <runId>       # what a run was made of
tiller task manifest <runId> --check
```

The UI shows the same, plus each run's full conversation with tool calls paired with their results, the diff, and the verification verdict.

`manifest --check` verifies that every input of a run is still there and unchanged, and exits with code 1 when something drifted.

## Choose the model

The model of a run is, in this order: the task's own choice, the factory default of the harness the task's agent config runs, the `model` of that config.

```bash
tiller task model                        # per harness: the default, and the models on offer
tiller task model claude-opus-5-5        # set the default of the harness offering it; `none` = each task's config decides
tiller task model none --harness codex   # the default of one harness (without --harness: claude-code)
tiller task model T-1 claude-opus-5-5    # one task, from its next run; `default` = no own choice
```

The models on offer are the lists of [`factory.models`](configuration-models.md#factorymodels) in `tiller.yaml`, one per harness. A task offers only the models of its config's harness: a model of another harness is refused with a message, when it is chosen and again when the run starts. The config still supplies the agent, the skills and the limits; the model that actually ran is what the run records. A follow-up run on another model continues the same session.

## Attempts: try a task more than once

To compare models or configs on real work, a task that has not run yet can be tried several times side by side. Each attempt is a task of its own, with its own workspace, branch, verification and draft pull request, so nothing else in the pipeline changes. A human compares the pull requests and picks one.

```yaml
# tiller.yaml
factory:
  attempts: { max: 3 }   # attempts one task may have, itself included; 1 (default) = off
```

```bash
tiller task attempts T-1 --models claude-opus-5-5,claude-sonnet-5-5   # one per model; T-1 takes the first
tiller task attempts T-1 --count 3                                     # three on the task's model
tiller task enqueue T-1 && tiller task enqueue T-2                     # nothing is queued for you
tiller task pick T-2                                                   # this one; the others are cancelled
```

- All attempts are [experiments](#experiments): left out of the metrics. The picked one counts again.
- Each pull request says which attempt it is, on which model, and names the others.
- `pick` cancels the other attempts and closes their open pull requests with a comment that names the picked one. While another attempt runs it is refused (`T-3 is running: wait for it, then pick`). Merge only the picked one: every attempt of an issue carries its `Closes #N`.
- They run side by side up to the factory's limit of runs at once.

## Close a task

A merged pull request completes its task and a closed one cancels it; the worker notices both. By hand:

```bash
tiller task complete T-1
tiller task cancel T-1
```

Which states each one accepts:

| State | `complete` | `cancel` |
|---|---|---|
| `IMPORTED`, `QUEUED`, `WAITING_FOR_HUMAN`, `REVIEW`, `PR_OPEN`, `FAILED` | yes | yes |
| `PREFLIGHT` | no | yes |
| `RUNNING` | no | no: wait for the run to end, then cancel |
| `COMPLETED`, `CANCELLED` | no | no |

A task can be completed without a run, from `IMPORTED` or `QUEUED`: the work may have been done elsewhere, and completing it releases the next part of a [split](#splits). A pull request merged while a follow-up run is queued completes its task the same way, and that run does not start.

Cancelling during `PREFLIGHT` moves the task to `CANCELLED` at once. The read-only preflight agent is not stopped: it ends at its own limit (30 turns or 10 minutes), its answer is dropped, and the timeline says `preflight ended after cancel`. What it spent is kept: it counts in the task's cost and in [`security.max_cost_usd_per_day`](configuration-security.md#automatic-queueing), and the preflight shows as `cancelled`.

## Metrics

```bash
tiller task metrics
```

The factory reports, over all tasks and per repository, config and model:

- a funnel: created, started, stopped by preflight, agent ran, delivered (verified), pull request opened, accepted;
- the first-pass rate: the share of delivered tasks that needed a single run and no human message;
- human interventions per task. Only messages from a human count (including second-reader findings a person [sent by hand](second-reader.md#send-findings-by-hand)), not the factory's own messages to the agent;
- cost per delivered task and total cost;
- a moved base, week by week: for the tasks that ran, grouped by the week they were created (starting Monday, UTC), how many the queue [held back](#tasks-that-touch-the-same-files), and the base merges and conflicts per task. A base merge is an [update from the base branch](pull-requests.md#when-the-base-branch-moves). A conflict is an update that left conflicts, or a pull request found conflicting with its base. A conflict found on the pull request and the update that merges the same base head count once, in either order. Compare the weeks before and after tasks were held back.

### Experiments

Tasks you run to try the factory itself would distort these figures. Mark them:

```bash
tiller task experiment T-1 T-2
tiller task experiment T-1 --off
```

Tasks marked as experiments appear in no figure of the metrics.

## Limits

- One worker process executes runs, a few at a time. There is no pool of workers across machines.
- Tasks come from GitHub issues, Dependabot alerts (`security.sources: [dependabot]`), grouped per package, code scanning alerts (`security.sources: [code-scanning]`), one per alert, and the command line and UI. See [From Dependabot alerts](#from-dependabot-alerts) and [From code scanning alerts](#from-code-scanning-alerts). Jira and other trackers are not connected.
- A task belongs to one repository.
