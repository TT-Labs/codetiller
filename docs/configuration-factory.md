---
title: Factory settings
description: How many tasks run at once, disk limits, preflight, approach, git names, CI, the queue, follow-ups, and settings of single repositories in tiller.yaml.
---

These keys of `tiller.yaml` set how the factory runs tasks. See [Configuration](configuration.md) for a complete `tiller.yaml` with the defaults, and for where each key is described.

## factory.max_concurrent

How many tasks the factory runs at once, a positive integer. Default `2`. Each run is a sandbox with its own agent session, so the right number depends on the host's CPUs and memory and on the model API's rate limits. A small host or a Claude subscription token may need `1`; a strong host can take more. Any other value is an error when `tiller.yaml` is read. `tiller doctor` shows the value in use.

## factory.run_volume_days

After how many days without a use the worker removes a dependency volume that holds the install of one tree (`tiller-rundeps-…`: one change, or one base commit where the install copies the sources), a number of at least `1`. Default `7`. See [Disk space](operations.md#disk) for what is removed and when. Any other value is an error when the worker starts.

## factory.workspace_gb

How much one container may hold on the working directory's disk, in GB: a positive number, default `10`. Any other value is an error when `tiller.yaml` is read.

It applies to every container the factory starts — an agent's, a dependency install's, a test run's — and counts the directories of the working directory that the container can write: the task's workspace, the agent's saved state, a test run's report directory, and on Kubernetes what the pod prints, which is written there too. While the container runs, the factory measures them every 30 seconds, by the space they take on disk, without following links. When they hold more than the limit, it stops the container. An agent's run then fails, and the task's timeline says `the run's container was stopped: its workspace holds more than 10 GB, the most it may (factory.workspace_gb in tiller.yaml).`; a test run or an install ends with that line in its output.

The limit is on what the directories hold, not on what a run adds. A repository whose checkout and build output are larger than the limit fails on every run, 30 seconds after the container starts; the message then ends with `It was so at the first check: when the checkout alone is that large, the limit is too low for this repository.` Raise the limit for such a repository. The files a stopped container wrote stay in the task's workspace until the workspace is removed.

Two more things stop a container the same way: more than 2,000,000 files and directories there (each takes an inode), and a path there that the factory is not allowed to read (mode `000`, say) at two checks in a row, the same path both times, because what it cannot read it cannot count. Nothing else about the walk stops a container: files that vanish while they are counted are skipped, and a walk that fails for a reason of the factory's own (out of file handles, an I/O error) gives no verdict.

The walk costs time on a large tree, about 20 ms for each thousand files on a local disk and more on a network filesystem. The factory waits at least ten times as long as a walk took before the next one, so a slow walk is measured less often than every 30 seconds, and a container can pass the limit by what it writes in between.

A path longer than the system accepts (over 4096 characters) cannot be read and is not counted; it stops nothing. A container can put data there that this limit does not see. The same goes for a file that was deleted and is still being written.

What it does not count: a container's own filesystem and `/tmp`, which [`factory.container_gb`](#factorycontainer_gb) bounds, and the dependency volumes and package caches. See [Disk](operations.md#disk).

## factory.container_gb

How much one container may hold in its own filesystem, in GB: a positive number, default `10`. Any other value is an error when `tiller.yaml` is read.

A container's own filesystem is everything it writes outside its mounts: `/tmp`, its home directory, packages it installs for itself. That space is not the working directory's. On a Docker host it is Docker's disk, which all containers and images share; on Kubernetes it is the node's.

- **On a Docker host** the factory asks Docker every 30 seconds, with the same check that measures the workspace, how much the container has written (`docker inspect --size`, the size of its writable layer), and stops the container when it is over the limit. It applies to every container the factory starts. An agent's run then fails, and the timeline says `the run's container was stopped: its own filesystem (what it wrote outside its workspace, /tmp included) holds more than 10 GB, the most it may (factory.container_gb in tiller.yaml).`
- **On Kubernetes** the value is the pod's `ephemeral-storage` limit, and the kubelet evicts a pod that passes it. `TILLER_EPHEMERAL_STORAGE` on the factory's container, where it is set, is used in place of this setting.

On a Docker host this is a measurement, not a quota, with these edges:

- A container can pass the limit by what it writes in 30 seconds.
- A file that was deleted while a process still holds it open takes space and is not counted.
- A sparse file counts by the space it takes, not by its length.
- Scratch directories mounted as tmpfs are memory, not disk, and count against the container's memory.
- Dependency volumes and package caches are not part of a container's filesystem and are not counted: see [Disk](operations.md#disk).

## factory.preflight

The limits of the [preflight](tasks.md#preflight). `tolerance` is the share of a limit an estimate may exceed and still pass: with `0.2`, a limit of 10 files tolerates 12. `accept_recommendations` (default `false`) answers the preflight's questions with their recommendations instead of stopping the task, when every question carries one. A task over the size limits stops anyway. See [Answering with the recommendations by setting](tasks.md#answering-with-the-recommendations-by-setting). A repository can override the limits in its own `.factory/factory.yaml`, which wins over everything here. A model's entry in [`factory.model_limits`](configuration-models.md#factorymodel_limits) wins over the size limits here too.

> [!WARNING]
> `accept_recommendations` is set only in `tiller.yaml`: here, or in the `preflight:` of a repository's entry under [`factory.projects`](#factoryprojects). A repository's own `.factory/factory.yaml` cannot set it, because write access to a repository must not switch off a human gate. A repository file that sets it is an error naming the key and where it is set, and the task's preflight stops on it: `.factory/factory.yaml: preflight.accept_recommendations is a setting of the factory's tiller.yaml only (factory.preflight, or preflight: of the repository's entry in factory.projects); a repository cannot set it`.

## factory.approach

`enabled`: `true` or `false`. Default `false`. The master switch of the approach step: before the first write run of a task that wants one, a read-only agent writes the task's approach, and the task waits for a person to approve that text or replace it.

The approach has three parts: the rule the change applies, what it deliberately leaves out, and how it will be tested. The first run is told the approved text under its own heading, `## Approved approach`, and its run manifest (`manifest.json`) records it under `approach`: the SHA-256 of the text, who approved it, and whether the person replaced the agent's text.

With `enabled: true`, a task wants an approach when:

- it was queued asking for one, whatever its repository sets, or
- a file of its [preflight](tasks.md#preflight) estimate matches its repository's [`approach.paths`](#approach), or
- its repository lists `approach.paths` and the task has no estimate: the preflight is off, was skipped, or failed. What the task changes is not known, so it may change those paths.

A task that wants none runs as before: no approach run, no timeline entry.

The approach runs after the preflight has passed, the same way: read-only, with the preflight's fixed limits of 30 turns and 600 s, on the task's model, with the template `prompts/factory/approach.md`. Its run's manifest has the kind `approach`. While it runs the task shows `PREFLIGHT`; afterwards it is `WAITING_FOR_HUMAN`, and the timeline shows the approach and what to do next. Cancel, the model API's rate limit and the daily cost limit of [`security.max_cost_usd_per_day`](configuration-security.md#security) act on it as on the preflight. Its cost counts toward the task's cost.

At that gate only a person moves the task on: `tiller task approach <id> --approve` takes the agent's text, `tiller task approach <id> --correct <file|->` replaces it with the text of a file, or of standard input for `-`. Either queues the task. A plain `tiller task enqueue`, with or without `--no-preflight`, is refused and names those two commands. If the agent's run failed, there is nothing to approve: enqueue again to have the approach written again, or write it yourself with `--correct`.

> [!WARNING]
> Approving or replacing an approach is a person's decision. It is not offered through [MCP](configuration-server.md#servermcp), whatever `server.mcp.tools` allows.

> **Recommended: `true`.** It costs nothing for tasks that want no approach. List `approach.paths` for the parts of a repository where a wrong approach is expensive to undo (authentication, payments, schema and migrations, public APIs), so a person checks the rule before the agent writes the change rather than after.

## factory.skills

Factory [skills](skills.md) every task receives, before the repository's own and the config's. Each entry is `<name>@<N>` for the file `skills/<name>/v<N>.md` in the working directory.

## factory.repo_map

`true` puts a short map of the repository into the context file (`CLAUDE.md`, `AGENTS.md`) of every write run, after the repository's own text and before the [skills](skills.md). Default: `false`. Recommended: `false` until a [paired comparison](evals.md#compare-two-benchmarks) on your own dataset shows the map pays (see below).

The map is made in plain code, without an agent, from the file list at the task's base commit (`git ls-tree`) and the repository's sandbox profile:

- the top-level directories and the docs an agent reads first (`README`, `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`);
- the packages (a directory with `package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml` and the like) and their layers (the directories under `src/`, `internal/` and similar). Directories starting with a dot, `node_modules`, `vendor` and build output are left out;
- where the tests live: their naming (`.test.ts`, `_test.go`, `test_*.py`, or the profile's `test_include`), whether they sit next to the code, the directories that hold most of them;
- the test command of the toolchain verification uses, the command for one test file, and `build`, `lint` and `checks` of the profile.

It has no file counts, so a file added to a directory that exists does not change it. A map is at most about 700 tokens; a large repository's layer lists are cut first.

Maps are kept per repository in `.cache/repo-maps/<owner>__<name>/<fingerprint>.md`, one file per layout. The fingerprint is a hash of what the map is made of. A run whose layout matches a stored map reads that file; a new package, a new layer directory, a changed test command or profile makes a new map. Deleting the directory is safe: maps are made again on the next run.

Only write runs get the map; the preflight and the readers do not. The manifest of a run with the map has its hash, layout fingerprint and size under `repo_map`, and `context_sha256` is the hash of the whole context file including it. Turned on here, the setting becomes part of the config the run records (`repo_map: true`), so its [config hash](configuration-models.md#the-config-hash) differs from a run without the map.

The paired comparison is the shipped `repo-map` config against `default` ([shipped configs](configuration-models.md#shipped-configs)). Benchmarks do not read `tiller.yaml`: they use the config's `repo_map`.

On a small repository the map shows nothing. On a benchmark of 12 tasks from [hono](https://github.com/honojs/hono), two repeats each, `repo-map` and `default` both passed 17 of 24, at the same cost, with 0.3 fewer turns a run (within rerun noise); `tiller compare` kept `default`. Those tasks take about five turns, so an agent barely explores; the map is meant for repositories where it spends many calls finding its way before the first edit. Measure it on such a repository of your own before turning it on.

## factory.attempts

`max`: how many attempts one task may have side by side, itself included, from 1 (default, off) to 10. See [Attempts](tasks.md#attempts-try-a-task-more-than-once).

## factory.git

Masks for what the factory names: the task's branch, the subject of each run's commit and the pull request's title. A team that links its tracker by key, Jira for example, puts the key where its convention wants it.

| Key | Default | Meaning |
| --- | --- | --- |
| `branch` | `tiller/{id}-{slug}` | The task's branch, named once when the task is created. Must contain `{id}` or `{key}`. |
| `commit` | `{subject}` | The subject line of a run's commit. |
| `pr_title` | `{title}` | The title of the draft pull request. |
| `author` | `TLR` | What `{author}` stands for: letters, digits, `.`, `_`, `-`, at most 16. |

| Placeholder | Value |
| --- | --- |
| `{id}` | The task, `T-10` (`t-10` in a branch). |
| `{key}` | The issue the task came from: `ABC-123` for Jira, `#74` for an issue of the same repository, `owner/name#74` for another one. Without an issue, the task's id. |
| `{slug}` | The first words of the title, lowercase, joined by `-`, at most 40 characters. |
| `{title}` | The task's title (its slug in a branch). |
| `{subject}` | `commit` only: the subject the agent proposes for its change, else the title. |
| `{author}` | The `author` setting. |

For example, the Jira key first everywhere:

```yaml
factory:
  git:
    branch: "feature/{key}-{slug}"            # feature/ABC-123-add-a-build-check
    commit: "[{key}][{author}] {subject}"     # [ABC-123][JSM] Propose a build check
    pr_title: "[{key}] {title}"
    author: JSM
```

A branch name is always one git takes. In a branch, every value is reduced to letters, digits, `-` and `_` (diacritics and spaces go). The fixed text of the mask is checked when the file is read: a space, `[ ] ~ ^ : ? * \`, `..`, `@{`, an empty part between slashes, or a part that starts with `.` or ends with `.lock` is refused with the reason.

Whatever the commit mask, the trailers `Tiller-Task`, `Tiller-Run` and `Refs` follow the subject and tie the commit to the task, the run and the issue.

A repository overrides any of these in `git:` of its own `.factory/factory.yaml`, read at the task's base commit. When a task is created a broken mask there is an error; later it is logged and the factory's masks are used.

## factory.ci

What happens when the repository's CI fails on a task's pull request. `ask`: a human sends the failure to the agent. `auto`: the factory does, at most `max_attempts` times per task. `off`: CI is not read, except on the pull requests of a repository with [`security.merge: auto`](configuration-security.md#auto-merge), where it decides the merge; no failure goes to the agent. See [Pull requests](pull-requests.md#the-repositorys-ci). `max_attempts` is a whole number, at least 1 (default 2). Any other value of `fix`, or another key under `ci`, is an error when `tiller.yaml` is read.

## factory.queue

`overlap`: whether a task whose files overlap with work in flight on the same repository waits before its first run. `hold` (default): it waits until that work is done, then starts from the base that already has it. `off`: it starts as soon as the queue reaches it, and the task page names no overlap. Work in flight is a running task, a task with an open pull request (unless it is `FAILED`), and a task that has run and is not `COMPLETED`, `CANCELLED` or `FAILED` (between rounds of the review loop, waiting for a person). A task a person [parked](tasks.md#park-a-task) is not among them, whatever its state. See [Tasks that touch the same files](tasks.md#tasks-that-touch-the-same-files). A repository overrides it in [`factory.repos.<owner/name>.queue`](#queue). Any other value is an error when `tiller.yaml` is read.

`overlap_stale_days`: after how many days without activity a task in `REVIEW`, `WAITING_FOR_HUMAN` or `PR_OPEN` no longer holds overlapping tasks back. Default: `3`. A whole number of days; `0` = never: such a task holds until it is done. The state decides, with or without an open pull request; a running task and a `QUEUED` one never go stale. The task page names the stale task all the same. When it becomes active again it holds again, for tasks that have not started yet; its branch is not updated by that.

What counts as activity:

| Counts | Does not count |
| --- | --- |
| A person's action on the task: a message, an enqueue, a `/tiller` command that queues a run, parking, a change of state. | The factory's own timeline entries: CI results, conflicts, base moves the pull request sync records. |
| A run starting or finishing. | A CI result or a rerun, whoever or whatever started it. |
| A push by the factory to the task's branch. | A push by anyone else. |
| In `PR_OPEN` only: a comment (in the conversation or on the diff) or a review on the pull request by a person, at the time GitHub gives it. | A comment or review by a bot, or by the account that opened the pull request (the factory's). |

The sync reads the comments and reviews about once a minute and keeps the time of the latest; the timeline gets no entry of it. Until a sync has read a pull request once, after an upgrade say, its task does not go stale in `PR_OPEN`, however quiet its timeline is. With a personal access token the factory's account is the token's, so what its owner writes on the pull request does not count, except a `/tiller` command that queues a run. A repository overrides it in [`factory.repos.<owner/name>.queue`](#queue). A negative number, a fraction or text is an error when `tiller.yaml` is read.

> [!NOTE]
> **Recommended `overlap_stale_days`: `3`, the default.** It outlasts a weekend: a question the agent asked on Friday still holds the overlapping work on Monday morning, when someone is likely to answer it. A task nobody touched for longer is likely forgotten, and holding everything behind it costs more than the conflict it may cause later. Raise it for a repository where a pull request regularly waits longer than that for its first review; a review under way keeps the pull request active by itself. Set `0` only where a moved base is expensive and people answer reliably.

> [!NOTE]
> **Recommended: `hold`, the default.** Two tasks that change the same files side by side meet again as a merge into the later one's branch, often with conflicts, which costs a fix run or a person. Holding the later one costs only waiting time, and only where the preflight's estimates overlap. The price: a pull request nobody reviews (`PR_OPEN`) and a task waiting for a person (`REVIEW`, `WAITING_FOR_HUMAN`) hold every overlapping task for up to `overlap_stale_days` without activity. Review, answer or cancel such tasks, [park](tasks.md#park-a-task) one that waits on purpose, or start one task with `tiller task enqueue --out-of-order`. Set `off` for a repository whose tasks rarely touch the same files, or whose open pull requests often sit for days while other work must go on: tasks then run side by side as before the hold existed, and the factory merges the moved base when a pull request falls behind. The hold needs the [preflight](#factorypreflight): without an estimate no task waits.

## factory.followup

`continue`: how a [follow-up run](tasks.md#how-a-follow-up-round-continues) of a task goes on, the run after an answer, a message, findings, a CI failure, the conflicts of an update or a rate-limit cut-off. `resume` (default): it continues the agent's session of the run before and is told only what was said since, as it always was. `fresh`: it starts a new session whose prompt (`prompts/factory/continue-fresh.md`) carries the task, the branch's diff against its base (cut at 60,000 characters, with a note naming every file it changes), any work the workspace holds that no commit has yet (cut at 20,000 characters, new files by name) and what was said since, with the same notes from the factory. A task without a session to resume starts a fresh one under either value. The new session's id is recorded as usual, and the run's manifest names the template (`continue.md` or `continue-fresh.md`). Any other value, or another key under `followup` than `continue` and `cache_ttl`, is an error when `tiller.yaml` is read.

Before every follow-up run, in either mode, the factory copies the task's agent state next to it, to `.cache/work/task-<id>.state.before-<run id>` (see [Disk](operations.md#disk)).

> [!NOTE]
> **Recommended: `fresh`.** `resume` remembers why the earlier runs did what they did, but each follow-up re-reads the whole earlier conversation, which costs more with every round and whose cache has usually expired by the time a person answers. `fresh` pays for reading the task and the diff again instead, and knows only what the diff and the messages tell it. On our own factory, nine recorded rounds replayed both ways with [`tiller task followups --replay`](cli.md#follow-up-rounds) cost $0.78 a round with `fresh` against $1.11 with `resume` (−$0.34, 95% interval −$0.53 to −$0.14), took 7 more turns, and delivered the same: 3 of 9 each. Nine rounds cannot show a small difference in what is delivered, so replay your own rounds (see [Measure a follow-up setting](evals.md#measure-a-follow-up-setting)) before you switch. The default stays `resume`, so an upgrade changes nothing.

`cache_ttl`: how long the model API keeps the prompt cache of a task's write runs, its first run and every follow-up. `5m` (default): the model API's own lifetime, five minutes; the gateway leaves the agent's cache lifetimes as they are. `1h`: the [model gateway](trust-boundary.md#the-gateway-edits-one-field) sets `ttl: "1h"` on every `cache_control` breakpoint of type `ephemeral` in the run's `/v1/messages` requests, so a session resumed within the hour reads its conversation from the cache instead of writing it again. Only write runs ask for it: the [preflight](tasks.md#preflight), approach readings and the second reader keep five minutes. A run on a [local model](configuration-models.md#factorylocal_models) has no prompt cache and is not changed. Any other value is an error when `tiller.yaml` is read.

The cost: a cache write is billed at 1.25× the input price with five minutes and at 2× with an hour; a cache read costs the same either way, 0.025× to 0.1× by model (0.05× on Sonnet 5.5 and Opus 5.5). An hour-long cache pays off only when the next request of the session, typically the run after a person's answer, comes after five minutes but within the hour: then a cheap read replaces a new write. Answers that come within five minutes would have hit the five-minute cache too, and answers after an hour hit neither, so for those every write costs 0.75× input more for nothing. The gateway counts the spend at these prices (`ephemeral_1h_input_tokens` of each answer), so a run's budget and cost include the difference.

The gateway reports the lifetime it applied when the run closes. A gateway older than this setting ignores it: the run then has the five-minute cache, and the factory logs `factory.followup.cache_ttl is 1h, but the model gateway does not know the setting`. On Kubernetes, update the gateway with the factory (see [Operations](operations.md#upgrades-and-the-database)).

> [!NOTE]
> **Recommended: `5m`.** Whether `1h` saves money depends on how soon answers come: the share of follow-up runs that start between five minutes and an hour after the run before, times the write-cost difference, against what the cheaper reads save. On our own factory, of 108 recorded follow-up runs 56% started within five minutes and 94% within the hour; an hour-long cache would have cost $24.72 more in writes and saved at most $31.43 in reads, a margin too thin to count on, and none where answers come within minutes. [`tiller task followups`](cli.md#follow-up-rounds) computes the same from your recorded runs, without running anything (see [Measure a follow-up setting](evals.md#measure-a-follow-up-setting)). Try `1h` when most of your answers come between five minutes and an hour.

## factory.projects

Repositories whose sandbox profile is kept in the factory's working directory (`datasets/<profile>/profile.yaml`) instead of in the repository. Most installations do not need this: `tiller repo add` onboards a repository without an entry here. An entry also sets the issue label and may carry preflight limits for that repository.

## factory.repos

Settings the factory's operator grants per repository, keyed by `owner/name`. They apply to a repository the factory knows: one onboarded with `tiller repo add` or listed under `factory.projects`. An entry for any other repository is not an error: its settings apply once the repository is onboarded or listed, so an entry can be written before `tiller repo add`. Until then `tiller repo list` and `tiller doctor` show it as a warning that names the repository, which also catches a typo in the name.

### base

The branch the repository's tasks start from and their pull requests target. Default: the repository's default branch. Set it when your team collects the factory's work on an integration branch, for example `next`, and a human merges that into the default branch after review.

```yaml
factory:
  repos:
    acme/shop:
      base: next
```

With `base` set, for that repository:

- **New tasks start from it**, created by hand and imported alike. `tiller task create --ref` still wins for where a task starts.
- **The draft pull request targets it.**
- **The sync, `tiller task update` and `/tiller update` compare with it and merge it**, not the default branch. See [When the base branch moves](pull-requests.md#when-the-base-branch-moves).
- **A pull request merged into it completes the task**, as a merge into the default branch does without `base`.

A task records the branch its pull request targets when the pull request is opened. Changing `base` later applies to new pull requests only: an open one keeps the branch it targets, and the factory keeps comparing it with that branch. A pull request opened before `base` was set keeps targeting the default branch.

A task that started from another branch is not opened against `base`. If it started from the default branch, its pull request targets the default branch. If it started from any other branch, its run does not start and no pull request opens; recreate it with `--ref <base>`. See [The draft pull request](pull-requests.md#the-draft-pull-request). `Closes #N` in a pull request into `base` does not close the issue; see the same section.

Onboarding and its baseline check (`tiller repo add`) stay at the default branch.

`base` is checked when `tiller.yaml` is read: a value that is not a valid branch name (`a..b`, `next/`, `-x`, `HEAD`, a space) is an error that names the repository. `tiller doctor` checks that the branch exists on GitHub and fails with `FAIL base <owner/name>` when it does not. Without the branch, a new task of the repository cannot be created.

### review

The [`factory.review`](configuration-review.md#factoryreview) settings for this one repository, key by key over `factory.review`. Every key of `factory.review` may be set here, the operator-only ones too. Default: none, so the repository has `factory.review` as it is. These are the operator's values: the repository's own `.factory/factory.yaml` may only narrow them (see [Who decides what](configuration-review.md#who-decides-what)). A key or value that `factory.review` would refuse is an error when `tiller.yaml` is read, and the error names the repository.

```yaml
factory:
  review: { enabled: true, fix: off }
  repos:
    acme/shop:
      review: { fix: auto, max_rounds: 3 }   # the review loop for this repository only
```

### queue

`overlap`: `hold` or `off`, and `overlap_stale_days`: a whole number of days, `0` = never, for this repository's tasks in place of [`factory.queue`](#factoryqueue). Default: the factory's setting, key by key.

```yaml
factory:
  queue: { overlap: hold, overlap_stale_days: 3 }
  repos:
    acme/shop:
      queue: { overlap: off }   # its tasks do not wait for each other
    acme/api:
      queue: { overlap_stale_days: 7 }   # reviews here take a week
```

A task waits only for work of its own repository, so the setting of the repository of the task that would wait decides.

### approach

`paths`: a list of path globs. Default: none. A task of this repository whose preflight estimate changes a file one of them matches waits for an approved approach before its first run, while [`factory.approach.enabled`](#factoryapproach) is on. So does any task of the repository without an estimate. Globs are repository-relative: `*` within one directory, `**` across directories, and a path without wildcards is that file or directory and everything below it.

```yaml
factory:
  approach: { enabled: true }
  repos:
    acme/shop:
      approach: { paths: [src/auth/**, db/migrations/, src/billing/invoice.ts] }
```

The list is checked when `tiller.yaml` is read: a glob with a `..` segment, a backslash, or `[ ]` or `{ }`, and an unknown key, are errors that name the repository. Only `tiller.yaml` sets it, not the repository's own `.factory/factory.yaml`.

> **Recommended:** the paths where a wrong approach is expensive to undo. With no paths, only tasks queued asking for an approach get one.
