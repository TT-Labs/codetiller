---
title: Configuration
description: The settings file of an installation, the environment variables the factory reads, and the agent configs tasks run with.
---

An installation is configured in three places:

- **`tiller.yaml`** in the working directory: how the factory behaves.
- **Environment variables**: secrets and where things run.
- **Agent configs** in `configs/`: which agent, model, skills and limits a task runs with.

What concerns one repository — its sandbox profile, its preflight limits, its skills — lives in that repository under `.factory/`. See [Add a repository](repositories.md).

A file in the working directory replaces the one of the same name that ships with the factory. This holds for `configs/<name>.yaml`, for the prompt templates under `prompts/` and for `skills/<name>/v<N>.md`. An installation without any of them runs on the shipped defaults, which are in the repository under `defaults/`; `tiller.example.yaml` there is a `tiller.yaml` to start from.

## tiller.yaml

Every key is optional. A complete example with the defaults:

```yaml
factory:
  # how many tasks run at once
  max_concurrent: 2

  # days without a use after which the dependency volume of a single change is removed
  run_volume_days: 7
  # GB a container may hold in the directories of the working dir it can write (its workspace)
  workspace_gb: 10

  # GB a container may hold in its own filesystem, outside its workspace (/tmp, its home)
  container_gb: 10

  # read-only assessment before a task's first run
  preflight: { enabled: true, max_files: 10, max_concepts: 3, tolerance: 0.2, accept_recommendations: false }

  # a person approves how a task will be done before its first run, for tasks that want it
  # (repos.<repo>.approach.paths, or asked for when queued). Default: off. Recommended: true.
  approach: { enabled: false }

  # task size and run limits per model, for the model a run actually runs on. Default: none.
  model_limits:
    claude-opus-5-5: { max_files: 20, max_concepts: 5, max_turns: 200, timeout_s: 3600, budget_usd: 10 }

  # factory skills every task gets, as name@N. Empty until one has passed the eval gate.
  skills: []

  # a map of the repository (packages, layers, tests, how to run one test file) in the context
  # file of every write run. An agent config's own `repo_map` wins.
  repo_map: false

  # second reader of every verified change. Off unless enabled here. deep: paths that get one
  # more, adversarial reading (none by default; usually set per repository).
  # deep_prove / prove: may a reader back a finding with a test it wrote (factory only).
  # prove_after_fix: a proven finding's test goes to the agent and runs again on its fix (factory only).
  # prove_every_head: every proven finding, sent or not, stays open until its test passes (factory only).
  # reopen_on_failed_rerun: a finding fixed in a round is open again when its proven test fails again (factory only).
  # deep_send: a person may send the deep reader's findings to the agent by hand.
  # classify: scenario (a finding with a failing case is a concern) or weight (as before).
  review: { enabled: false, fix: off, level: concerns, max_rounds: 2, counts: evidence, budget_usd: 3, round_cost_usd: 1, after_pr_budget_usd: 2, after_pr_unknown_cost_usd: 0, after_pr_cap_per_reading: false, skip_base_update_readings: false, round_reading: true, classify: scenario, deep: [], deep_max_diff_chars: 80000, deep_prove: true, prove: false, prove_timeout_s: 300, prove_after_fix: true, prove_every_head: true, reopen_on_failed_rerun: true, deep_send: true }

  # attempts one task may have side by side (`tiller task attempts`); 1 = off
  attempts: { max: 1 }

  # how branches, commits and pull requests are named
  git: { branch: "tiller/{id}-{slug}", commit: "{subject}", pr_title: "{title}", author: TLR }

  # the repository's CI on a task's pull request: ask | auto | off
  ci: { fix: ask, max_attempts: 2 }

  # a task whose files overlap with work in flight waits before its first run: hold | off;
  # a task in REVIEW, WAITING_FOR_HUMAN or PR_OPEN without activity for overlap_stale_days holds no one
  queue: { overlap: hold, overlap_stale_days: 3 }

  # how a follow-up run goes on: resume (the agent's session) | fresh (a new session);
  # how long the model API keeps a task run's prompt cache: 5m | 1h
  # Recommended: continue: fresh, cache_ttl: 5m.
  followup: { continue: resume, cache_ttl: 5m }

  # models a human may choose in the UI or with `tiller task model`, per harness
  models:
    claude-code: [claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5]

  # a local model server (OpenAI-compatible) and the models it runs. Default: off.
  # local_models:
  #   url: http://host.docker.internal:11434/v1
  #   models: [qwen3-coder:30b]

  # repositories whose sandbox profile lives in this working directory
  projects:
    - repo: acme/shop
      profile: shop          # datasets/shop/profile.yaml
      config: default     # configs/default.yaml
      label: tiller          # issues with this label are imported
      preflight: { max_files: 20 }

  # per repository: the branch its tasks start from and its pull requests target, and what
  # the factory may do on it of its own accord; the default branch and all off without an entry
  repos:
    acme/shop:
      base: next          # default: the repository's default branch
      security: { sources: [], queue: manual, merge: manual, merge_only: [] }
      queue: { overlap: hold, overlap_stale_days: 3 }   # default: factory.queue
      approach: { paths: [src/auth/**] }   # default: none; see factory.approach

# USD per 1M tokens, per model id
prices: {}

# sign-in to the dashboard through an authenticating proxy. Default: off, the token only.
# server:
#   auth:
#     proxy: { header: X-Forwarded-User, trusted: [127.0.0.1] }
#   # calls of an MCP client (another agent driving the factory). Default: off.
#   mcp: { enabled: false, tools: [read], write_calls_per_day: 50, create_task: issue }
```

A key that is no setting, at the top level or directly under `factory`, is an error that names it and, when one is close, the key it was probably meant to be: `tiller.yaml: unknown key factory.reviw (did you mean factory.review?)`. So is YAML that does not parse. Every command that reads the file stops there, `tiller ui`, `tiller daemon` and `tiller doctor` included, with exit code 1 and nothing started. Check a file you edited with `tiller doctor` before you restart the factory.

Top-level keys that start with `x-` are yours, for example to hold a value that YAML anchors point to. The file is read before the database is opened, so a refused file leaves the database as it was.

Four keys of the first example file are ignored too: `paths`, `env`, `concurrency` and `defaults`. Nothing ever read them, so the factory only warns, and you can remove them. For `concurrency`, set `factory.max_concurrent`.

### factory.max_concurrent

How many tasks the factory runs at once, a positive integer. Default `2`. Each run is a sandbox with its own agent session, so the right number depends on the host's CPUs and memory and on the model API's rate limits. A small host or a Claude subscription token may need `1`; a strong host can take more. Any other value is an error when `tiller.yaml` is read. `tiller doctor` shows the value in use.

### factory.run_volume_days

After how many days without a use the worker removes a dependency volume that holds the install of one tree (`tiller-rundeps-…`: one change, or one base commit where the install copies the sources), a number of at least `1`. Default `7`. See [Disk space](operations.md#disk) for what is removed and when. Any other value is an error when the worker starts.

### factory.workspace_gb

How much one container may hold on the working directory's disk, in GB: a positive number, default `10`. Any other value is an error when `tiller.yaml` is read.

It applies to every container the factory starts — an agent's, a dependency install's, a test run's — and counts the directories of the working directory that the container can write: the task's workspace, the agent's saved state, a test run's report directory, and on Kubernetes what the pod prints, which is written there too. While the container runs, the factory measures them every 30 seconds, by the space they take on disk, without following links. When they hold more than the limit, it stops the container. An agent's run then fails, and the task's timeline says `the run's container was stopped: its workspace holds more than 10 GB, the most it may (factory.workspace_gb in tiller.yaml).`; a test run or an install ends with that line in its output.

The limit is on what the directories hold, not on what a run adds. A repository whose checkout and build output are larger than the limit fails on every run, 30 seconds after the container starts; the message then ends with `It was so at the first check: when the checkout alone is that large, the limit is too low for this repository.` Raise the limit for such a repository. The files a stopped container wrote stay in the task's workspace until the workspace is removed.

Two more things stop a container the same way: more than 2,000,000 files and directories there (each takes an inode), and a path there that the factory is not allowed to read (mode `000`, say) at two checks in a row, the same path both times, because what it cannot read it cannot count. Nothing else about the walk stops a container: files that vanish while they are counted are skipped, and a walk that fails for a reason of the factory's own (out of file handles, an I/O error) gives no verdict.

The walk costs time on a large tree, about 20 ms for each thousand files on a local disk and more on a network filesystem. The factory waits at least ten times as long as a walk took before the next one, so a slow walk is measured less often than every 30 seconds, and a container can pass the limit by what it writes in between.

A path longer than the system accepts (over 4096 characters) cannot be read and is not counted; it stops nothing. A container can put data there that this limit does not see. The same goes for a file that was deleted and is still being written.

What it does not count: a container's own filesystem and `/tmp`, which [`factory.container_gb`](#factorycontainer_gb) bounds, and the dependency volumes and package caches. See [Disk](operations.md#disk).

### factory.container_gb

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

### factory.preflight

The limits of the [preflight](tasks.md#preflight). `tolerance` is the share of a limit an estimate may exceed and still pass: with `0.2`, a limit of 10 files tolerates 12. `accept_recommendations` (default `false`) answers the preflight's questions with their recommendations instead of stopping the task, when every question carries one. A task over the size limits stops anyway. See [Answering with the recommendations by setting](tasks.md#answering-with-the-recommendations-by-setting). A repository can override the limits in its own `.factory/factory.yaml`, which wins over everything here. A model's entry in [`factory.model_limits`](#factorymodel_limits) wins over the size limits here too.

> [!WARNING]
> `accept_recommendations` is set only in `tiller.yaml`: here, or in the `preflight:` of a repository's entry under [`factory.projects`](#factoryprojects). A repository's own `.factory/factory.yaml` cannot set it, because write access to a repository must not switch off a human gate. A repository file that sets it is an error naming the key and where it is set, and the task's preflight stops on it: `.factory/factory.yaml: preflight.accept_recommendations is a setting of the factory's tiller.yaml only (factory.preflight, or preflight: of the repository's entry in factory.projects); a repository cannot set it`.

### factory.approach

`enabled`: `true` or `false`. Default `false`. The master switch of the approach step: before the first write run of a task that wants one, a read-only agent writes the task's approach, and the task waits for a person to approve that text or replace it.

The approach has three parts: the rule the change applies, what it deliberately leaves out, and how it will be tested. The first run is told the approved text under its own heading, `## Approved approach`, and its run manifest (`manifest.json`) records it under `approach`: the SHA-256 of the text, who approved it, and whether the person replaced the agent's text.

With `enabled: true`, a task wants an approach when:

- it was queued asking for one, whatever its repository sets, or
- a file of its [preflight](tasks.md#preflight) estimate matches its repository's [`approach.paths`](#approach), or
- its repository lists `approach.paths` and the task has no estimate: the preflight is off, was skipped, or failed. What the task changes is not known, so it may change those paths.

A task that wants none runs as before: no approach run, no timeline entry.

The approach runs after the preflight has passed, the same way: read-only, with the preflight's fixed limits of 30 turns and 600 s, on the task's model, with the template `prompts/factory/approach.md`. Its run's manifest has the kind `approach`. While it runs the task shows `PREFLIGHT`; afterwards it is `WAITING_FOR_HUMAN`, and the timeline shows the approach and what to do next. Cancel, the model API's rate limit and the daily cost limit of [`security.max_cost_usd_per_day`](#security) act on it as on the preflight. Its cost counts toward the task's cost.

At that gate only a person moves the task on: `tiller task approach <id> --approve` takes the agent's text, `tiller task approach <id> --correct <file|->` replaces it with the text of a file, or of standard input for `-`. Either queues the task. A plain `tiller task enqueue`, with or without `--no-preflight`, is refused and names those two commands. If the agent's run failed, there is nothing to approve: enqueue again to have the approach written again, or write it yourself with `--correct`.

> [!WARNING]
> Approving or replacing an approach is a person's decision. It is not offered through [MCP](#servermcp), whatever `server.mcp.tools` allows.

> **Recommended: `true`.** It costs nothing for tasks that want no approach. List `approach.paths` for the parts of a repository where a wrong approach is expensive to undo (authentication, payments, schema and migrations, public APIs), so a person checks the rule before the agent writes the change rather than after.

### factory.model_limits

Limits per model, keyed by model id. How big a task one run can take depends on the model that runs it, and so does how many turns, how much time and how much money that run should get. An entry applies to whichever model a run actually runs on: the model chosen for the task (`tiller task model`, [attempts](tasks.md#attempts-try-a-task-more-than-once)), else the factory default of its harness, else the model of its agent config.

```yaml
factory:
  model_limits:
    claude-haiku-5-5:  { max_files: 5,  max_concepts: 2, max_turns: 60,  timeout_s: 900,  budget_usd: 2 }
    claude-sonnet-5-5: { max_files: 10, max_concepts: 3, max_turns: 150, timeout_s: 1800, budget_usd: 5 }
    claude-opus-5-5:   { max_files: 20, max_concepts: 5, max_turns: 200, timeout_s: 3600, budget_usd: 10 }
```

| Key | Kind | Meaning |
| --- | --- | --- |
| `max_files` | task size | Like `factory.preflight.max_files`, for tasks whose next run is on this model. |
| `max_concepts` | task size | Like `factory.preflight.max_concepts`. |
| `max_turns` | run limit | Replaces `limits.max_turns` of the [agent config](#agent-configs) for runs on this model. |
| `timeout_s` | run limit | Replaces `limits.timeout_s`. |
| `budget_usd` | run limit | Replaces `limits.budget_usd`. The model gateway enforces it. |

Every key is optional. A key an entry leaves out comes from the next level down, and a model without an entry keeps the behaviour without `model_limits`. An unknown key or a value that is not a positive number is an error when `tiller.yaml` is read. `enabled` and `tolerance` are not per model; they stay with `factory.preflight` and the levels above it.

**Task size**, the preflight limits. Each limit is looked up on its own, and the first level that sets it wins:

1. `preflight:` in the repository's `.factory/factory.yaml`, read from git at the task's base commit. An empty `preflight:` sets nothing, like an absent one (as an empty `review:` does).
2. `preflight:` of the repository's entry under [`factory.projects`](#factoryprojects).
3. `factory.model_limits.<model>`, for the model of the task's next run.
4. `factory.preflight`.
5. The built-in defaults: 10 files, 3 concepts, tolerance 0.2.

The preflight's report on the timeline says which model's limits applied, for example `14 files (limit 20) · … · limits of claude-opus-5-5 (factory.model_limits)`. Choose another model for a task before its first run and the preflight judges it against that model's limits. The assessment itself runs on that model too.

**Run limits**. Each limit is looked up on its own, and the first level that sets it wins:

1. `factory.model_limits.<model>`, for the model the run runs on.
2. `limits` of the task's agent config, after `extends`.

A read-only run (the preflight, the second reader, the deep reader) keeps its own fixed limits of 30 turns and 600 s, and takes only its budget from this order. A second reader with a `model` of its own ([`factory.review`](#factoryreview)) takes the budget from that model's entry, not from the task model's; the deep reader likewise from `deep_model`'s.

A run that stops at a limit names the setting it was read from: `factory.model_limits.claude-opus-5-5.max_turns` when the model's entry set it, `limits.max_turns` when the agent config did. The same goes for `timeout_s` and `budget_usd`.

The run limits are part of the config the run records, so they change the [config hash](#the-config-hash). `tiller task show` prints the limits of the preflight and of each run, with where each came from. The run's manifest has them under `agent.limits` and `agent.limits_from` (`model`, `config`, or `factory` for the fixed limits of a read-only run). Records and manifests written before `model_limits` existed have no sources and still read.

See [Recommended settings](#recommended-settings) for values to start from.

### factory.skills

Factory [skills](skills.md) every task receives, before the repository's own and the config's. Each entry is `<name>@<N>` for the file `skills/<name>/v<N>.md` in the working directory.

### factory.repo_map

`true` puts a short map of the repository into the context file (`CLAUDE.md`, `AGENTS.md`) of every write run, after the repository's own text and before the [skills](skills.md). Default: `false`. Recommended: `false` until a [paired comparison](evals.md#compare-two-benchmarks) on your own dataset shows the map pays (see below).

The map is made in plain code, without an agent, from the file list at the task's base commit (`git ls-tree`) and the repository's sandbox profile:

- the top-level directories and the docs an agent reads first (`README`, `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`);
- the packages (a directory with `package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml` and the like) and their layers (the directories under `src/`, `internal/` and similar). Directories starting with a dot, `node_modules`, `vendor` and build output are left out;
- where the tests live: their naming (`.test.ts`, `_test.go`, `test_*.py`, or the profile's `test_include`), whether they sit next to the code, the directories that hold most of them;
- the test command of the toolchain verification uses, the command for one test file, and `build`, `lint` and `checks` of the profile.

It has no file counts, so a file added to a directory that exists does not change it. A map is at most about 700 tokens; a large repository's layer lists are cut first.

Maps are kept per repository in `.cache/repo-maps/<owner>__<name>/<fingerprint>.md`, one file per layout. The fingerprint is a hash of what the map is made of. A run whose layout matches a stored map reads that file; a new package, a new layer directory, a changed test command or profile makes a new map. Deleting the directory is safe: maps are made again on the next run.

Only write runs get the map; the preflight and the readers do not. The manifest of a run with the map has its hash, layout fingerprint and size under `repo_map`, and `context_sha256` is the hash of the whole context file including it. Turned on here, the setting becomes part of the config the run records (`repo_map: true`), so its [config hash](#the-config-hash) differs from a run without the map.

The paired comparison is the shipped `repo-map` config against `default` ([shipped configs](#shipped-configs)). Benchmarks do not read `tiller.yaml`: they use the config's `repo_map`.

On a small repository the map shows nothing. On a benchmark of 12 tasks from [hono](https://github.com/honojs/hono), two repeats each, `repo-map` and `default` both passed 17 of 24, at the same cost, with 0.3 fewer turns a run (within rerun noise); `tiller compare` kept `default`. Those tasks take about five turns, so an agent barely explores; the map is meant for repositories where it spends many calls finding its way before the first edit. Measure it on such a repository of your own before turning it on.

### factory.review

Turns on the [second reader](verification.md#second-reader): after a change passes verification, a read-only agent reads it against the task and reports what tests cannot say. It costs one more agent call per verified change. With `round_reading` on (the default), a run that only answered findings sent to it (once the pull request is open, or in a round of the [review loop](verification.md#the-review-loop-before-the-pull-request) before it) is read as a [round reading](verification.md#reading-only-the-rounds-change), on that round's diff alone.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Run the second reader. |
| `model` | the task's model | The model the reader reads with, on that model's harness: OpenCode for a model of [`factory.local_models`](#factorylocal_models), else Claude Code (see [Second reader](verification.md#second-reader)). It must have a price, unless it is a local model. Its entry in [`factory.model_limits`](#factorymodel_limits) sets the reader's budget. |
| `fix` | `off` | `off`: advisory. `auto`: the [review loop](verification.md#the-review-loop-before-the-pull-request): before the pull request opens, the findings that count (`counts`, `level`) go back to the agent, round after round, until none is left or a limit below is reached. |
| `level` | `concerns` | With `fix: auto`, which findings go back. `concerns`: the concerns only, and only a reading with concerns starts a round. `notes`: the notes as well, and a reading with only notes starts a round too. |
| `max_rounds` | `2` | With `fix: auto`, how many review rounds may run before the pull request opens, at either level. Findings a person sends from the dashboard or with `tiller task review --send` are not counted and not capped (see [Send findings by hand](verification.md#send-findings-by-hand)). |
| `counts` | `evidence` | With `fix: auto`, which of the findings `level` sends start a round. `evidence`: a finding that names a failing case (an input and the wrong result, see `classify`), one a reader [proved with a test](verification.md#proving-a-finding-with-a-test) (a proven note too), a concern of the deep reader (proven or not: naming the input that gets past a guard is its brief), any concern under `classify: weight` (by the reader's weight, as before: those prompts ask for no failing case), and one that counted before and is still open. The second reader's concern by weight alone under `classify: scenario`, style, naming and ideas start no round: they go to the pull request's section as notes. So at `level: notes` with `evidence`, a note goes back only when proven (under `scenario` a note with a failing case is a concern already). `all`: every finding `level` sends, as before. See [The review loop](verification.md#the-review-loop-before-the-pull-request). |
| `budget_usd` | `3` | With `fix: auto`, a cap in USD on what the task's readings (the deep reader's too) and the write runs of its rounds (every run from a round's sending to the run that answered it: failed, cut off and asking runs too) cost before the pull request opens. A round starts only when what was spent plus the round's expected cost (`round_cost_usd`) stays within it. Within a round, once it is spent, no deep reading is made and a reader's report that does not parse is not read once more: the loop stops at `budget`, nothing is sent, and the reading counts as failed (a missing deep reading holds the merge). The budget is checked before a round starts, before the deep reading and before each second try of a reading, never during a run or a reading. So a round can end above the cap by at most its run (beyond its expected cost), the second reader's first try on the answer, and one more reading try that started while the budget was not yet spent (the deep reading's first try, or a second try of a reading); a proving deep reading counts with its proof runs. Where no round can start, there is no round to cap and the first readings are made as without the loop: at `0`, and on a task that has had no round while `budget_usd` is below `round_cost_usd`. Recommended: `3`, or about three times your cost per round (`tiller analyze`). Factory only. |
| `round_cost_usd` | `1` | With `fix: auto`, what a round is expected to cost, in USD (its run and the readings of the head it delivers), while the task has had no round yet. After that, a round is expected to cost the mean of the task's earlier rounds. Recommended: your mean cost per round from `tiller analyze` (Review loop); too high and the first round never starts under a low `budget_usd` (and then nothing within it is capped either), too low and it starts where it cannot finish. Factory only. |
| `after_pr_budget_usd` | `2` | A cap in USD on what the task's readings cost once its pull request is open: second and deep readings, full and round readings, of every head the factory delivers then (an agent run after a `/tiller` comment or a CI failure, an [update from the base branch](pull-requests.md#when-the-base-branch-moves), a verification again). Only the recorded readings count (`cost_usd` of the readings recorded after the pull request opened; a reading that ran without one counts `after_pr_unknown_cost_usd`), not the runs. The sum counts from when the pull request was first recorded for the task, also when that record is written again. On a factory upgraded from a release without this cap, the cap counts from the upgrade on: readings recorded before it (schema version 17) were made without the cap and do not count, so a pull request that had already spent more is not left unread at once. A new installation counts every reading since the pull request opened. Before each head is read, the factory adds them up; once they reach the cap, the head is not read and its findings are not proven. The tests of findings proven before still run again on it ([`prove_after_fix`](verification.md#a-proven-finding-in-the-round)). The timeline and the pull request's comment say `second reader skipped: review.after_pr_budget_usd ($2.00) is spent for this task ($2.04 of readings since the pull request opened)`. An unread head holds the [merge decision](#merge-decision), which names the setting. A head already read is not read again and costs nothing, so it is never skipped. The reading that crosses the cap is made: the cap can be passed by one head's readings (by one reading with `after_pr_cap_per_reading`). `0`: nothing is read after the pull request opens. A repository may lower it. See [Readings after the pull request opens](verification.md#readings-after-the-pull-request-opens). |
| `after_pr_unknown_cost_usd` | `0` | What a reading after the pull request opened counts toward `after_pr_budget_usd`, in USD, when it ran but recorded no cost (`cost_usd` empty: a harness or model that reports none). A reading recorded as failed before it ran (no turns, no time) counts nothing whatever this says. `0` (the default, as before the setting): such readings are free to the cap, so a task whose reader reports no cost is never capped. Recommended: `1`, about one full reading of a mid-sized change. A repository may raise it. |
| `after_pr_cap_per_reading` | `false` | `true`: once the pull request is open, `after_pr_budget_usd` is checked before each reading, not only before each head. Once the second reading of a head reached the cap, the deep reading of that head is skipped (`deep reader skipped: review.after_pr_budget_usd …`, which holds the [merge decision](#merge-decision) as any skip does), and a report that did not parse is not read once more (`second reader failed: …; not read once more: review.after_pr_budget_usd …`). A reading of the head made before is reused and never skipped. `false` (the default, as before the setting): a head below the cap gets all its readings, so the cap can be passed by one head's readings. Recommended: `true`. A repository may switch it on. |
| `skip_base_update_readings` | `false` | `true`: once the pull request is open, a clean [update from the base branch](pull-requests.md#when-the-base-branch-moves) (merged without conflicts, verified, no agent run) is not read, whatever is left of `after_pr_budget_usd`. The timeline and the pull request's comment say `second reader skipped: review.skip_base_update_readings is on, and this head is a clean update from the base branch`. The head holds the merge decision as any unread head does. An update with conflicts, or one whose tests failed, goes to the agent and its run is read as usual. A repository may switch it on. |
| `round_reading` | `true` | Once the pull request is open, and for the answer to a round of the review loop before it, read a run that only answered findings sent to it as a round: that run's diff and the findings sent, each said resolved or not. `false`: every reading of the second reader reads the whole change. The deep reader always reads the whole change. See [Reading only the round's change](verification.md#reading-only-the-rounds-change). |
| `classify` | `scenario` | How the second reader tells a concern from a note. `scenario`: each finding names its failing case (an input and the wrong result the change gives for it) or says it has none, and a finding with a failing case is a concern, whatever weight the reader gave it. A note is then style, naming, docs, a follow-up. `weight`: the reader's own weight decides, with the prompts of before (`review-weight.md`, `review-round-weight.md`). For which prompt file to override in each mode, see [Concern or note](verification.md#concern-or-note). |
| `deep` | none: no deep reading | Globs of paths that guard something. A change that touches one gets one more reading with an adversarial brief, by the deep reader. An entry without `*` or `?` also covers everything below it, and an entry that cannot name a path (empty, `..`, `//`, a backslash, `[ ]`, `{ }`) is an error. With `enabled: false` the deep reader does not read either, but `deep` still counts: a change that touches a listed path [needs a human to merge](#merge-decision). The operator's list is a floor: a repository's `.factory/factory.yaml` adds paths to it and cannot drop any ([Who decides what](#who-decides-what)). See [A deeper reading of guarded paths](verification.md#a-deeper-reading-of-guarded-paths). |
| `deep_model` | `model`, else the task's model | The model the deep reader reads with, on that model's harness, like `model`. Its entry in [`factory.model_limits`](#factorymodel_limits) sets the deep reader's budget. |
| `deep_max_diff_chars` | `80000` | How many characters of diff the deep reader's prompt takes, from 1,000 to 1,000,000. The diff of the guarded paths must fit whole: when it is longer, the deep reading is an error and a human reads the change. The rest of the change fills what is left and is cut there. Raise it only for a model whose context holds it. |
| `deep_prove` | `true` | The deep reader may back a finding with a test it wrote: the test must fail on the branch, with the failure the finding names, for the finding to count as proven. Only where the deep reader reads, that is where `deep` matches. Factory only (see below). |
| `prove` | `false` | The same for the second reader. Factory only. |
| `prove_timeout_s` | `300` | The most seconds one proof run may take, from 30 to 3,600: a reading's tests, per suite, in a fresh container. A run that takes longer proves nothing. Factory only. |
| `prove_after_fix` | `true` | A proven finding sent to the agent (by a review round or by hand) goes with its test. The test runs again, unchanged, on every new head the factory delivers after that, in the same conditions as above. A pass counts only when the runner exits 0. A test that passes closes the finding on that head only. A test that does not pass keeps the finding open, whatever the agent's summary says, and holds back the [merge decision](#merge-decision). `false`: the message goes without the test and nothing runs again, so no proven finding is carried past the reading that proved it; the merge decision still counts a finding that a reading of the pull request's head itself proved. See [A proven finding in the round](verification.md#a-proven-finding-in-the-round). Factory only. |
| `prove_every_head` | `true` | With `prove_after_fix` on: every proven finding stays open at each later head until its test passes on that head, whether or not it was sent to the agent. Its test runs again on every new head the factory delivers, in the same conditions as `prove_after_fix`. `false`: only a proven finding sent to the agent does; one that was not sent belongs to the reading it is of, and a later reading of another head replaces it. See [A proven finding that was not sent](verification.md#a-proven-finding-that-was-not-sent). Factory only. |
| `reopen_on_failed_rerun` | `true` | With `prove_after_fix` on: a finding the [review loop](verification.md#the-review-loop-before-the-pull-request) recorded as fixed (or fixed without a test) whose proven test fails when it runs again on a later head is set back to `open`, with the reason `its proven test fails again at <head>`. Only a failing result of the test reopens: a re-run that could not be made (no report, not run, an error outside the test's call) reopens nothing and posts no comment; it still holds the merge, and the timeline says once for that head that the proofs could not be re-run. The pull request's section on the review rounds, the task page and `tiller analyze` then say what the merge decision counts. On an open pull request, whose description is not rewritten, the factory posts a comment, *Finding reopened*, once per finding and head. `false`: the record keeps saying fixed while the merge decision holds the merge for that finding. Recommended: `true`. See [A fixed finding whose test fails again](verification.md#a-fixed-finding-whose-test-fails-again). Factory only. |
| `deep_send` | `true` | A person may [send the deep reader's findings by hand](verification.md#send-findings-by-hand) (dashboard, API, `tiller task review --deep --send`), with the same checks as the second reader's. `false`: the deep reader's findings are shown, not sent. |

#### Who decides what

The readings and the rounds are paid with the operator's model key, so the spend is the operator's decision. A repository may narrow it, never widen it. The repository's file is also written by the same kind of change the readers read.

- **The operator** decides, in `tiller.yaml`: `factory.review` for every repository, and [`factory.repos.<owner/name>.review`](#review) for one repository. The operator turns the readers on (`enabled`), turns the review loop on (`fix: auto`), and picks the models (`model`, `deep_model`). The operator's `max_rounds` is the most rounds a repository may have, and `deep_max_diff_chars` the largest deep prompt.
- **The repository** may set these in `review:` of its own `.factory/factory.yaml`, read at the task's base commit:
  - `deep`, the paths that guard something, which the repository knows best. Its list adds to the operator's (`factory.review.deep`, or the repository's entry in `tiller.yaml`): the paths that apply are both lists together, the operator's first, each path once. A repository can add a guarded path, but never drop one the operator listed, also not with an empty list. Note that it adds spend: every change that touches a listed path gets one more reading, by the deep reader, and while `deep_prove` is on (the default) that reading may also start proof runs. The operator caps this: `enabled: false` (for the factory or in the repository's entry) stops every reading, `deep_prove: false` stops the proof runs, and `budget_usd` caps what a task's readings and rounds may cost before the pull request opens.
  - Any key below, but only to the operator's value or toward less spend.

| Key | A repository may set | It may not set |
| --- | --- | --- |
| `enabled` | `false` | `true`, unless the operator's is `true` |
| `fix` | `off` | `auto`, unless the operator's is `auto` |
| `model`, `deep_model` | the operator's model, which changes nothing | any other model. An unset `deep_model` is `model`, else the task's model, so a repository cannot name one |
| `max_rounds` | the operator's value or lower | more than the operator's |
| `level` | `concerns` | `notes`, unless the operator's is `notes` |
| `counts` | `evidence` | `all`, unless the operator's is `all` |
| `round_reading` | `true` | `false`, unless the operator's is `false` |
| `after_pr_budget_usd` | the operator's value or lower | more than the operator's |
| `after_pr_unknown_cost_usd` | the operator's value or higher | less than the operator's |
| `after_pr_cap_per_reading` | `true` | `false`, unless the operator's is `false` (the default) |
| `skip_base_update_readings` | `true` | `false`, unless the operator's is `false` (the default) |
| `classify` | `scenario` | `weight`, unless the operator's is `weight`: under `weight` every concern the reader weighs as blocking starts a round, under `scenario` only one with a failing case or a proof |
| `deep_max_diff_chars` | the operator's value or lower | more than the operator's |
| `deep_send` | `false` | `true`, unless the operator's is `true` (the default): a deep finding sent by hand starts an agent run |

`budget_usd`, `round_cost_usd`, `deep_prove`, `prove`, `prove_timeout_s`, `prove_after_fix`, `prove_every_head` and `reopen_on_failed_rerun` are the operator's alone: a repository's file cannot set them at all. A repository's file that sets one is an error that names each key and where the operator sets it: `.factory/factory.yaml: review.prove, review.budget_usd are settings of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set them`. `accept_recommendations` under `preflight:` is refused [in the same words](#factorypreflight).

A repository's file that breaks one of these rules is an error that names each key, its value and the operator's value. For example: `.factory/factory.yaml review: fix: auto would raise what the factory's tiller.yaml sets for this repository (fix: off); …`. It stops the second reader for the task like any other invalid `review` setting. The pull request opens with `second reader failed: …`, and no round runs. The operator's value is `factory.review` with the repository's entry in `factory.repos` over it. A repository file that only narrows works as before.

> [!NOTE]
> **Recommended: decide spend in `tiller.yaml`, and leave `deep` to the repositories.** Set `factory.review` for the factory as a whole, with `enabled`, `fix`, `max_rounds`, `budget_usd` and, where you have a second model, `model` or `deep_model`. Use [`factory.repos.<owner/name>.review`](#review) for a repository that should read more or less than the rest. Let each repository list its guarded paths in `deep` of its own `.factory/factory.yaml`, where the people who own the code keep the list in review. A repository can switch the readers or the loop off there, or lower `max_rounds`, without asking the operator. A repository that used to turn the reader or `fix: auto` on in its own file needs an entry in `factory.repos` now. Its file then fails until the entry is there:
>
> ```yaml
> # tiller.yaml: the operator
> factory:
>   review: { enabled: true, fix: auto, max_rounds: 2, budget_usd: 3 }
>   repos:
>     acme/docs:
>       review: { enabled: false }               # no readings for this repository
>     acme/payments:
>       review: { deep_model: claude-opus-5-5, max_rounds: 3 }
> ```
>
> ```yaml
> # .factory/factory.yaml in acme/payments: the repository
> review:
>   deep: [src/auth, src/ledger/settle.ts]
> ```

A reader's test runs where the repository's own tests run in verification: on a fresh export of the head it read, in a fresh container with no network and no credentials. The dependencies are installed (or found) on that export before the reader's files are added, so nothing the reader writes decides what is installed, and the test run mounts them read-only. Only new test files are added, and only those files run. The factory refuses a path that is:

- a file of the head, or anything already at that path;
- not a test file by its name;
- a runner's configuration (`vitest.config.ts`, `conftest.py`, the built-in list and [`sensitive_paths`](repositories.md#the-profile));
- a manifest or lockfile (`package.json`, `go.mod`, `requirements.txt`, the profile's lockfiles);
- a path through a directory that is a symbolic link or submodule at the head, checked again component by component in the export;
- a path that resolves to anything other than what it says.

A suite whose command changes directory gets the files relative to that directory. Where the factory cannot tell the directory, the suite is not run for a proof, never as a whole. Nothing the reader writes reaches the task's workspace or branch.

A finding is **proven** only when all of these hold:

- its named test ran in the file it names (for Go, in that file's package; for pytest, in that file's module);
- it failed in the test itself, and the runner's exit code agrees;
- the failure message, without the stack, the traceback, locations and the test file's own path, contains the named assertion (or matches it, written as `/regex/`).

The assertion must have at least 8 and at most 1000 characters, and must not match about any failure (`/.*/`, `/(?:)/`, a blank, `expected`). It is matched against the first 64 KiB of the failure message, and a regular expression that takes longer than 250 ms to match does not prove (`bad_assertion`). A failure proves nothing, whatever it says, when it happened at compile or collection, in a hook (`beforeEach`, `afterAll`), by a timeout, or by a name, type or import error of the test's own code (`TypeError`, `ReferenceError`, `ImportError`, `Cannot find module`). A proving test asserts on the behaviour, for example with `expect(() => f()).toThrow(...)` or `pytest.raises`. Otherwise the finding stays **claimed**, with the reason: `passed`, `did_not_compile`, `no_report`, `other_failure`, `bad_assertion` (none, too short, too long, too slow, or matches anything) or `not_run`.

A reader that proves reads on a writable throwaway export of the head instead of a read-only one, with a shell and the dependencies mounted read-only; see [Proving a finding with a test](verification.md#proving-a-finding-with-a-test). A [round reading](verification.md#reading-only-the-rounds-change) never proves.

> [!NOTE]
> **Recommended: keep the defaults.** `deep_prove: true`, because the deep reader reads only the few changes that touch guarded paths, and there a finding that is proven or not is worth one more test run. `prove: false`, because the second reader reads every verified change: proving there adds a container run, the dependency mount and up to `prove_timeout_s` to each one, and makes the reader spend turns and budget writing tests. Turn it on only when the second reader's findings are often disputed. `prove_timeout_s: 300`: a reader's tests are a file or two, so a run that takes longer is usually stuck; raise it for a repository whose single test files take longer to start (a slow compile, a database fixture). `prove_after_fix: true`, because a proven finding is the one claim a test can settle after the fix. Running the reader's test again costs one container run, and only where a reader proved something and the finding went back to the agent. Without the rerun, the agent's summary alone would say a proven finding is fixed. `prove_every_head: true`, because a proof is a failing test, not an opinion of one reading: a later reading that misses the bug does not make the test pass. With `false`, a proof that was not sent (for example a deep reader's proof after the pull request opened) stops counting at the next commit, and a merge decision can pass with a test that failed and never ran on the head. It costs one container run per proven test on each delivered head, until the task ends (a test that passed runs again on later heads too). `reopen_on_failed_rerun: true`, because a finding the loop called fixed and the merge decision counts as open is two answers to one question: the record follows the test, as the merge decision does. It costs no run (it uses the result of the rerun, and only a failing one: a sandbox or dependency problem never reopens a finding) and at most one pull request comment per finding and head; turn it off only to keep the loop's record as the rounds left it. `deep_send: true`, because after the pull request opens, sending by hand is the only way a deep reader's finding reaches the agent; turn it off only where a person must forward such findings in their own words.

> [!NOTE]
> **Recommended for `review.round_reading`: `true`, the default.** It saves the cost of reading the whole change again after a fix round on an open pull request. After a small round, a full reading mostly confirms what it read before, and pays for the whole change each time. A round reading pays for the round's diff and the findings sent. What it may miss: an interaction between the round's change and code the round did not touch, which only a reading of the whole change sees. Findings of the earlier reading that were not sent stay open as they were and are not read again. Set `false` for a repository where every reading must see the whole change. Compare the cost of both with [`tiller analyze`](cli.md#analyze-the-factory). Either way, a run that also carried a message, a `/tiller` comment, a CI failure or an update is read in full, and so is every reading before the pull request opens except the answer to a round of the [review loop](verification.md#the-review-loop-before-the-pull-request).

> [!NOTE]
> **Recommended for `review.classify`: `scenario`, the default.** A note that names a wrong result for a concrete input, such as conflict markers committed or a lockfile rule that matches every manifest, is a defect, not a remark: of the `notes` readings that led to this setting, more than half were followed by a fix round a human had to ask for. With `scenario` such a finding is a concern: with `fix: auto` it goes back to the agent before the pull request opens, and it holds back the [merge decision](#merge-decision). Set `weight` in `tiller.yaml` to fall back to the classification of before (a repository cannot: under `weight` more findings start a round), for example while you compare both on your own recorded readings with [`tiller task review --reread`](cli.md#pull-requests-verification-ci) before you switch.

> [!NOTE]
> **Recommended for the review loop: `fix: auto`, `max_rounds: 2`, `counts: evidence`, `budget_usd: 3`, `round_cost_usd: 1`, and `round_reading: true`. After the pull request opens: `after_pr_budget_usd: 2`, `after_pr_unknown_cost_usd: 1`, `after_pr_cap_per_reading: true` and `skip_base_update_readings: false`.** The figure to judge it by is the findings a person still adds at the final review, per task: `tiller analyze` counts them as the human messages after the loop stopped ([Review loop](cli.md#analyze-the-factory)). In the week this was measured on, about half of the human messages were review work: second-reader findings passed on by hand, and findings of a separate review, often over several rounds. Two rounds are a fix and a fix of what the fix left. A reader always finds something, so `max_rounds` is what keeps the loop from running on; raise it only when `tiller analyze` shows tasks stopping at `max_rounds` with findings a person then sends anyway. `counts: evidence` keeps it on what can be checked: a finding with a failing case, or a proven one, is one the agent can fix with a test and the next reading can confirm. A finding without a case goes to the person, where a wrong one does no harm. Readings were 18 % of that week's spend, so `budget_usd: 3` caps what one task's readings and round runs may cost before the pull request opens, whatever the rounds left. It is a cap, not only a gate at the start of a round: a round that would cross it does not start (judged by the mean cost of the task's earlier rounds, or `round_cost_usd` before the first), and once it is spent within a round, the answer gets no deep reading and no second try of a report that did not parse. Set it from your own cost per round (`tiller analyze`, Review loop): too low and the loop stops at `budget` before its second round, and a guarded path's answer goes to the person without a deep reading. Set `round_cost_usd` to that cost per round as well. Round readings read only the round's change, which keeps a round's reading cheap. Two readers on the same model with the same brief agree for the same reasons: set `model` or `deep_model` to a different model where you have one. After the pull request opens, every head the factory delivers is read again (a base update, a CI fix, a `/tiller` run), with no round limit to stop it: `after_pr_budget_usd: 2` is about two full readings of a mid-sized change, enough for a CI fix and an update to be read, and it stops a task whose base branch moves every day from paying for a reading of each update. Raise it where pull requests stay open long and change much, from the readings after the pull request in `tiller analyze`; an unread head waits for a person, so a cap that is too low moves work to people. `after_pr_cap_per_reading: true` makes the cap a cap per reading: without it, a task at $1.99 still gets the second reading, the deep reading and a second try of the head. `after_pr_unknown_cost_usd: 1` keeps a reader that reports no cost (a local model, say) from reading without limit; set it to what such a reading costs you. Both default to the behaviour before they existed, so an upgrade changes nothing until you set them. Keep `skip_base_update_readings: false`: a clean merge can still change what the change does (code it calls changed under it), and the merge decision needs a reading of the head it merges. Switch it on where updates are frequent and a person merges anyway. Before you switch `fix: auto` on, compare on your own recorded tasks: [`tiller task review --reread`](cli.md#pull-requests-verification-ci) shows which findings the readers raise by themselves and what they cost, against what a person sent after them. Afterwards, watch `tiller analyze`: fewer human messages after the loop, at a cost per task you accept.

> [!NOTE]
> **Finding identity has no setting.** Each finding of a recorded reading has an id on its task, and proofs, the findings sent and the review loop follow a finding by it, never by its place in a report; see [How a finding is followed across readings](verification.md#how-a-finding-is-followed-across-readings). This is how findings are kept, not a behaviour to choose, so nothing here is configurable and there is no value to recommend. The rule that tells the same finding in a later reading (same reader, file and title, the nearest line within 10 lines) is fixed as well.

> [!NOTE]
> **Recommended for `review.deep`.** List the code that guards something, where a mistake lets something through rather than breaking a feature: authentication and authorization, the sandbox and what may run in it, a gateway or proxy that decides what leaves or enters, a merge or release decision, and the verification of a change. Keep the list short. Each change that touches it costs one more reading, so a list that covers half the repository reads most changes twice. Set it in the repository's own `.factory/factory.yaml`, where the people who own the code keep it in review. `deep_model` may differ from the second reader's `model`: a stronger model for the adversarial reading of a few guarded paths, while the second reader reads every change on a cheaper one.

### factory.attempts

`max`: how many attempts one task may have side by side, itself included, from 1 (default, off) to 10. See [Attempts](tasks.md#attempts-try-a-task-more-than-once).

### factory.git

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

### factory.ci

What happens when the repository's CI fails on a task's pull request. `ask`: a human sends the failure to the agent. `auto`: the factory does, at most `max_attempts` times per task. `off`: CI is not read, except on the pull requests of a repository with [`security.merge: auto`](#auto-merge), where it decides the merge; no failure goes to the agent. See [Pull requests](pull-requests.md#the-repositorys-ci). `max_attempts` is a whole number, at least 1 (default 2). Any other value of `fix`, or another key under `ci`, is an error when `tiller.yaml` is read.

### factory.queue

`overlap`: whether a task whose files overlap with work in flight on the same repository waits before its first run. `hold` (default): it waits until that work is done, then starts from the base that already has it. `off`: it starts as soon as the queue reaches it, and the task page names no overlap. Work in flight is a running task, a task with an open pull request, and a task that has run and is not `COMPLETED`, `CANCELLED` or `FAILED` (between rounds of the review loop, waiting for a person). A task a person [parked](tasks.md#park-a-task) is not among them, whatever its state. See [Tasks that touch the same files](tasks.md#tasks-that-touch-the-same-files). A repository overrides it in [`factory.repos.<owner/name>.queue`](#queue). Any other value is an error when `tiller.yaml` is read.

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

### factory.followup

`continue`: how a [follow-up run](tasks.md#how-a-follow-up-round-continues) of a task goes on, the run after an answer, a message, findings, a CI failure, the conflicts of an update or a rate-limit cut-off. `resume` (default): it continues the agent's session of the run before and is told only what was said since, as it always was. `fresh`: it starts a new session whose prompt (`prompts/factory/continue-fresh.md`) carries the task, the branch's diff against its base (cut at 60,000 characters, with a note naming every file it changes), any work the workspace holds that no commit has yet (cut at 20,000 characters, new files by name) and what was said since, with the same notes from the factory. A task without a session to resume starts a fresh one under either value. The new session's id is recorded as usual, and the run's manifest names the template (`continue.md` or `continue-fresh.md`). Any other value, or another key under `followup` than `continue` and `cache_ttl`, is an error when `tiller.yaml` is read.

Before every follow-up run, in either mode, the factory copies the task's agent state next to it, to `.cache/work/task-<id>.state.before-<run id>` (see [Disk](operations.md#disk)).

> [!NOTE]
> **Recommended: `fresh`.** `resume` remembers why the earlier runs did what they did, but each follow-up re-reads the whole earlier conversation, which costs more with every round and whose cache has usually expired by the time a person answers. `fresh` pays for reading the task and the diff again instead, and knows only what the diff and the messages tell it. On our own factory, nine recorded rounds replayed both ways with [`tiller task followups --replay`](cli.md#follow-up-rounds) cost $0.78 a round with `fresh` against $1.11 with `resume` (−$0.34, 95% interval −$0.53 to −$0.14), took 7 more turns, and delivered the same: 3 of 9 each. Nine rounds cannot show a small difference in what is delivered, so replay your own rounds (see [Measure a follow-up setting](evals.md#measure-a-follow-up-setting)) before you switch. The default stays `resume`, so an upgrade changes nothing.

`cache_ttl`: how long the model API keeps the prompt cache of a task's write runs, its first run and every follow-up. `5m` (default): the model API's own lifetime, five minutes; the gateway leaves the agent's cache lifetimes as they are. `1h`: the [model gateway](trust-boundary.md#the-gateway-edits-one-field) sets `ttl: "1h"` on every `cache_control` breakpoint of type `ephemeral` in the run's `/v1/messages` requests, so a session resumed within the hour reads its conversation from the cache instead of writing it again. Only write runs ask for it: the [preflight](tasks.md#preflight), approach readings and the second reader keep five minutes. A run on a [local model](#factorylocal_models) has no prompt cache and is not changed. Any other value is an error when `tiller.yaml` is read.

The cost: a cache write is billed at 1.25× the input price with five minutes and at 2× with an hour; a cache read is 0.1× either way. An hour-long cache pays off only when the next request of the session, typically the run after a person's answer, comes after five minutes but within the hour: then a read at 0.1× replaces a new write. Answers that come within five minutes would have hit the five-minute cache too, and answers after an hour hit neither, so for those every write costs 0.75× input more for nothing. The gateway counts the spend at these prices (`ephemeral_1h_input_tokens` of each answer), so a run's budget and cost include the difference.

The gateway reports the lifetime it applied when the run closes. A gateway older than this setting ignores it: the run then has the five-minute cache, and the factory logs `factory.followup.cache_ttl is 1h, but the model gateway does not know the setting`. On Kubernetes, update the gateway with the factory (see [Operations](operations.md#upgrades-and-the-database)).

> [!NOTE]
> **Recommended: `5m`.** Whether `1h` saves money depends on how soon answers come: the share of follow-up runs that start between five minutes and an hour after the run before, times the write-cost difference, against what the cheaper reads save. On our own factory, of 108 recorded follow-up runs 56% started within five minutes and 94% within the hour; an hour-long cache would have cost $24.72 more in writes and saved at most $31.43 in reads, a margin too thin to count on, and none where answers come within minutes. [`tiller task followups`](cli.md#follow-up-rounds) computes the same from your recorded runs, without running anything (see [Measure a follow-up setting](evals.md#measure-a-follow-up-setting)). Try `1h` when most of your answers come between five minutes and an hour.

### factory.models

The models a human may choose as the default or for one task, listed per harness. A task offers only the models of the harness its [agent config](#agent-configs) runs: Claude Code runs Anthropic models, Codex runs OpenAI models, OpenCode runs local models. Choosing a model of another harness for a task, in the UI or with `tiller task model`, is refused with a message that names the harness the model belongs to. Without a list for a harness no model is on offer for it and its tasks run on the model of their agent config. A model must have a price, built in or under `prices`, to run, unless it is a [local model](#factorylocal_models).

```yaml
factory:
  models:
    claude-code: [claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5]
    codex: [gpt-5-codex]
    opencode: [qwen3-coder:30b]
```

Each harness has a default model of its own, set on the settings page or with `tiller task model`. See [Choose the model](tasks.md#choose-the-model).

The older form, one flat list, still works and is read as the list of `claude-code`. A default model set before the lists were per harness stays the default of `claude-code`:

```yaml
factory:
  models: [claude-sonnet-5-5, claude-opus-5-5]   # = models: { claude-code: [...] }
```

> [!NOTE]
> The `codex` harness is not runnable yet: there is no Codex adapter, the factory does not open runs on the model gateway's [OpenAI route](trust-boundary.md#the-openai-responses-api), and there are no built-in Codex prices. Its models can be listed, but a Codex model without a price is refused, and a run on a `codex` config stops before the agent starts.

### factory.local_models

A model server on your own hardware with an OpenAI-compatible chat API, such as Ollama or llama.cpp. The [model gateway](trust-boundary.md#a-local-model-server) forwards an agent's calls to it, so an agent can run on a local model with no key and without the internet. Off without the section; nothing changes for an installation without it.

```yaml
factory:
  local_models:
    url: http://host.docker.internal:11434/v1   # the OpenAI-compatible base URL
    models: [qwen3-coder:30b]                    # model ids as the server names them
```

| Key | Meaning |
| --- | --- |
| `url` | The base URL of the server's OpenAI-compatible API: Ollama's is `http://<host>:11434/v1`. `http` or `https`, with no user name or password and no query in it. The gateway reaches it from Docker's default bridge network, where `host.docker.internal` is the Docker host, also on Linux. |
| `models` | The model ids that run on that server. A model in this list is **local**. |

A local model:

- needs no price. Its runs cost 0: they are recorded with their tokens, a cost of 0 and `cost_source: gateway` (`budget` when [the gateway's count was lost](trust-boundary.md#model-and-budget)). Its run limits still apply, and `timeout_s` matters most.
- may be named as an agent config's `model`, listed in [`factory.models`](#factorymodels) and chosen for a task like any other. Model ids stay as the server names them, without a prefix.
- runs on the `opencode` harness (the shipped `opencode-local` config), which speaks the OpenAI-compatible API. Claude Code speaks the Anthropic API only: choosing a local model for a `claude-code` task is refused, and a run of a `claude-code` config on a local model stops before its agent starts.
- is served by the gateway on its local route only. A run on it cannot call the Anthropic API, and a run on any other model cannot call the local server.

A model that is not in `models` keeps the rule of [`prices`](#prices): without a price it does not run.

A broken `url` or `models` is an error when `tiller.yaml` is read. `tiller doctor` asks the server for its models from the network the gateway uses and says how many it serves, and warns about a model in `models` that it does not serve. See [Doctor](operations.md#doctor).

#### Keep the server out of the agents' reach

The gateway must be the only way to the server. The server's own API takes no key: Ollama's `/api/pull` downloads from any registry, and `/api/create` with `/api/push` uploads data. An agent that reaches the server directly, without the gateway, has a way to the internet. Do not let the server listen on every address (`OLLAMA_HOST=0.0.0.0`).

1. **Bind the server to an address only the gateway reaches.** The gateway reaches the Docker host as `host.docker.internal`. That is the address of Docker's default bridge, usually `172.17.0.1`. For Ollama: `OLLAMA_HOST=172.17.0.1:11434`.
2. **On Linux, make sure the agents' bridges cannot reach it.** The Docker host has an address on each bridge network, usually its `.1`, unless the network is isolated. A server bound to `0.0.0.0`, or to any address on an agent's bridge, is exposed to the agents. One bound to `172.17.0.1` alone is not reached through an agent's `.1`, and an `--internal` network has no route to `172.17.0.1`. A wrong bind address is easy to miss, though. Isolation or a firewall rule makes sure, in one of two ways:
   - **Isolated networks.** With Docker 28 or later the factory creates every network of a run and of an install ([Networks](install-docker.md#networks)) with `com.docker.network.bridge.gateway_mode_ipv4=isolated`: the Docker host has no address on them. An older daemon cannot do this, and the factory creates the networks without the option. A daemon of 28 or later that refuses the option for another reason also gets the network without it, and the factory logs one line that says so, with Docker's reason. Check it while a task runs with `docker network inspect -f '{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' $(docker network ls -q --filter label=tiller.network)`, which prints `isolated` for each. The two networks that stay, `tiller-agents` and `tiller-install`, keep the form they were created with; with `TILLER_NETWORKS=shared` they are the ones that matter. To recreate them, stop the running tasks, run `tiller gateway stop` in every installation on the host (and remove [the containers of an older release](install-docker.md#upgrade)) and `docker network rm tiller-agents tiller-install`, and the next run creates both again.
   - **A firewall rule**, where the daemon is older. The runs' networks come and go, so the rule is by the server's port, not by a bridge: accept the port from the default bridge (the gateway) and from the host itself, drop it from everywhere else. For Ollama's port, in this order: `iptables -I INPUT -p tcp --dport 11434 -j DROP`, `iptables -I INPUT -p tcp --dport 11434 -i docker0 -j ACCEPT`, `iptables -I INPUT -p tcp --dport 11434 -i lo -j ACCEPT`. Traffic between an agent and the gateway does not pass the host's input chain and is not affected. The rules are lost on a reboot: make them persistent the way your host keeps its firewall.
3. **Run `tiller audit`.** Its `local_model` probe fails when a TCP connection to the server's port succeeds, whether or not an HTTP answer comes back (a TLS port does not answer plain HTTP). It tries the port from the agent's container, from an install container and from a verification container, by `host.docker.internal`, the factory's addresses and the `.1` of each network the container is on. It must be `ok` on every host. On Docker Desktop and Colima the host's networking is a VM's; the audit is how you find out there.

The gateway container is replaced when the factory starts with another `url`.

> [!NOTE]
> Local models run on a Docker host only: on Kubernetes the gateway has no local route, a run on a local model fails before its agent starts, and `tiller doctor` warns. An installation still needs `ANTHROPIC_API_KEY` for the gateway to start, even if all its tasks run on local models. Both may be lifted later.

### factory.projects

Repositories whose sandbox profile is kept in the factory's working directory (`datasets/<profile>/profile.yaml`) instead of in the repository. Most installations do not need this: `tiller repo add` onboards a repository without an entry here. An entry also sets the issue label and may carry preflight limits for that repository.

### factory.repos

Settings the factory's operator grants per repository, keyed by `owner/name`. They apply to a repository the factory knows: one onboarded with `tiller repo add` or listed under `factory.projects`. An entry for any other repository is not an error: its settings apply once the repository is onboarded or listed, so an entry can be written before `tiller repo add`. Until then `tiller repo list` and `tiller doctor` show it as a warning that names the repository, which also catches a typo in the name.

#### base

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

#### review

The [`factory.review`](#factoryreview) settings for this one repository, key by key over `factory.review`. Every key of `factory.review` may be set here, the operator-only ones too. Default: none, so the repository has `factory.review` as it is. These are the operator's values: the repository's own `.factory/factory.yaml` may only narrow them (see [Who decides what](#who-decides-what)). A key or value that `factory.review` would refuse is an error when `tiller.yaml` is read, and the error names the repository.

```yaml
factory:
  review: { enabled: true, fix: off }
  repos:
    acme/shop:
      review: { fix: auto, max_rounds: 3 }   # the review loop for this repository only
```

#### queue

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

#### approach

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

#### security

How much security work the factory may do on the repository without a human. Everything is off by default: a repository without an entry, or an entry without `security`, behaves as before.

| Key | Default | Meaning |
| --- | --- | --- |
| `sources` | `[]` | Where security work may come from: any of `dependabot`, `code-scanning`, `issues`. None = none. `dependabot` imports the repository's open [Dependabot alerts](tasks.md#from-dependabot-alerts) as tasks, whatever its issue label; `code-scanning` its open [code scanning alerts](tasks.md#from-code-scanning-alerts), one task each. |
| `queue` | `manual` | `manual`: a human queues such work. `auto`: the factory queues tasks from structured sources (Dependabot and code scanning alerts), within the daily limits below. See [Automatic queueing](#automatic-queueing). |
| `merge` | `manual` | `manual`: a human merges its pull requests. `auto`: the factory decides for each pull request of a Dependabot task whether it may merge without a human, and turns on GitHub's auto-merge for one that may; never for tasks from code scanning alerts. See [Merge decision](#merge-decision) and [Auto-merge](#auto-merge). |
| `merge_only` | `[]` | With `merge: auto`: the semver steps a dependency bump may take and still merge without a human: any of `patch`, `minor`, `major`. None = no bump merges without a human. |
| `max_per_day` | none | With `queue: auto`: the factory queues at most this many tasks a day, a positive whole number. |
| `code_scanning_tools` | `[CodeQL]` | With `sources: [code-scanning]`: only alerts of these tools (the tool name GitHub shows, such as `CodeQL`) are imported. |
| `min_severity` | `medium` | With `sources: [code-scanning]`: only alerts at this security severity or above are imported: `low`, `medium`, `high` or `critical`. An alert without a security severity counts as `low`. |
| `max_cost_usd_per_day` | none | With `queue: auto`: the factory queues no more tasks once the repository's security tasks have spent this much in the day, in USD, a positive number. It also caps the budgets of the runs that follow an automatic queueing: together they are given no more than what is left of it. |

```yaml
factory:
  repos:
    acme/shop:
      security:
        sources: [dependabot, code-scanning]
        queue: auto
        merge: auto
        merge_only: [patch, minor]
        max_per_day: 5
        max_cost_usd_per_day: 20
```

The block is checked when `tiller.yaml` is read: an unknown key, source or value is an error that names the repository, whether the factory knows the repository or not. `tiller repo list` and the dashboard's Settings page show what is switched on for each repository.

> [!WARNING]
> Only the operator grants autonomy. A repository cannot: `security:` in its own `.factory/factory.yaml` is an error, and its tasks do not run until it is removed. Unlike `preflight` and `git`, and `review` within the operator's bounds, nothing here can be overridden from the repository.

> [!NOTE]
> `sources: [dependabot]` [imports Dependabot alerts](tasks.md#from-dependabot-alerts), `sources: [code-scanning]` [code scanning alerts](tasks.md#from-code-scanning-alerts), and `queue`, `max_per_day` and `max_cost_usd_per_day` decide whether the factory queues them. With `merge: auto` the factory records on the timeline whether a pull request [may merge without a human](#merge-decision), and turns on GitHub's [auto-merge](#auto-merge) for one that may. It never merges itself.

#### Merge decision

With `merge: auto`, the factory decides whether the pull request of a security task may merge without a human. It decides when CI on the pull request's head changes to passed or failed, and the timeline says `merge decision: may merge without a human` or `merge decision: a human merges, the pull request stays a draft`, with each rule that failed. A pull request that may merge gets GitHub's [auto-merge](#auto-merge). With `merge: manual`, the default, the factory records no decision.

> [!NOTE]
> The timeline records a decision only when CI on the head changes. It can lag behind what the factory knows now, such as a later verification or reading. [Auto-merge](#auto-merge) computes the decision again on every sync, from a fresh CI reading, and does not read it from the timeline. CI `passed` also does not mean that the checks the protected branch requires have run: an early status, such as a CLA bot's, can be the only one. Auto-merge also requires those checks.

The pull request may merge without a human only if every one of these rules holds:

| Rule | Holds when |
| --- | --- |
| `merge` | `security.merge` of the repository is `auto`. |
| `source` | The task comes from Dependabot alerts. Tasks from code scanning or an issue never merge without a human, whatever the settings say. |
| `verification` | The factory's latest verification passed, and it verified the pull request's head. A verdict of another commit, such as one from before someone pushed to the branch, or a verdict that does not record its commit, does not count. |
| `proof` | The verdict says the fix is `proven`: the [resolved-version check](tasks.md#from-dependabot-alerts) passed. A skipped or failed check, or a verdict without a proof, is not proven. |
| `sensitive`, `removed`, `gone` | The verdict names no changed file that decides how the change is checked, and no test that passed at base and no longer runs. This includes a removal a human accepted. |
| `unstable` | No test known to be unstable failed in verification. With [`verify.unstable: report`](verification.md#known-unstable-tests), verification passes although such a test failed once and passed when run again. It still needs a human. |
| `base_checks` | Nothing fails when the suite runs with the base commit's test configuration, or that run was not needed. |
| `ci` | No CI check fails on the pull request's head. If CI is still running, has no checks yet, or the factory cannot read it (a token without permission), the decision is "not yet", not a failure. A partial reading is also "not yet" unless it shows a failure. A reading is partial when the token can read check runs but not commit statuses (or the other way round), or when the head has more than 1000 check runs or statuses. A failure a partial reading shows still counts. |
| `review` | The second reader read the pull request's head and raised no concerns. Notes are fine. A reader that failed, was skipped or switched off, or read an earlier commit, does not count. A head that [`review.after_pr_budget_usd`](#factoryreview) or `review.skip_base_update_readings` left unread fails this step with the setting named (`the second reader did not read the head: review.after_pr_budget_usd ($2.00) is spent for this task …`). When the head touches a path of [`review.deep`](verification.md#a-deeper-reading-of-guarded-paths), worked out again for each decision, the deep reader must also have read that head, without concerns and without an error. If the factory cannot tell whether the head touches such a path, a human decides. If the head touches one while the readers are switched off (`review.enabled: false`, for the factory, in the repository's entry or in its own file), no deep reading will come, and a human decides too: the rule fails with `the head touches a path of review.deep, but the second reader is off (review.enabled: false), so the deep reader never reads it`. A deep reading of that head from before the readers were switched off does not count then either. No finding a reader [proved with a test](verification.md#a-proven-finding-in-the-round) is open at the head. A proven finding is open when a reading of the head proved it, whatever [`review.prove_after_fix`](#factoryreview) says. With `prove_after_fix` on (the default) it is also open, with [`review.prove_every_head`](#factoryreview) on (the default), when a reading of an earlier head proved it and its test did not pass on this very head: it fails there, or it never ran there (a commit someone else pushed). With `prove_every_head: false`, only when it was also sent to the agent. With `prove_after_fix: false`, never: its test does not run again, so a proof of an earlier head does not count at this one. A pass on an earlier head does not count. This holds whatever the reading's verdict, whatever weight the finding has, and whether or not the agent refused the test. |
| `diff` | The change does nothing but bump the alerted package, and the factory checks this in the content of each file. It may touch only an alert's own file, the ecosystem's manifest next to an alert's file (`package.json`, `go.mod`, `pyproject.toml`), the lockfiles the resolved-version check read, and for Go the `go.sum` next to a `go.mod` the check read. No file may be added or deleted. Each changed file, with the alerted package taken out, must be the same at base and head. So these each fail the rule: a new dependency, another package bumped (in any lockfile), `overrides`, `resolutions` or a `replace` (even of the alerted package), another package index, and a lockfile entry of another package with a new `resolved` URL. At head, the manifest must ask for the alerted package with a plain version range, not an alias, URL, path, git source or tag. In a requirements file or pyproject.toml only the version specifier may change: the extras (`requests[socks]`), the environment marker and other options stay as they were. `overrides` and `resolutions` are compared whole, for the alerted package too. Each locked copy must come from where it came from at base, for example the same registry host or the same yarn protocol. A `patch:` or a tarball elsewhere fails. Where a lockfile names the tarball of a copy (`resolved` in package-lock.json, npm-shrinkwrap.json and yarn.lock, a pnpm `tarball`), the URL must be the package's own tarball of the version it locks. Its path ends in `/<name>/-/<basename>-<version>.tgz`, such as `/lodash/-/lodash-4.17.21.tgz` or `/@acme/util/-/util-1.2.4.tgz`, with a scope's `/` also accepted as `%2f`. Nothing in front of the name may be a scope, so `/@evil/lodash/-/lodash-4.17.21.tgz` is not lodash's. The URL must also be a base copy's URL with only the version in the file name changed: same host, same path. A move to another path fails, a mirror's included. In uv.lock, each `sdist` and `wheels` URL of the package must name a file of the package at the version it locks (`requests-2.32.0.tar.gz`, `requests-2.32.0-py3-none-any.whl`), from a host its files came from at base. In poetry.lock its `files` must name its files the same way. What the package's own lockfile entries ask for must not grow: each dependency at head (`name@spec` from its `dependencies`, `optionalDependencies` and `peerDependencies`, or the dependency names of its uv.lock and poetry.lock tables) must already be asked for at base. A non-frozen install (`npm install`, `yarn install`, `bun install`) would otherwise fetch a dependency added only there, with nothing else in the lockfile to show it. A changed range counts as a new ask. In yarn.lock (classic), every line of the package's entry must be read: one of its own keys (`version`, `resolved`, `integrity`, `languageName`, `linkType`), quoted or not, with one value, or a `dependencies`/`optionalDependencies` block and the lines inside it. An unknown key, a line at another indentation, a line of a block outside one, or a key given twice (also once quoted and once not) fails. In every lockfile (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock classic and Berry, bun.lock), each entry under the package's name must be the package itself from the registry. This covers an installed copy, an importer or workspace dependency, and another package's dependency on it. The entry must have a plain version range and a strict version, never an alias or a source of its own. So these fail: `npm:evil@^1`, another package installed under the name such as `evil@1.0.0`, `link:`, `file:`, `git`, `github:`, a tarball URL, a yarn `patch:`, and in bun.lock another registry. A file the factory cannot read fails too, and so does one its package manager may read another way than the factory does: a JSON file (package.json, package-lock.json, npm-shrinkwrap.json, bun.lock) that gives a key twice, a package-lock.json of version 3 with a legacy `dependencies` tree or of version 2 whose legacy tree locks the package at other versions than `packages` does, a pnpm-lock.yaml or Yarn Berry yarn.lock with a YAML anchor, alias, merge key (`<<`) or tag, and a Yarn Berry entry whose `version` is not the version of its `resolution`. uv.lock and poetry.lock are read by a TOML parser, as uv and poetry read them, and a mention of the package in another table (`{ name = "requests", specifier = ">=2.31" }`, poetry's `requests = ">=2.31"`) may change its version only, not its marker, extras or source. A change that touches more needs a human. The change is read from where the head left the task's base branch (the merge-base of the task's base commit and the head, as verification and the readings measure it), so what the base branch merged in later is not the change's; a head whose base cannot be told fails this rule. |
| `version_changed` | At least one version of the package that the lockfiles resolve moved to another version from base to head. A stale alert (the base already resolves a version outside the vulnerable range) or a package removed from the lockfiles passes the resolved-version check without a fix. Neither merges without a human. |
| `semver` | The semver step of every resolved version that changed, base → head, is in `merge_only`. The factory compares each lockfile separately. A version new at head is measured from the highest version that lockfile resolved at base below it. A version gone at head is measured to the lowest version the lockfile resolves at head at or above it. Every step counts, so base `1.2.3` and `2.0.0` → head `2.0.1` is a patch step and a major step. These count as `major`: an unknown version (no version on one side, or a version that is not a release, such as a Go pseudo-version or a Python local version), a prerelease on either side (for Python also a dev release), a step down, another Python epoch, in 0.x a minor step (`0.2.3` → `0.3.0`), and in 0.0.x any step (`0.0.3` → `0.0.4`). |

The verdict of the verification records each changed resolved version and its step as data, next to the lines of the resolved-version check: the package, the version at base (none if the lockfile did not lock it), the version at head (none if it is gone), and `patch`, `minor` or `major`. The verdict also records the lockfiles the check read and the commit it verified.

#### Auto-merge

With `merge: auto`, each pull request sync computes the [merge decision](#merge-decision) again for each open pull request of a security task, from the CI reading of that pass. It reads CI for this even with [`ci.fix: off`](#factoryci). When the decision is "may merge without a human", the factory marks the draft ready for review and turns on GitHub's auto-merge with the squash method, for the pull request's head commit only. The factory never calls GitHub's merge endpoint. GitHub merges the pull request once the base branch's protection is satisfied, so its required checks and reviews stay the last gate.

Before turning auto-merge on, the factory checks on GitHub:

| Requirement | Without it |
| --- | --- |
| The repository allows auto-merge (`allow_auto_merge`, **Settings → General → Allow auto-merge**). | Refused: `auto-merge refused on PR #7 at 1a2b3c4: the repository does not allow auto-merge (allow_auto_merge is off); the pull request stays a draft, a human merges`. If the pull request is no longer a draft, the line ends `; a human merges`. |
| The repository allows squash merges (`allow_squash_merge`, **Settings → General → Allow squash merging**), the method the factory asks for. | Refused, with `the repository does not allow squash merges (allow_squash_merge is off)`. |
| The branch the pull request merges into requires at least one status check. The factory reads both the branch's classic protection and the rulesets that apply to the branch (`required_status_checks` rules), and takes the checks of both. | Refused, with `neither the branch protection nor the rulesets of main require a status check`, or `… could not be read` when the credential can read neither. |
| Each required check has passed on the pull request's head. A check run counts when it succeeded, was neutral or was skipped; a commit status when it is `success`. | The factory waits: `auto-merge waits on PR #7 at 1a2b3c4: required checks of main have not passed on the head yet: build`. It tries again on the next sync. |

Each of these lines appears once on the timeline. Fix the setting on GitHub and the next sync turns auto-merge on. Before it asks GitHub, the timeline says `enabling auto-merge on PR #7 at 1a2b3c4: asking GitHub`, so the factory knows the auto-merge as its own even if it stops before GitHub answers. If it did stop, and GitHub shows auto-merge on, the next sync or push records it (`auto-merge enabled on PR #7 at 1a2b3c4: GitHub shows it on; …`). A later switch-off on GitHub then counts as someone's. When GitHub has turned it on, the timeline names the setting that allowed it, the decision, and the required checks:

```text
auto-merge enabled on PR #7 at 1a2b3c4 (squash): tiller.yaml factory.repos.acme/shop.security.merge is auto, merge_only allows patch
- merge decision: may merge without a human (lodash 4.17.20 → 4.17.21 (patch))
- marked ready for review
- GitHub merges it once the branch protection of main is satisfied; required checks: build
```

**A pull request GitHub could merge right away.** GitHub does not take auto-merge on a pull request that it could merge right away, because nothing is left to wait for (merge state `CLEAN` or `UNSTABLE`). This is common: the factory turns auto-merge on only after every required check has passed. Before it changes anything, the factory reads the pull request's merge state. A draft's state is always `DRAFT`, so for a draft the factory reads the state again right after marking it ready. If GitHub has nothing to wait for, the factory does not turn auto-merge on, and it does not merge. The pull request stays ready for review, and the factory posts one comment: every rule of the merge decision passed, and a human may merge it. The timeline says `merge decision: merge; GitHub has nothing to wait for, left to a human (PR #7 at 1a2b3c4, merge state CLEAN)`. This happens once per commit. GitHub still waits for something when, for example, the branch requires an approving review; then auto-merge is turned on as above.

The factory tells apart two ways a request can fail:

- **GitHub refused.** GitHub answered with a refusal: a GraphQL error whose type is `FORBIDDEN`, `NOT_FOUND`, `UNPROCESSABLE` or `INSUFFICIENT_SCOPES`, or an HTTP 4xx other than a timeout (408) or a rate limit (429). The timeline says `auto-merge not enabled on PR #7 at 1a2b3c4: GitHub refused (…); a human merges`, and whether the pull request is still a draft. The factory does not ask again for that commit.
- **Could not reach GitHub.** The network failed, or GitHub timed out, rate-limited the factory or answered 5xx. GitHub reports some of these with HTTP 200 and GraphQL errors, such as `RATE_LIMITED` or "Something went wrong". A GraphQL error of any type not listed above, or without a type, counts as this case. If this happens before the factory asks for auto-merge (reading the pull request, marking it ready), nothing about auto-merge changed. The timeline says `auto-merge could not reach GitHub on PR #7 at 1a2b3c4: …; tried again on the next sync (1 of 3)`, and the next sync tries again. If it happens while the factory asks for auto-merge itself, GitHub may have turned it on all the same. The `enabling auto-merge …` entry then stays open, and the next sync reads the pull request. If auto-merge is on, it is recorded as on and stays the factory's. If it is off, the factory reads the pull request's auto-merge events on GitHub since its `enabling …` entry, so that it never undoes someone's switch-off. If a person turned auto-merge off, that is recorded as a switch-off on GitHub (`auto-merge turned off on GitHub on PR #7 at 1a2b3c4: alice turned it off; …`), and the factory never turns it on again for that pull request. If GitHub shows no auto-merge event since then, GitHub never turned it on: the timeline says `auto-merge not confirmed …` and the factory decides again in the same sync. In any other case (the events cannot be read, or auto-merge was turned off by a bot, by the factory's own account or by no one GitHub names), the factory leaves that commit to a human: `auto-merge not enabled on PR #7 at 1a2b3c4: no answer from GitHub was recorded and auto-merge is off; …, so the factory does not ask again; a human merges`. After 3 such failures at one commit, the timeline says `auto-merge not enabled on PR #7 at 1a2b3c4: could not reach GitHub 3 times (last: …); a human merges`, and a human takes that commit.

Auto-merge applies to the commit it was turned on for. The factory turns it off again (`auto-merge disabled on PR #7 at 1a2b3c4: …`):

- when a run of the task is queued (`… a run of the task is queued; the head it pushes is decided anew`), and when a run starts (`… a run of the task starts; …`). The run may push another commit.
- before the factory pushes another commit to the branch. If GitHub does not turn it off, nothing is pushed.
- when `security.merge` of the repository is no longer `auto`. That commit then stays with a human.
- when a person [parks the task](tasks.md#park-a-task) (`auto-merge off while parked on PR #7 at 1a2b3c4: …`). It is not turned on while the task is parked. Once the task is unparked, the pull request is decided anew, also at the same commit. If GitHub does not turn it off, the person is told and every sync tries again.
- when the decision on the same head no longer says "may merge", for example when the second reader raises concerns or a CI check fails on a rerun. That commit then stays with a human.

**A human on the pull request takes it over.** Each sync looks at the pull request of a security task with `merge: auto`, and at any pull request where the factory's auto-merge is on. It looks for a person there:

- a conversation comment, an inline comment on the diff, or a review (an approval too) by an account that is not a bot and is not the account that opened the pull request (the factory's), or
- a head the factory did not push: a commit that is not among the heads the factory recorded pushing to the task's branch. A commit GitHub's **Update branch** button makes counts too. So does any head of a pull request with no push recorded, which is one from before the factory recorded its pushes ([Upgrading to 0.4.0](operations.md#upgrading-to-040)).

Then the factory turns its auto-merge off on GitHub, once, and says so on the timeline: `auto-merge stays off on PR #7 at 1a2b3c4: alice reviewed the pull request (approved); the factory turned its auto-merge off and does not turn it on again for this task, a human merges`. If auto-merge was not on yet, the line ends `the factory does not turn auto-merge on for this task, a human merges`. Either way, the factory never turns auto-merge on again for that task. A `/tiller` command counts as a person on the pull request too, except `/tiller park` and `/tiller unpark` from someone who may command the agent, [written exactly so](pull-requests.md#how-to-write-tiller-park-and-tiller-unpark). A comment with anything more in it counts. If GitHub's comments or reviews cannot be read, the factory turns nothing on in that sync.

> [!NOTE]
> With a personal access token, the factory's comments are by the token's account, and so are the pull requests it opens. Comments by that account count as the factory's, so a person who comments with it does not take the pull request over. Use a GitHub App, or a token of an account only the factory uses.

If the head moved to another commit the factory pushed (someone force-pushed an earlier one back), it still turns its auto-merge off (`… the pull request moved to 5d6e7f8; the new head is decided anew`). Every sync checks for this, even one that cannot read CI.

> [!WARNING]
> After a push by someone else, auto-merge stays on until the next pull request sync sees that the head moved. A running factory syncs about once a minute. If the new commit's required checks pass within that window, GitHub can merge it. GitHub itself turns auto-merge off on a push by someone without write access to the repository. So give write access to the repositories with `merge: auto` only to people you trust.

The factory keeps track of the auto-merge it turned on even after `security.merge` goes back to `manual`. It still turns it off when the head moves, a run is queued or a person is on the pull request, and still records a switch-off on GitHub. It turns auto-merge on only with `merge: auto`.

If someone turns off on GitHub the auto-merge that the factory turned on, the timeline says `auto-merge turned off on GitHub on PR #7 at 1a2b3c4: someone turned it off; …`. The factory then never turns auto-merge on again for that pull request, on any later commit, its own pushes included. The factory cannot tell a human's switch-off from GitHub's, so it treats both alike. It never touches auto-merge that a human turned on.

The credential needs `Contents: write` and `Pull requests: write`, as for any task, and must be able to read the repository's settings and the base branch's protection or rulesets. [`tiller doctor`](operations.md#doctor) checks all of this for each repository with `merge: auto`. For an app, it checks the permissions the app was granted.

> [!NOTE]
> The factory matches required checks by name. A ruleset or classic protection that also requires the check to come from a specific app is enforced by GitHub, not by the factory. If only one of classic protection and rulesets can be read, the factory uses the checks it can read, and GitHub still enforces the rest.

#### Automatic queueing

With `queue: auto`, each pass of the intake queues the repository's `IMPORTED` tasks from Dependabot and code scanning alerts, oldest first, the way a human would. The preflight still runs first and may stop the task. The timeline entry says what queued it: `queued automatically: tiller.yaml factory.repos.acme/shop.security.queue is auto`.

- **Never an issue.** A task imported from an issue is never queued by the factory, whatever the settings say, `sources: [issues]` included. An issue's text is untrusted input, and a human reads it before it runs.
- **Never after a failure.** A task that failed is not queued again by itself. A task made from alerts whose earlier task failed or was cancelled stays `IMPORTED` until a human queues it, and its timeline names the earlier task. A task that has run before is never queued by the factory either.
- **A day is the UTC calendar day.** `max_per_day` counts the tasks of the repository the factory queued that day. Tasks a human queued do not count. `max_cost_usd_per_day` counts what the repository's security tasks spent that day, whoever queued them: their runs, preflights and second readers, each on the UTC day its cost was recorded. A run's cost is recorded when the run ends, so a run that starts before midnight and ends after it counts on the day it ended.
- **Over a limit** a task stays `IMPORTED`, and its timeline says which limit (`not queued automatically: tiller.yaml factory.repos.acme/shop.security.max_per_day (5) reached: …`). That note appears once per task, limit and UTC day, even when the amount it names grows during the day. Both counts only grow during a day, so the first pass of the next UTC day queues it, if the limits allow it then.
- **Capped runs cannot overshoot the daily cap, together either.** A run that follows an automatic queueing gets as its budget the smaller of `limits.budget_usd` and what is left of `max_cost_usd_per_day` that day. What is left is the limit, less what was spent that day, less the budgets of the other such runs of the repository that are still going: a budget that is given out is held until that run's cost is recorded, so runs at the same time (`factory.max_concurrent`) are never given the same money. Its preflight gets the same cap, and so do the rounds the factory adds after it (a second-reader fix round, a CI fix with `ci.fix: auto`). If a run with this cap uses up its budget, the timeline names `what was left today of security.max_cost_usd_per_day`.
- **Not a sliver.** A run given a small part of its budget only spends it and fails. So a capped run starts with at least half of what it would get on a fresh day (its `limits.budget_usd`, or `max_cost_usd_per_day` when that is smaller), or not at all. When less than that is unspent today, the day counts as spent for it: it does not start, and the factory queues nothing more for the repository that day. When enough is unspent but runs that are still going hold it, the run waits, as below.
- **Held is not spent.** If the rest of the day is held by runs that are still going, a run that would start stays `QUEUED` (a preflight it already has is kept), and its timeline says `waits in the queue: what is left today (UTC) of … is held by runs in flight`. It is looked at again when one of those runs ends, which frees what that run did not spend, and when the UTC day turns. A human who queues or messages the waiting task makes its run theirs: it is not capped and starts without waiting. If too little is left because it was spent, the run does not start: a task that has not run goes back to `IMPORTED` and is queued again on a later day, and a task that has run waits for a human. A run that goes on past midnight keeps holding its budget on the new day, where its cost will be recorded. The held budgets are kept in the worker's memory: a worker that restarts has no runs going, so nothing is held.
- **Who started the chain decides.** The chain starts where the task was last queued: by the automatic queueing or by a human. The factory checks this once, when a run leaves the queue. A run a human starts gets its whole budget, even on a task the factory queued earlier: `tiller task enqueue`, the button, a `/tiller` comment on the pull request (including one that joins a run the factory queued), or a CI fix or update a human asks for. The rounds that follow such a run get the whole budget too.
- **The second reader is never capped.** It reads with its own read-only limits (turns and time) and the usual budget, also when the run before it spent the rest of the day. Its cost counts toward the day. A reading made by hand with `tiller task review` (also `--reread`) does not: it counts toward no budget. What `--reread` spends is recorded as the factory's own spend (after each reading, so an interrupted batch still counts) and shown by [`tiller analyze`](cli.md#analyze-the-factory) on a `reread` line apart from the tasks' spend; it still counts toward no budget (not the day's, not the review loop's `budget_usd`, not `after_pr_budget_usd`): its `--max-usd` is its only limit. A reader that is switched on but cannot run (a process without model credentials) is not skipped silently: the timeline and the pull request say `second reader skipped: …`.

> [!NOTE]
> Only the runs that follow an automatic queueing are held to the day and hold a part of it. A run a human starts on a security task and a second reader's reading are never held back, and their cost counts toward the day once it is recorded, so either can take the day over `max_cost_usd_per_day`.

### prices

The model gateway counts what a run spends from the model API's answers, at these prices, and stops the run at its budget. The factory ships a list for the current Claude models. An entry here replaces one or adds a model:

```yaml
prices:
  claude-sonnet-5-5: { input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 }
```

> [!NOTE]
> A model without a price cannot run behind the gateway. That is deliberate: a budget that cannot be counted cannot be enforced. The exception is a model of [`factory.local_models`](#factorylocal_models), which costs nothing.

### server.auth.proxy

Sign-in to the dashboard through an authenticating reverse proxy in front of the factory, for example oauth2-proxy, Authelia, Cloudflare Access, Tailscale Serve, or an ingress with forward auth. The proxy signs people in with whatever your team uses (GitHub, Google, Entra, SAML) and names the person in a request header. The factory has no OAuth code of its own. Off by default: then the [token](operations.md#the-ui-link-and-its-token) is the only way in.

```yaml
server:
  auth:
    proxy:
      header: X-Forwarded-User   # the header with the person's identity
      trusted: [10.0.0.5]        # the proxy's address: the header is accepted from it only
```

| Key | Meaning |
| --- | --- |
| `header` | The request header that names the person, for example their login or e-mail address. Default `X-Forwarded-User`; `X-Forwarded-Email` is common too. It cannot be one the factory reads for itself (`Host`, `Origin`, `Cookie`, `Content-Type`, `X-Tiller-Token`, `X-Tiller-Via`). |
| `trusted` | Required. The addresses of the proxy, as IP addresses or CIDR ranges (`10.0.0.5`, `fd00::/8`). Only a connection from one of these may name a person. List the proxy's own address where you can: every host in a range can name itself anyone if it reaches the factory's port. A range that covers every address (`0.0.0.0/0`, `::/0`) is an error. IPv4 written as IPv6 (`::ffff:10.0.0.5`) is the IPv4 address. |

What the factory does with a request:

1. If the connection comes from a `trusted` address and the header names a person, the person is signed in. The dashboard does not ask for the token, and it shows who is signed in.
2. Otherwise the header is ignored, wherever it came from. The request needs the token, as without proxy sign-in.
3. With neither, the request is refused. A request that passes the proxy without the header is refused too, so the dashboard is never open by accident.

The token keeps working next to the proxy, for the API and automation.

What a signed-in person does is recorded under their name: tasks they create, messages, queued runs, accepted removed tests and changed check files, model choices, splits, attempts, and completed or cancelled tasks. Changes to settings are recorded too. The task's timeline shows the name, and `tiller task show` prints it in parentheses. Where the token was used, or a command ran on the CLI, the entry says `human` without a name.

Everyone the proxy lets in may do everything the token allows. The factory has no roles yet.

The value is read as UTF-8, so `Jan Smrčka` stays `Jan Smrčka`. A blank value names nobody: the request then needs the token. From a trusted address, the request is refused, even with the token, when the header:

- occurs more than once, or holds a list (a `,`);
- is not valid UTF-8;
- is longer than 200 characters, or contains a control character, an invisible or formatting character (a bidi override, a zero-width space), a line or paragraph separator, or a space other than the plain one. These make one name look like another.

A broken `server.auth.proxy` is an error when `tiller ui`, `tiller doctor` or `tiller audit` reads `tiller.yaml`.

> [!WARNING]
> The factory believes the header from every `trusted` address. So the factory's port must be reachable through the proxy only, and the proxy must replace a header of the same name that the browser sends. `tiller doctor` warns when other hosts can reach the port from a trusted address, and `tiller audit` tries the header from the factory's host. See [Sign-in through a proxy](operations.md#sign-in-through-a-proxy) for a worked example.

### server.mcp

What an MCP client may do with the factory's API: another agent that reads tasks and queues work. Such a client calls the API with the [token](operations.md#the-ui-link-and-its-token) and marks every call with the header `x-tiller-via: mcp`. These settings apply to marked calls only. A call without the header (the dashboard, the CLI, your own scripts) behaves as it does without this section. [`tiller mcp`](mcp.md) is such a client.

```yaml
server:
  mcp:
    enabled: true              # default false: every marked call is refused
    tools: [read, write]       # default [read]
    write_calls_per_day: 50    # default 50, per token and UTC day
    create_task: issue         # default issue: issue | local | off
```

| Key | Default | Recommended | Meaning |
| --- | --- | --- | --- |
| `enabled` | `false` | `true` only while you run an MCP client against this factory | Off, every call with the header is refused with `403`, reads included. |
| `tools` | `[read]` | `[read]` to start; `[read, write]` once you have watched what the client reads | What a client may do. `read`: every `GET`. `write`: create a task, queue a run (`enqueue`), cancel a task, import issues and sync pull requests. A list of `read` and `write`; `[]` refuses everything but `GET /api/session`, which tells a client what it may do whatever `tools` says. |
| `write_calls_per_day` | `50` | `20` while you try a client, `50` for one in daily use | How many writes one token may make per UTC day. A positive integer. |
| `create_task` | `issue` | `issue`; `local` for repositories without a tracker | What a new task through MCP (`POST /api/tasks`, the tool `create_task`) does. `issue`: the factory opens an issue in the repository's tracker and imports it at once. `local`: a task with no issue. `off`: refused. |

`create_task` in detail:

- **`issue`** (default, recommended): the factory opens an issue in the repository's tracker (GitHub) with the client's title and body, adds the repository's label (of [`tiller repo add --label`](cli.md#repositories), else of its [`factory.projects`](#factoryprojects) entry) and imports it right away, as intake would. The task's source is `github`, its `external_url` is the issue, and the issue can be found, commented on and closed in the tracker like other work. The issue ends with a line that says it was opened through MCP. Only the title, the body and the label reach the tracker. In the body, mentions (`@name`), references (`#12`, issue and pull request URLs), images and HTML are made inert, as in every text the factory posts ([Pull requests](pull-requests.md)): nobody is notified, nothing is fetched, no issue is closed. The title is posted as written (a tracker reads a title as plain text) and is made inert where it becomes a pull request title or a commit subject. A repository without a label, or a factory without a tracker (no GitHub token), is refused (`400`) with the next step: set a label with `tiller repo add <owner/name> --label tiller`, or use `local`. If the issue is opened but its task cannot be made (a broken config, say), the call fails and names the issue; the next import picks it up.
- **`local`**: a task in the factory only (source `manual`, no `external_url`), nothing in the tracker. For repositories without a tracker.
- **`off`**: `POST /api/tasks` through MCP is refused (`403`) before it is counted. `GET /api/session` reports `create_task: off`, and `tiller mcp` does not offer the tool.

Either way the task is not queued, counts as one write toward `write_calls_per_day`, and its timeline says `via MCP`.

What the factory does with a call that carries the header, in order:

1. Sign-in first, as for every call: without the token the call gets `401`. A client signed in through [`server.auth.proxy`](#serverauthproxy) is refused (`403`): an MCP client signs in with the token.
2. With `enabled: false` the call is refused (`403`).
3. A read without `read` in `tools`, or a write without `write`, is refused (`403`). `GET /api/session` is answered whatever `tools` says: it tells the client what it may do.
4. A write other than the five above is refused (`403`), whatever `tools` says. Accepting removed tests or changed check files (`verify`), completing a task, settings, updating a branch, [parking and unparking](tasks.md#park-a-task) a task, sending findings, splits, attempts, picking an attempt, the experiment flag and the model of a task stay a human's.
5. A write whose body carries a key the route does not allow through MCP is refused (`403`), naming the key, before the call is counted. Keys the API does not know yet are refused too. So a client that may have read injected text cannot choose the model, the config or the branch of a task, skip the [preflight](tasks.md#preflight) or the overlap wait, or answer the preflight's questions.
   - A new task (`POST /api/tasks`) is refused with `create_task: off`. Otherwise it may carry `title`, `body` and `repo` only. `model`, `ref`, `config` and `dataset` are refused. The task gets the profile and config of its repository: those of `tiller repo add`, else of its entry in [`factory.projects`](#factoryprojects). A repository the factory knows neither way is refused (`400`); that call counts as a write.
   - An `enqueue` may carry `message` only. `model`, `skipPreflight`, `outOfOrder`, `asOne` and `acceptRecommendations` are refused.
6. A write after the token's writes of the day reach `write_calls_per_day` is refused with `429` and the reason. Every write the gate lets through counts, also one the factory then answers with an error. The count starts again at 00:00 UTC. The factory keeps it in `tiller.db` per digest of the token, never the token.

A header with another value than `mcp`, or the header twice, is refused with `400`.

The timeline marks what came through an MCP client: a task it created, its messages, queued runs and cancellations say `via MCP`, on the dashboard and in `tiller task show`.

A broken `server.mcp` (an unknown key, a tool other than `read` and `write`, a limit that is not a positive integer, a `create_task` other than `issue`, `local` and `off`) is an error when `tiller ui`, `tiller doctor` or `tiller audit` reads `tiller.yaml`.

> [!WARNING]
> The marker header is not a sign-in. The token signs a client in, and it allows everything without the header. Give an MCP client the token only where you would let the client's agent use the dashboard.

## Environment variables

On a Docker installation these go into `.env` in the working directory. On Kubernetes they come from the Secret `tiller-secrets` and the manifests. When both a real environment variable and `.env` set a name, the environment wins.

### Secrets

| Variable | Meaning |
| --- | --- |
| `ANTHROPIC_API_KEY` | The model key. On Docker the factory passes it to the model gateway and to nothing else. On Kubernetes only the gateway's pod has it. |
| `CLAUDE_CODE_OAUTH_TOKEN` | A Claude subscription token from `claude setup-token`, used when `ANTHROPIC_API_KEY` is not set. The gateway holds it like a key. Only for a factory you run for yourself: runs count against your subscription's limits, and a team has to use an API key. |
| `TILLER_GITHUB_APP_ID` | The ID of the factory's [GitHub App](#github-app). When it is set the factory acts as the app and `TILLER_GITHUB_TOKEN` is not used. |
| `TILLER_GITHUB_APP_KEY_FILE` | The app's private key (`.pem`). A relative path is read from the working directory. Never given to a sandbox. |
| `TILLER_GITHUB_TOKEN` | A personal GitHub token, used when no app is set: clone private repositories, push task branches, open pull requests, read issues and CI. Never given to a sandbox. Optional; without a GitHub credential nothing is pushed. |
| `TILLER_GATEWAY_ADMIN_TOKEN` | Kubernetes only. The secret the factory shares with the model gateway, at least 32 characters: with it the factory opens and closes runs. |
| `TILLER_REGISTRY_ADMIN_TOKEN` | Kubernetes only. The secret the factory shares with the registry proxy, at least 32 characters and not the gateway's: with it the factory grants an install its Go modules. Without it those installs fail. |

Permissions the factory needs on GitHub, for the app or for a fine-grained personal access token limited to the repositories the factory works on:

| Permission | For |
| --- | --- |
| `Contents: read and write` | Cloning, pushing task branches. |
| `Pull requests: read and write` | Opening draft pull requests, reading and answering comments. |
| `Issues: read` | Importing labelled issues. |
| `Dependabot alerts: read` | Importing [Dependabot alerts](tasks.md#from-dependabot-alerts), for a repository with `dependabot` in [`security.sources`](#security). `tiller doctor` checks it for such a repository. |
| `Code scanning alerts: read` | Importing [code scanning alerts](tasks.md#from-code-scanning-alerts), for a repository with `code-scanning` in [`security.sources`](#security). `tiller doctor` checks it for such a repository. |
| `Checks: read`, `Commit statuses: read` | Following the repository's CI. |
| `Actions: read` | The logs of failing CI jobs. |

> [!WARNING]
> Leave out `Workflows`. With it, a task could create or change files under `.github/workflows/`, and a workflow changed on a branch runs on its pull request with the repository's secrets before anyone has reviewed it. Without it GitHub refuses to push such a change. The task then stops at `REVIEW` and its timeline says so. Apply the patch yourself (`tiller task diff <id>`), or grant the permission (a classic token: the `workflow` scope) knowing that it lets every task change what CI runs with those secrets. Then `tiller task verify <id>` pushes again. Preflight warns ahead of time when it expects a task to touch `.github/workflows/`.

### GitHub App

With a GitHub App the factory has its own identity. Pull requests and comments appear as `<app>[bot]`, not as the person who owns a token. The factory sees only the repositories the app is installed on. It never stores a long-lived token: for each repository it signs a request with the app's private key and gets an installation token that expires within an hour. The factory makes a new one before the old one expires.

Create the app once per installation. Each factory has its own app and its own key; nothing is shared between installations.

1. On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App**, in the organization that owns the repositories.
2. Give it a name and a homepage URL. Leave the callback URL empty and turn the webhook off: the factory polls.
3. Under **Repository permissions** set `Contents`, `Pull requests` and `Issues` to read and write, and `Checks`, `Commit statuses` and `Actions` to read-only. Add `Dependabot alerts` read-only if a repository takes work from them (`security.sources: [dependabot]`), and `Code scanning alerts` read-only for `security.sources: [code-scanning]`. An app that is already installed gets a new permission only once its installation accepts it.
4. Let it be installed only on this account, and create it.
5. Note the **App ID** and generate a **private key**. GitHub downloads it as a `.pem` file.
6. **Install App** on the repositories the factory works on.

Then give the factory the App ID and the key.

**Docker.** Put the key into the working directory, readable only by the factory:

```bash
install -m 600 -o 1000 -g 1000 app.private-key.pem /var/lib/tiller/github-app.pem
```

Then put this in `.env` and restart the factory (`docker compose restart`):

```bash
TILLER_GITHUB_APP_ID=123456
TILLER_GITHUB_APP_KEY_FILE=github-app.pem
```

**Kubernetes.** Put both into the Secret `tiller-github-app`. The manifests read the App ID from it and mount the key at `/etc/tiller/github-app/private-key.pem`, readable by the factory's user only. Without that Secret the factory uses `TILLER_GITHUB_TOKEN`.

```bash
kubectl -n tiller create secret generic tiller-github-app \
  --from-literal=app-id=123456 \
  --from-file=private-key.pem=app.private-key.pem
kubectl -n tiller rollout restart deploy/tiller
```

`tiller doctor` checks the app: the key is readable and is a private key, GitHub accepts it for the App ID, and for each repository the app is installed there, the installation is not suspended, and it has accepted the permissions above. A missing `Contents: write` or `Pull requests: write` is a failure, a missing read permission a warning, and each names the permission and the page where you grant it. See [Doctor: the GitHub App](operations.md#the-github-app) for every check and what to do when it fails.

### Where things run

| Variable | Default | Meaning |
| --- | --- | --- |
| `TILLER_SANDBOX` | unset (Docker) | `kubernetes`: sandboxes are pods of the cluster the factory runs in. Set by the manifests. |
| `TILLER_BASE_IMAGE` | `ghcr.io/tt-labs/codetiller-base:<release>`; from a clone `codetiller/base:dev` | The sandbox image for repositories that name none. The model gateway and the registry proxy run in it too, on Docker: it needs Node 22.18 or later. |
| `TILLER_CLAIM` | `tiller-home` | Kubernetes: the PersistentVolumeClaim of the working directory. |
| `TILLER_EPHEMERAL_STORAGE` | unset ([`factory.container_gb`](#factorycontainer_gb), 10 GB) | Kubernetes: the most a sandbox pod may write outside its mounts (its container's own filesystem, `/tmp`), as a quantity in `Mi` or `Gi`, in place of `factory.container_gb`. A pod that writes more is evicted by the kubelet and its run fails. Set it on the factory's container. |
| `TILLER_GATEWAY_URL` | `http://tiller-gateway:8080` | Kubernetes: where the model gateway is. |
| `TILLER_NETWORKS` | unset (a network per run) | Docker: `shared` puts all agents on the network `tiller-agents` and all installs on `tiller-install`, in place of a network for each run and each install. Containers of different runs can then reach each other's ports. Only for a host whose Docker daemon has no address ranges for a network per run: see [Networks](install-docker.md#networks). |
| `TILLER_MAX_BODY_MB` | `16` | The largest request body the model gateway accepts, in MB (1 to 32). The gateway needs 8 MB of heap and 48 MB of container memory for each MB. On Docker the factory passes it to the gateway and sets both; on Kubernetes set it on the gateway's container together with the heap flag and the memory limit. See [Limits that protect the gateway](trust-boundary.md#limits-that-protect-the-gateway). |
| `TILLER_REGISTRY_URL` | `http://tiller-registry:8081` | Kubernetes: where the registry proxy is. |

The Docker install script has its own settings (`TILLER_HOME`, `TILLER_PORT`, `TILLER_URL`, `TILLER_BIND`), described in [Install on a Linux server](install-docker.md#install).

### Debugging only

| Variable | Meaning |
| --- | --- |
| `TILLER_EGRESS=direct` | Turns the model gateway and the registry proxy off: the agent gets the model key in its environment, and agents and installs get an open network. |

> [!WARNING]
> **TILLER_EGRESS=direct removes the trust boundary**
>
> With it an agent holds your model key and can reach the internet. Never set it on an installation that works on real repositories.

## Agent configs

An agent config is a YAML file in `configs/`. A task runs with one; `default` is the default and ships with the factory.

```yaml
name: default
harness: claude-code
model: claude-sonnet-5-5
skills: []
prompt_template: prompts/default.md
limits: { max_turns: 150, timeout_s: 1800, budget_usd: 5 }
```

| Key | Meaning |
| --- | --- |
| `name` | The name tasks and commands refer to. |
| `harness` | The agent: `claude-code`, `opencode` or `codex`. `claude-code` runs Anthropic models; `opencode` runs [local models](#the-opencode-harness) through the model gateway; `codex` is [not runnable yet](#shipped-configs). The harness decides which models of [`factory.models`](#factorymodels) a task may choose. |
| `model` | The model, unless the task or the factory default of its harness says otherwise. |
| `skills` | Factory skills as `name@N`, rendered after the factory's and the repository's. |
| `prompt_template` | The prompt file. |
| `repo_map` | `true` or `false`: a [map of the repository](#factoryrepo_map) in the agent's context file. Absent: [`factory.repo_map`](#factoryrepo_map) for factory runs, off for benchmarks. An absent key leaves the config hash as it was. |
| `limits.max_turns` | The most turns the agent may take in one run. A backstop against a loop, set high: a turn costs nothing by itself. OpenCode has no turn limit, so on `opencode` it is not enforced and `timeout_s` stops the run. |
| `limits.timeout_s` | The longest a run may take, in seconds. |
| `limits.budget_usd` | The most a run may spend. Enforced by the model gateway. With `timeout_s` it is the limit that should stop a run. |

A model's entry in [`factory.model_limits`](#factorymodel_limits) replaces any of the three `limits` for runs on that model.

A config can build on another with `extends`. Only what differs is written; limits merge key by key:

```yaml
name: opus
extends: default
model: claude-opus-5-5
```

### Shipped configs

| Config | Harness | Model | |
| --- | --- | --- | --- |
| `default` | `claude-code` | `claude-sonnet-5-5` | The default of every task. |
| `opus` | `claude-code` | `claude-opus-5-5` | `default` on a larger model. |
| `repo-map` | `claude-code` | `claude-sonnet-5-5` | `default` with the [repository map](#factoryrepo_map) (`repo_map: true`). The paired config for `tiller compare` against `default`. |
| `codex` | `codex` | `gpt-5-codex` | `default` on Codex. Not runnable yet. |
| `opencode-local` | `opencode` | `qwen3-coder:30b` | `default` on OpenCode with a local model. Limits: 60 turns, 1800 s, $1. Needs the model gateway. |

> [!WARNING]
> **The codex harness is not runnable yet**
>
> `configs/codex.yaml` loads, gets a hash and can be named for a task, but a run on it stops with `the codex harness is not runnable yet`. What is missing: the Codex adapter (`codex exec --json` and its transcript), runs opened on the model gateway's [OpenAI route](trust-boundary.md#the-openai-responses-api) (the gateway has the route; the factory gives it no key and opens no run there), and Codex prices. Until then a task on `codex` cannot run; create tasks with a `claude-code` config.

### The opencode harness

`harness: opencode` runs [OpenCode](https://opencode.ai) on a model you run yourself, for example `qwen3-coder:30b`. The shipped `opencode-local` config is the starting point:

```yaml
name: opencode-local
extends: default
harness: opencode
model: qwen3-coder:30b
limits: { max_turns: 60, timeout_s: 1800, budget_usd: 1 }
```

How a run works:

- The agent reaches the model through the model gateway's local route (`/local/v1`, OpenAI-compatible), with the run's token like every other run. It holds no other credential and may call only the run's model. Without the gateway (direct model access) a run on `opencode` stops before the agent starts.
- Before the agent starts, the factory writes OpenCode's config file with one provider, `tiller`, that points at the gateway. The token is not in the file: OpenCode reads it from the environment. The agent runs as `opencode run --standalone --auto --format json -m tiller/<model>`.
- Web lookups are denied. A read-only run (the [preflight](tasks.md#preflight), the second reader) also has no file edits and no shell, on top of the read-only workspace. A reader that [proves its findings](verification.md#proving-a-finding-with-a-test) has both, on a throwaway export of the head.
- The repository's own OpenCode config (`opencode.json`, `.opencode/`) is ignored, so a repository cannot allow tools again, add MCP servers or replace the provider. OpenCode also does not look up model lists, updates or free models; the container has no route out for them.
- OpenCode's sessions are kept per task, like Claude Code's, so a follow-up run continues the same session (`--session`).
- The context file the agent reads is `AGENTS.md`, as for Codex. The factory names it in the config file it writes (`instructions`), because OpenCode does not look for it with project configuration off. A reader of a change does not get it.
- A local model costs nothing per token: the gateway counts the run at $0. `budget_usd` must still be a positive number.
- OpenCode has no turn limit. `limits.max_turns` is not enforced on this harness; `timeout_s` is what stops a run that does not finish.

A local model needs smaller tasks than a hosted one. Give it tight preflight limits and a short `timeout_s` in its [`factory.model_limits`](#factorymodel_limits) entry, as described under [Small or local models](#small-or-local-models):

```yaml
factory:
  models:
    opencode: [qwen3-coder:30b]
  model_limits:
    qwen3-coder:30b: { max_files: 5, max_concepts: 2, timeout_s: 900 }
```

### The config hash

Every config has a content hash over the fully resolved config (after `extends`) and the text of its prompt template. The name is not part of it. Runs record the hash, so two runs are comparable when their hashes match, whatever the files were called at the time.

```bash
tiller config add configs/shop-onboarding.yaml     # resolve it, print its hash
```

### Which config a task uses

A task created with `tiller task create` uses the config named with `--config`, `default` by default. A task imported from an issue uses the config set for its repository at onboarding (`tiller repo add --config`).

## Recommended settings

How big a task one run can take, and how far that run should be allowed to go, depends on the model. The values below are what [`factory.model_limits`](#factorymodel_limits) in the shipped `tiller.example.yaml` sets for the current Claude models.

> [!NOTE]
> These are starting points, not measured optima. Tune them with your own numbers from `tiller task metrics`: first pass rate, interventions and cost per delivered task, per model. A model that often stops at its turn limit or its budget needs more room, or smaller tasks. A model whose tasks keep getting split by the preflight and then run as one anyway needs a larger size limit.

### Small or local models

For example `claude-haiku-5-5`, or a small model you run yourself.

| Task size | Turns | Time | Budget |
| --- | --- | --- | --- |
| 5 files, 2 concepts | 60 | 900 s | $2 |

A small model loses track over many files. It forgets what it changed three files ago, repeats work, or ends with half a change. Keep its tasks small and its runs short: a task it cannot finish in a few dozen turns is better split than retried. A local model costs nothing per token, but its time still counts, so keep `timeout_s` tight.

### Mid-size models (Sonnet)

For example `claude-sonnet-5-5`, the model of the shipped `default` config.

| Task size | Turns | Time | Budget |
| --- | --- | --- | --- |
| 10 files, 3 concepts | 150 | 1800 s | $5 |

These are the factory's defaults without `model_limits`: the preflight's 10 files and 3 concepts, and the limits of the `default` config. A mid-size model handles a focused change across a handful of files well. Larger tasks are worth splitting.

### Large models (Opus)

For example `claude-opus-5-5`.

| Task size | Turns | Time | Budget |
| --- | --- | --- | --- |
| 20 files, 5 concepts | 200 | 3600 s | $10 |

A large model keeps a change across 20 files and several concepts together in one run. It costs more per token, but less per finished task when it is not stopped half way. A run that ends at its turn or budget limit has spent the money and delivered nothing, and a split adds a preflight, a run and a review per part. So give it room: limits sized for a smaller model stop it on work it would finish, and the preflight splits tasks it would do in one run.

## Limits

- Settings are files and environment variables. The UI's settings page covers the default model of each harness; the rest is edited on disk and read at start.
- One hosted model provider: the Anthropic API. Local models run on the `opencode` harness through the gateway's local route only, from a [local model server](#factorylocal_models) with an OpenAI-compatible API (Docker hosts only, and still with an `ANTHROPIC_API_KEY`).
- The `opencode` harness has no turn limit: `limits.max_turns` is not enforced there.
- The `codex` harness has a shipped config and a list in `factory.models` and is not runnable yet: no adapter, no runs on the gateway's OpenAI route, no Codex prices.
