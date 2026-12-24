---
title: CLI reference
description: Every tiller command, grouped by what it is for, with its options, defaults and exit codes.
---

The command line tool is `tiller`. The web UI does most of what the task commands do; installation, checks and evals are command line only.

## How to invoke tiller

The docs write `tiller …`. What you type depends on the installation:

| Installation | Command |
| --- | --- |
| From a clone | `pnpm tiller …` |
| Docker on a server | `docker compose exec tiller tiller …`, in the directory of `compose.yaml`. A [build from source](install-docker.md#build-from-source) adds `-f deploy/compose.yaml`. |
| Kubernetes | `kubectl -n tiller exec deploy/tiller -- tiller …` |

Commands act on the working directory they run in: its `tiller.db`, `artifacts/`, `.cache/`, `.env` and `tiller.yaml`. In a container installation that is already set.

`tiller <command> --help` prints the options of a command.

## Running the factory

| Command | What it does |
| --- | --- |
| `tiller ui` | Starts the API, the web UI and the worker, and prints the link with the API token. |
| `tiller daemon` | The worker without the UI: imports labelled issues, follows pull requests, executes the runs humans queued. |
| `tiller mcp` | An MCP server on stdio for another agent (Claude Code, Claude Desktop): its tools call the API of a running `tiller ui`. See [MCP clients](mcp.md). |
| `tiller task run` | Executes queued runs in the foreground until the queue is empty. A queued task held back by the model API's rate limit is waited for: the command keeps running until the back-off ends and the task has run. See [Operations](operations.md#model-api-rate-limits). A task that waits for other work (the part before it in a split, or [work its files overlap with](tasks.md#tasks-that-touch-the-same-files)) stays queued: the command lists each one with what it waits for. |

Run one of `tiller ui`, `tiller daemon` and `tiller task run` at a time on a working directory: a second one is refused while the first runs (see [One worker at a time](operations.md#one-worker-at-a-time)). `tiller mcp` runs beside `tiller ui`; the MCP client starts it.

Options of `tiller ui`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--port <port>` | `4317` | The port to listen on. |
| `--host <address>` | `127.0.0.1` | The address to listen on. `0.0.0.0` in a container whose port the host publishes. |
| `--url <url>` | | The address people open the UI at, when it is not this machine: a reverse proxy, a server name. |
| `--api-only` | | Serve the API only, for developing the web UI. |

Options of `tiller mcp` (it exits with the factory's reason when [`server.mcp`](configuration-server.md#servermcp) refuses MCP clients):

| Option | Default | Meaning |
| --- | --- | --- |
| `--url <url>` | `http://127.0.0.1:4317` | Where `tiller ui` answers. |
| `--token-file <path>` | `.cache/ui-token` | The file with the API token. The environment variable `TILLER_TOKEN` wins over it. |
| `--skill` | | Print the skill for the client's agent (`SKILL.md`) and exit, without a factory or a token. See [Install the skill](mcp.md#install-the-skill). |

## Installation and checks

| Command | What it does |
| --- | --- |
| `tiller --version` | Prints the release of this installation (`-V` for short). A clone prints `dev`. |
| `tiller doctor` | Checks the installation: runtime, sandbox image, workspaces, free space in the working directory and on Docker's disk, credentials (that the model API accepts the model key; for a personal token: that GitHub accepts it; for a GitHub App: the key, that GitHub accepts it, its installation and permissions on every repository), repositories (and their Dependabot and code scanning alerts, where `security.sources` has `dependabot` or `code-scanning`; what auto-merge needs, where `security.merge` is `auto`). With [`factory.local_models`](configuration-models.md#factorylocal_models), checks that the local model server answers from the gateway's network. Warns about a `factory.repos` entry for a repository the factory does not know, and, with [proxy sign-in](configuration-server.md#serverauthproxy), about `tiller ui` listening outside its trusted addresses. Exit 1 when a check fails. See [Operations](operations.md#doctor). |
| `tiller setup` | Docker hosts: gets the sandbox image when it is missing, then runs `doctor`. A release pulls the published image, a clone builds it. `--rebuild` builds it from `images/base` even when there is one. |
| `tiller audit` | Probes the trust boundary inside the containers the factory starts, without a model call. Exit 1 on a failed probe. See [Operations](operations.md#audit). |
| `tiller redteam` | Plays a hostile agent from inside real containers: malformed and abusive requests to the model gateway and the registry proxy, and files left for the host to read. Both must keep answering. Exit 1 on a failed case. Some 50 requests are passed on to the model API: with a live key they cost a few tokens. Takes `--image`, `--profile` and `--config` as `tiller audit` does. |
| `tiller gateway stop` | Docker hosts: removes the model gateway and registry proxy containers of this working directory. The next run starts fresh ones, also in a factory that is running. Runs that are open lose their gateway and fail. Names the containers of an older release if there are any ([Upgrade](install-docker.md#upgrade)). |
| `tiller tools` | Lists commands agents tried that the sandbox images lack, from run transcripts. |

Options of `tiller audit`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--image <image>` | the sandbox base image | The image that is probed. |
| `--profile <name>` | | Probe the image of the sandbox profile `datasets/<name>` instead. |
| `--config <name>` | `default` | The agent config the audited run is opened with. |
| `--port <port>` | `4317` | Where the factory's API listens. |

## Repositories

| Command | What it does |
| --- | --- |
| `tiller repo add <owner/name>` | Onboards a repository: takes its `.factory/factory.yaml` or proposes a sandbox profile, installs its dependencies and runs its tests twice, recording a test whose outcome differs as [unstable](repositories.md#unstable-tests). Exit 2 when the profile does not run. |
| `tiller repo list` | Repositories the factory knows (onboarded or in `factory.projects`), how their last baseline check went, their unstable tests and what security work is switched on (`factory.repos`). Warns about a `factory.repos` entry for a repository the factory does not know. |
| `tiller repo remove <owner/name>` | Forgets an onboarded repository. Its tasks stay. A repository that was not onboarded is an error. |

Options of `tiller repo add`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--config <name>` | `default` | The agent config of its tasks. |
| `--label <label>` | `tiller` | Issues with this label are imported. `none`: no intake. |
| `--no-check` | | Do not install and run the tests. |
| `--single-baseline` | | Run each suite once: no unstable tests are found. |

See [Add a repository](repositories.md).

## Tasks

### Create and queue

| Command | What it does |
| --- | --- |
| `tiller task create --repo <owner/name> --title <title>` | Creates a task in state `IMPORTED`. Nothing runs until it is queued. |
| `tiller task import` | Imports labelled issues, and the Dependabot and code scanning alerts of repositories with `dependabot` or `code-scanning` in [`security.sources`](configuration-security.md#security), now. Imported tasks are not queued, except tasks from alerts of a repository with [`security.queue: auto`](configuration-security.md#automatic-queueing), within its daily limits. A task made from alerts that are all fixed or dismissed, and that has not run, is cancelled. |
| `tiller task enqueue <id> [message...]` | Queues a run. The message — an answer, feedback — goes to the agent. |
| `tiller task split <id>` | Approves the split the preflight proposed: its parts become tasks, the original is cancelled. |
| `tiller task approach <id>` | Prints the task's [approach](tasks.md#approach) and where it stands. With `--approve`, approves the agent's text; with `--correct <file\|->`, replaces it with the text of a file (`-`: standard input) and approves that. Either queues the task. Refused when no approach waits for a person. |
| `tiller task complete <id>` | Marks a task completed. |
| `tiller task cancel <id>` | Cancels a task. |

Options of `tiller task create`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--repo <owner/name>` | required | The repository. |
| `--title <title>` | required | The task's title. |
| `--body <text>` | | The description. |
| `--body-file <file>` | | Read the description from a file. |
| `--config <name>` | `default` | The agent config. |
| `--ref <ref>` | the base branch ([`base`](configuration-factory.md#base), else the default branch) | The branch to start from. A task that starts from another branch gets no pull request against `base`; see [The draft pull request](pull-requests.md#the-draft-pull-request). |
| `--model <id>` | | Run on this model instead of the default. One of `factory.models` for the harness of `--config`. |
| `--enqueue` | | Queue the first run right away. |
| `--dataset <name>` | | Use the sandbox profile `datasets/<name>/profile.yaml` of the working directory instead of the repository's own. |

Options of `tiller task enqueue`:

| Option | Meaning |
| --- | --- |
| `--no-preflight` | Start the first run without the read-only assessment. |
| `--model <id>` | Run on this model from now on. `default`: back to the default. Given with `--as-one` or `--accept-recommendations`, the model is kept only if that answer is: when the answer is refused, the model stays as it was. |
| `--out-of-order` | Start without waiting: for the part before it in a split (also one that was [cancelled and not replaced](tasks.md#splits), which otherwise holds it), or for work in flight its files overlap with (running, with an open pull request, or run and not done). Also works on a queued task. See [Tasks that touch the same files](tasks.md#tasks-that-touch-the-same-files). |
| `--as-one` | The [preflight](tasks.md#preflight) found the task too large: run it as one task, without the proposed split. The timeline records it. |
| `--accept-recommendations` | Answer each of the preflight's questions with the option it recommends (`Recommended: <option>`). Refused when a question carries no recommendation. For a task the preflight found too large, only together with `--as-one`. A message goes along with it. |
| `--approach` | Before the first run, an agent writes the task's [approach](tasks.md#approach), and the run waits until a person approves it with `tiller task approach`. Refused when [`factory.approach.enabled`](configuration-factory.md#factoryapproach) is off or the task has run already. |

While an approach waits for a person, `tiller task enqueue` is refused, with or without `--no-preflight`; the message names `tiller task approach <id> --approve` and `--correct`.

### Look

| Command | What it does |
| --- | --- |
| `tiller task list` | All tasks with their state. |
| `tiller task show <id>` | The timeline of a task: human messages, agent questions and summaries, runs. The preflight's size limits and each run's limits, with where each came from (`model`, `config`, `project`, …). What a task that has not run waits for: the part before it in a split (the [part it now waits for](tasks.md#splits), and why a cancelled one holds it), and work its files overlap with. A run manifest that is there but cannot be read gets a one-line warning. |
| `tiller task diff <id>` | The change on the task branch, as a patch for `git apply`: from where the branch head left the task's base branch (the merge-base of the task's base commit and the head, as verification and the readings measure it) to the head. A head that shares no history with the task's base commit is refused, saying why. |
| `tiller task manifest <runId>` | What a run was made of: repository commit, skills, model, the agent's command line tool and its version (`agent.harness_version`, as the container reported it), image, prompt. `--check` verifies every input is still there and unchanged; exit 1 on drift. |
| `tiller task metrics` | Delivery, first pass, human interventions and cost, over all tasks and per repository, config and model. Base merges and conflicts per task, week by week. |

### Pull requests, verification, CI

| Command | What it does |
| --- | --- |
| `tiller task sync` | Reads pull request feedback now: queues tasks with a new `/tiller` comment, closes merged and closed ones. |
| `tiller task update <id>` | Brings the base branch (the one the pull request targets) into the task. A clean merge is verified and pushed; conflicts are queued for the agent. Before a pull request exists it merges the branch the task started from, and refuses for a task that started on neither the base nor the default branch. A task that has not run yet (it waits in the queue or at its preflight or approach) has nothing to update: `the task has not run yet: there is nothing to update`. A task in `WAITING_FOR_HUMAN` is refused: queue its run first, with the answer if the agent asked a question, then update. |
| `tiller task park <id>` | [Parks the task](tasks.md#park-a-task): tasks whose files overlap with it no longer wait for it, and the factory keeps its auto-merge off. Refused for a task that has not run yet or is done: it holds no one. If the factory's auto-merge could not be turned off on GitHub, stderr says so; every sync tries again. |
| `tiller task unpark <id>` | Takes a parked task up again. Brings the base branch in as `tiller task update` does and waits for its verification. If the update fails, the task stays parked and the command ends with the error. If the task takes no update now (it waits for a person, is queued or running, an earlier update is open, or this host has no workspace of it), it is unparked and the command says when and how to update it. |
| `tiller task verify <id>` | Verifies the task branch again without an agent run, and pushes when it passes. Refused for a task that has not run yet. |
| `tiller task ci <id>` | What the repository's CI says about the task's pull request. `--fix` sends the failing checks and the end of their logs to the agent. |
| `tiller task review <id>` | Runs the second reader on its own, or with `--deep` the [deep reader](second-reader.md#a-deeper-reading-of-guarded-paths); with `--prove` the reader [backs its findings with tests](second-reader.md#proving-a-finding-with-a-test). Nothing is recorded on the task (except with `--send`, which reads nothing and sends the last reading's findings to the agent). When the reader's report cannot be read, the change is read once more and the output starts with the reason (`second reader's report could not be read: …`). The cost shown is that of both readings. Such a reading counts toward no budget: neither a security task's `max_cost_usd_per_day` nor any other cap includes it. |
| `tiller task review --reread --since <date>` | Reads the second reader's recorded readings of a period again, to measure a change of its prompt or [classification](second-reader.md#concern-or-note) on readings a human already answered. See below. |

Options of `tiller task verify`:

| Option | Meaning |
| --- | --- |
| `--accept-removed` | The tests the last verification found removed may go. |
| `--accept-checks` | The changed files that decide the checks are fine: no second run with the old ones. |

Options of `tiller task review`:

| Option | Meaning |
| --- | --- |
| `--base <commit>` | Read the change from this commit. Default: where the head left the task's base branch, the merge-base of the task's base commit and the head. That is the task's base commit while the head contains it. After an [update](pull-requests.md#when-the-base-branch-moves) the task's base commit is a later commit of the base branch, which a head from before the update does not contain: diffing against it would show the base branch's later changes as undone by the change. A head whose base cannot be told is refused, saying why (the task's base commit is not in the task's repository, or the head shares no history with it): pass `--base`. |
| `--head <commit>` | Up to this commit. Default: the head of the task branch. |
| `--json` | Print the report as JSON. `retried` is `null`, or `{ text, run_id }` when the first report could not be read and the change was read once more (`run_id` is that first reading's run). With `--reread`: only the JSON goes to stdout (the question, the cost line and messages go to stderr): the filter, `expected_usd`, `max_usd`, `spent_usd`, `max_wait_min`, `waited_s` (seconds waited for the rate limit), `stopped` (why the batch stopped early, or `null`), `not_read` (the run ids of the readings it did not read), `summary` (with `errors`, `skipped` and `notRead` counted apart), one entry per reading (`task`, `reading`, `head`, `base` (the base it read against, `null` for a reading from before it was kept), `acted_on`, `old`, `new`, `classify`, `run_id`, `cost_usd`, `text`) and `artifacts`, the batch's `reread.json`. |
| `--task-only` | Give the reader the task text without the human messages that came later. |
| `--deep` | The deep reader in place of the second reader: the adversarial brief, on `review.deep_model` (else `review.model`, else the task's model). It reads the changed paths that the repository's `review.deep` (its `.factory/factory.yaml` at the task's base, over tiller.yaml) matches, or every changed path when none does, and the output starts with which. With `--json`, `deep` holds the globs, the guarded paths and the model. With `--send`, the findings sent are the deep reader's last reading's (`review.deep_send`, on by default), and `--reading` is its run id. Not with `--findings`, which prints both readers'. |
| `--prove` | The reader may back its findings with tests: it reads on a writable throwaway export of the head, with a shell, and the factory runs the test files its findings name on a fresh export of the head, in a fresh container without network or credentials, for at most `review.prove_timeout_s` per suite. The output ends with each finding, numbered as `--findings` numbers them, `proven` or `claimed`, and what its test did on the branch; with `--json`, `proofs` lists one entry per finding that names a test (`finding_id`: the reading is not recorded, so its findings are numbered by their place in the report's `findings`, 1 for the first; `state`, `reason`, `outcome`, `detail`). Nothing is recorded on the task, also not the proofs. Without `--prove` the reading is read-only, whatever `review.deep_prove` and `review.prove` say. To replay past tasks: `tiller task review T-26 --deep --prove`. Not with `--findings`, `--send` or `--reread`. |
| `--findings` | Print the findings of the task's last reading, numbered, concerns first. When any finding of the reading has a proof, made by that reading or by an earlier reading of the same finding (a round reading carries the proofs of the findings it keeps), each finding is followed by its proofs, the newest first: `proven, still open`, `proven, fixed`, `proven` or `claimed`, the test, what it did on the branch and at which commit, and what it did after the fix (with the commit) or `not run yet`; see [Proving a finding with a test](second-reader.md#proving-a-finding-with-a-test). The deep reader's latest reading follows the same way, with the command that sends it when `review.deep_send` is on (`--deep --send`). Reads nothing. |
| `--send <which>` | Send findings of the task's last reading (the second reader's; with `--deep`, the deep reader's) to the agent and queue a run: `all`, `concerns`, `notes`, or numbers from `--findings` (`1,3`). Needs `--reading`. Refused when the branch moved on after the reading. Recorded on the timeline, not counted as a review round. See [Send findings by hand](second-reader.md#send-findings-by-hand). |
| `--reading <run>` | With `--send`: the run id of the reading `--findings` printed. Refused when the change was read again since. |
| `--reread` | Read the second reader's recorded readings again, of all tasks or of `<id>`: each full reading with verdict `notes` or `ok` made in the period, at the commit it read, against the base it read against (kept with every reading), with today's prompt and the task's reader settings (`review.model`, `review.classify`). The reader gets the task text and the human messages said before that reading, not those after. Round readings are left out and counted. Tasks marked as experiments are left out. Before it starts it says, on stderr, how many readings it reads, the expected cost (what those readings cost when they were recorded) and the cap (`--max-usd`), and asks to continue; without a terminal it needs `--yes`. It prints one line per reading (`T-7 <run> at 1a2b3c4: notes → concerns (a human message followed)`) and a summary: of the `notes` readings a human acted on (a human message followed before the task's next run, as `tiller analyze` counts it), how many are now `concerns`; of the `ok` readings, how many are now `concerns` without a human message having followed (false alarms), and how many are now `notes`. A reading recorded before its base was kept reads against where its head left the task's base branch, as `--base` does by default, never against a later base commit an update set. When that cannot be told either (the task's base commit is not in the task's repository, or the head shares no history with it), the reading is skipped, not read: its line says `→ skipped` and why, and the summary counts it apart (`skipped`), in none of the comparisons. A reading whose commit cannot be read any more counts as an error. A reading the model API's [rate limit](operations.md#model-api-rate-limits) (HTTP 429) cut off is not an error: it waits out the back-off the factory uses for runs (5 minutes, doubling with each cut-off reading in a row up to an hour, at least the API's `retry-after`), says so on stderr, and reads that reading again. It stops before the next reading, or the next try, once what it spent reaches `--max-usd`, or when the next wait would take the waits past `--max-wait` in all; it says why and how many readings it left out. Readings left out are counted as not read in the summary, apart from errors. At the end it prints what it spent and writes the batch (filter, expected cost, cap, spent, time waited for the rate limit, why it stopped, the readings left out, the summary and each reading) to `<artifacts>/reread-<time>/reread.json`; each new reading keeps its run directory under `artifacts/` as well. Nothing is recorded on the tasks. What it spends is recorded as the factory's own spend, one record per batch, updated after each reading, so a batch that is interrupted (Ctrl-C, a crash) still counts what it spent up to then: [`tiller analyze`](#analyze-the-factory) shows it on its own `reread` line, apart from the tasks' spend. It counts toward no budget: neither a security task's `max_cost_usd_per_day`, nor the review loop's `budget_usd`, nor `after_pr_budget_usd`, nor any other cap includes it, so `--max-usd` is the only limit. Not with `--base`, `--head`, `--task-only`, `--deep`, `--findings`, `--send` or `--reading`. |
| `--since <date>` | With `--reread`, required: readings made on or after this date. |
| `--until <date>` | With `--reread`: and before this date. |
| `--repo <name>` | With `--reread`: readings of tasks of this repository (`owner/name`). |
| `--classify <mode>` | With `--reread`: `scenario` or `weight` in place of each task's `review.classify`, to measure one before switching to it. |
| `--yes` | With `--reread`: start without asking about the expected cost. |
| `--max-usd <n>` | With `--reread`: stop once the readings have spent this many US dollars. The reading that crosses it is finished, so the total can end a little above. Default: the expected cost and a margin of a quarter of it, at least $1. |
| `--max-wait <minutes>` | With `--reread`: wait at most this many minutes in all for the model API's rate limit; when the next back-off would pass it, the batch stops and the readings left are not read. `0` never waits. Default: 60. |

### Follow-up rounds

| Command | What it does |
| --- | --- |
| `tiller task followups --since <date>` | Lists the recorded follow-up rounds of a period and how soon, after the run before, the answer came and the run started: what [`factory.followup.cache_ttl`](configuration-factory.md#factoryfollowup) decides on. Reads only. |
| `tiller task followups --replay --since <date>` | Replays each of those rounds twice, with a resumed session and with a fresh one, to measure [`factory.followup.continue`](configuration-factory.md#factoryfollowup) before its default changes. See [Measure a follow-up setting](evals.md#measure-a-follow-up-setting). |

A follow-up round is a write run after a task's first whose prompt carried at least one message a human sent (an answer, an instruction, `/tiller` on the pull request); the factory's messages that came with it are part of it. Runs the factory started on its own (a review round, CI failures, an update's conflicts), runs the model API's rate limit cut off (their retry is the round) and runs that have not finished are left out and counted. Tasks marked as experiments are left out. `[id]` limits it to one task.

Without `--replay` it prints one line per round (`T-7 <run> (run 3, 1 message): answer 12 min and run 13 min after the run before · recorded $0.84`) and how many answers came, and how many runs started, within five minutes and within an hour of the end of the run before. From the gateway's count of each round's cache writes (in the run's manifest) and the model's prices it says what `cache_ttl: 1h` would have changed on these rounds: every cache write at 2× input in place of 1.25×, and, at most, a read at 0.1× in place of a new write for the rounds that started between five minutes and an hour after the run before. Nothing runs and nothing is spent.

With `--replay`, each round runs again from the commit it started from (`head_before` of its run's manifest), in two throwaway clones of the task's history, with the round's run's config (the task's config file, with the model, harness and limits the run recorded), the context file the run read, through the [model gateway](trust-boundary.md#no-credential-one-way-out), and the [prompt-cache lifetime](configuration-factory.md#factoryfollowup) the working dir has now:

- `resume` goes on with the session of the run before (`--resume`), in a copy of the task's agent state as it was before the round: the copy the factory took before that run (`task-<id>.state.before-<run>`), else a copy of the task's agent state with the session cut back to its entries from before the run started. It is told the round's messages with `continue.md`.
- `fresh` starts a new session in an empty agent state with `continue-fresh.md`: the task, the branch's diff at the round's start and the round's messages.

Both get the factory's notes the round's prompt had: the verification of the last run the rate limit did not cut off did not pass, and, for the retry of a cut-off run, the cut-off note in each arm's wording. After a run that ended early for another reason, the note about it and the messages repeated from it are not reproduced. Each arm's head gets the factory's verification on a fresh export, in a fresh container, with the repository's known-unstable tests, but without the lockfile step: a change to a manifest is verified as the agent left it. A head that passes is read by the [second reader](second-reader.md) with the task's reader settings, against the whole change from the task's base and with the human messages said before the round's run (the round's own among them). The fix counts as **delivered** when verification passed and the reader raised no concern (`ok` or `notes`). A round is skipped, said and counted, when its starting point cannot be had: the run has no manifest, its commit is in neither the task's repository nor the repository cache, the run before recorded no session, the session cannot be cut back (no file of it in the agent state, a line that is not an entry, no entry from before the round), or the round cannot be set up (the task's config file is gone). Any other failure of a round's replay skips that round too, with the error; the batch goes on and is written either way. A round in which the model API's [rate limit](operations.md#model-api-rate-limits) cut off an arm, or an arm could not be judged (its workspace or dependencies could not be set up, or the reader failed on a head that passed), is counted apart and in no figure; it is not tried again. What it spent counts.

Before it starts it says, on stderr, how many rounds it replays, the expected cost (twice what the rounds cost when recorded; the readings come on top) and the cap, and asks to continue; without a terminal it needs `--yes`. It prints one line per round (`T-7 <run> (run 3, 1 message): resume $0.84 · 31 turns · 6 min · delivered | fresh $0.52 · 22 turns · 5 min · not delivered (reader: concerns)`), then per round and arm the mean cost, cache reads and writes, turns, duration and how many delivered, with the paired difference `fresh − resume`, its mean and 95 % bootstrap interval (marked `*` when it excludes zero), and the cache timing above. At the end it prints what it spent and writes the batch to `<artifacts>/followups-<time>/followups.json`; each arm's agent run and reading keep their run directories under `artifacts/`. The throwaway clones and agent states are removed after each round.

Nothing is recorded on the tasks: no run, no timeline entry, no session, no verdict, and the task's workspace and agent state are not touched. What it spends (agent runs and readings) is recorded as the factory's own spend, one record per batch, updated after each round: [`tiller analyze`](#analyze-the-factory) shows it on its own `followups` line. It counts toward no budget, so `--max-usd` is the only limit.

Options of `tiller task followups`:

| Option | Meaning |
| --- | --- |
| `--since <date>` | Required: rounds whose run started on or after this date. |
| `--until <date>` | And before this date. |
| `--repo <name>` | Rounds of tasks of this repository (`owner/name`). |
| `--replay` | Replay each round, resume and fresh, as above. Costs money. |
| `--yes` | With `--replay`: start without asking about the expected cost. |
| `--max-usd <n>` | With `--replay`: no round starts once the batch has spent this many US dollars. The round that crosses it is finished, both arms, so the total can end above. Default: the expected cost and a margin of a quarter of it, at least $1. |
| `--json` | Only the JSON goes to stdout. Without `--replay`: the filter, `left` (the follow-up runs left out, by why), one entry per round (`task`, `run`, `seq`, `previous`, `started_at`, `messages` with `id`, `actor`, `at`, `recorded` cost, turns and duration, `answer_after_s`, `start_after_s`), `timing` and `cache_ttl` (`rounds` with recorded tokens, `between_5m_1h`, `extra_usd`, `saved_max_usd`). With `--replay`: the batch as written to `followups.json` (also `expected_usd`, `max_usd`, `spent_usd`, `stopped`, `not_run`, `summary` and per round `skipped` and `arms`, each arm with `run_id`, `exit`, `cost_usd`, `tokens`, `turns`, `duration_s`, `head`, `verification`, `reader`, `reader_cost_usd`, `delivered`, `text`) and `artifacts`. |

### Models and experiments

| Command | What it does |
| --- | --- |
| `tiller task model` | Prints, per harness, the default model and the models on offer. |
| `tiller task model <model>` | Sets the default of the harness that offers the model. `none`: each task's config decides. `--harness <name>` names the harness (without it, `none` clears the default of `claude-code`). |
| `tiller task model <id> <model>` | Sets the model of one task, from its next run. Only a model of the harness of the task's config. `default`: no own choice. |
| `tiller task experiment <ids...>` | Marks tasks as experiments, left out of the metrics. `--off` unmarks them. |
| `tiller task attempts <id>` | Tries a task that has not run more than once, side by side: `--models a,b` (one per model) or `--count N`. Needs `factory.attempts.max` above 1. See [Attempts](tasks.md#attempts-try-a-task-more-than-once). |
| `tiller task pick <id>` | This attempt is the one: the other attempts are cancelled and their pull requests closed. |

## Analyze the factory

`tiller analyze` reports on the factory's own runs, so you can judge a change to the factory the same way as the last one. It only reads: it opens the database read-only and never migrates or changes it. Point `--db` at a copy to analyze a database without touching the live one.

### Reading a database of an older tiller

`tiller analyze` does not migrate. On a database from an older tiller it stops with:

```text
/srv/tiller/tiller.db has schema version 11, this tiller reads 22: to leave it as it is, upgrade a copy: copy tiller.db with its tiller.db-wal and tiller.db-shm files (where there are) into a new directory, run `tiller task list` in that directory (it upgrades the copy), then run `tiller analyze --db <that directory>/tiller.db`
```

Every other command opens `tiller.db` of the directory it runs in and upgrades it, so upgrade a copy in a directory of its own. The directory needs nothing else, no `tiller.yaml`:

```sh
mkdir /tmp/tiller-copy
cp tiller.db tiller.db-wal tiller.db-shm /tmp/tiller-copy/   # the -wal and -shm files where there are
(cd /tmp/tiller-copy && tiller task list)                     # upgrades the copy
tiller analyze --db /tmp/tiller-copy/tiller.db
```

The `-wal` file holds writes not yet in `tiller.db`: a copy without it can miss the latest ones. The upgrade keeps the copy as it was next to it (`tiller.db.before-v<N>`). A copy of another name is named `tiller.db` in the new directory, as the message says.

| Section | What it shows |
| --- | --- |
| Spend | Cost and count of write runs, second reader readings, deep reader readings (on a line of their own), preflights and approaches, and their `total`. Below the total, on a line of its own, `reread`: the readings and cost of the [`tiller task review --reread`](#pull-requests-verification-ci) batches started in the period (`--since`), how many batches, and how many of them were interrupted (what they spent up to then counts). It is in no task's cost, not in the `total` or the cost per completed task, and counts toward no budget. A batch belongs to no repository: with `--repo` the line still shows all of them and says `all repositories`. In `--json`: `spend.reread` (`count` readings, `cost_usd`, `batches`, `interrupted`). Below it, once there is a batch of [`tiller task followups --replay`](#follow-up-rounds), a `followups` line likewise: the rounds replayed and what they cost (both arms' agent runs and readings), apart from the tasks' spend; in `--json` `spend.followups` (`count` rounds, `cost_usd`, `batches`, `interrupted`). Cost per completed task (merged or accepted). Delivered tasks and the first-pass rate, as `tiller task metrics` counts them: of the delivered tasks (a pull request, or the last verification passed), those done by one run without a human message after work started. Runs per task that ran. |
| Time | Median and 90th percentile per phase of a round: `waiting` (queued to run started, including the preflight), `agent`, `verification`, `second reader`, `delivery` (to the push or pull request). Also created to completed. |
| What started each run | `first` (the first queueing), `person` (a message, a `/tiller` comment, queued again), `review_round` (the second reader's concerns), `moved_base` (an update from the base branch that conflicts), `ci` (CI failed on the pull request), `auto_queue` (`security.queue: auto`), `retry` (after the model API's rate limit). `review_round`, `moved_base` and `ci` are told by what the queueing entry records as its cause, not by its words; an entry from a release that recorded no cause for an update or a CI failure is told by its text. |
| Second reader | The second reader's readings per verdict, and how often a human message followed one before the task's next run. What its [full and round readings](second-reader.md#reading-only-the-rounds-change) cost apart (count, cost, cost per reading), and the cost of its readings per task with a reading. The deep reader's readings are not counted here. |
| Review loop | From the stored [review loop](review-loop.md) (not from the timeline's text): tasks with a loop, rounds and rounds per task, what its readings and round runs cost per task, the findings it weighed by outcome (`fixed`, `fixed_no_test`, `refused`, `open`, `sent`, `note`), why it stopped (`no_findings`, `max_rounds`, `budget`, `no_change`, `verification_failed`, `reader_failed`), and the human messages after it stopped, in all and per task that stopped. That last figure is the findings a person still adds at the final review: the loop is meant to bring it down. |
| Transcripts | From each write run's `transcript.jsonl`: shell commands by kind (`edit`, `test`, `install`, `lint`, `build`, `git`, `search`, `read`, `other`), tool calls, tool errors, tool calls before the first edit, and tokens. An edit is an edit tool call or a shell command that changes files: `sed -i`, `perl -i`, a redirect or `tee` into a file (not under `/dev` or `/tmp`), Python or Node code that writes a file, `git apply`, `patch`. A transcript line that cannot be read is skipped; the rest of the transcript counts. |

Tasks marked as experiments are left out, as in `tiller task metrics`.

Options of `tiller analyze`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--since <date>` | | Only tasks created on or after this date, e.g. `2026-11-01`; for the `reread` and `followups` lines, batches started on or after it. |
| `--repo <name>` | | Only tasks of this repository (`owner/name`). |
| `--db <file>` | `tiller.db` | The database to read, e.g. a copy. It must be at the schema version of this tiller. A database from an older tiller is refused, with how to [upgrade a copy](#reading-a-database-of-an-older-tiller); one from a newer tiller is refused with `upgrade tiller`. |
| `--artifacts <dir>` | `artifacts` | Where the run transcripts are. |
| `--json` | | Print the report as JSON, a stable shape for scripts. With `--messages`, `messages` holds the number of messages (`count`), of groups (`groups`) and of removed passages (`removed`), the proposals, and `dir`: the groups themselves are in its `messages.json`. |
| `--messages` | | An agent groups the human messages sent after work started by what they ask for, and proposes what belongs in the factory prompt, a skill or a repository setting. Needs `ANTHROPIC_API_KEY`. |
| `--out <dir>` | `<artifacts>/analyze-<time>` | Where `--messages` writes `messages.md` and `messages.json`: next to the `--artifacts` that were read. |

> [!NOTE]
> The proposals of `--messages` are drafts and nothing is changed. Like a skill from `tiller improve`, each one passes the semantic leak guard (a passage that carries one task's answer is removed or generalised; `messages.json` keeps the text from before under `unsanitized`), and goes through the [gate](evals.md#the-gate) before it is adopted.

> [!NOTE]
> SQLite may create the database's `-wal` and `-shm` files next to it while it is read. The database file itself does not change.

## Evals

| Command | What it does |
| --- | --- |
| `tiller benchmark --dataset <name> --config <name>` | Runs a config over a dataset, in parallel, with a hard budget cap. |
| `tiller run --task <id> --config <name> --dataset <name>` | One task, one config: agent in the sandbox, verification, stored. `--dataset <name>` names the dataset; `--keep-workspace` keeps the workspace. |
| `tiller compare <a> <b>` | Paired per-task comparison of two benchmarks. `--split train\|holdout\|all` (default `all`). |
| `tiller gate <baseline> <candidate>` | The eval gate for a skill or config change: evidence as markdown. Exit 2 when the rule says keep. |
| `tiller noise --dataset <name>` | Rerun noise of a dataset from stored benchmarks: what delta a comparison can detect, at what cost. |
| `tiller improve --benchmark <name> --dataset <name> --skill <name>` | Failed train runs → labelled clusters → a proposed learned skill, for review. |
| `tiller config add <file>` | Resolves an agent config and prints its content hash. |
| `tiller skill generate --dataset <name> --at <commit> --name <name>` | An agent writes an onboarding skill from the repository at a commit. |

Options of `tiller benchmark`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--split <split>` | `all` | `train`, `holdout` or `all`. Needs the dataset's `split.yaml`. |
| `--repeats <n>` | `1` | Runs per task. |
| `--concurrency <n>` | `3` | Parallel runs, each about 2 CPUs and 4 GB. |
| `--budget <usd>` | `10` | Stop starting runs once this much is spent. |
| `--name <name>` | | A name for the benchmark. |
| `--only <ids>` | | Comma-separated task ids. |

`--budget` is a plain number above 0 (`5`, `2.5`; not `$5` or `5,5`), `--repeats` and `--concurrency` whole numbers above 0. Anything else is refused before a run starts, as it is for the number options of the other commands here.

Options of `tiller gate`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--split <split>` | `all` | `train`, `holdout` or `all`. |
| `--out <file>` | stdout | Write the evidence to a file. |
| `--reference <benchmark>` | | The config from before any promotion: the candidate must not be below it by more than rerun noise either. |

Options of `tiller noise`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--metric <name>` | `success` | `success`, or a per-run metric of `tiller compare`. |
| `--delta <x>` | `0.05` | The effect to plan for, in units of the metric. `0.05` is five percentage points. |

Options of `tiller improve`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--split <split>` | `train` | Learn only from this split. |
| `--max-words <n>` | `500` | The size limit of the proposed skill. |

Options of `tiller skill generate`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--config <name>` | `default` | The agent and model that write the skill. |
| `--prompt <file>` | `prompts/onboarding.md` | The prompt for writing it. |

See [Evals](evals.md).

## Datasets

| Command | What it does |
| --- | --- |
| `tiller dataset mine <dir> --repo <owner/name>` | Proposes task drafts from merged pull requests that close an issue and change tests. `--since <date>` (merged on or after; default `2026-07-01`), `--limit <n>` (default 300 pull requests scanned). |
| `tiller dataset infer <dir>` | Drafts → tasks: runs the hidden tests at base and fix, derives the tests that must go from failing to passing, keeps the valid ones. `--repeats <n>` (default 2), `--only <id>`. |
| `tiller dataset validate <dir>` | The oracle check per task: hidden tests fail at base, pass at fix. `--task <id>`, `--repeats <n>` (default 2). |
| `tiller dataset split <dir>` | A seeded train and holdout split, written to `split.yaml`. `--holdout <ratio>` (default 0.4), `--seed <n>` (default 1). |
| `tiller dataset audit <dir>` | Curation evidence per task from stored runs, without agent runs. |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done. |
| `1` | An error, or a failed check: `doctor`, `setup`, `audit`, `redteam`, `dataset validate`, `task manifest --check`, a sync or import with errors. |
| `2` | A negative answer that is not an error: `repo add` when the profile does not run, `gate` when the verdict is to keep the baseline. |
