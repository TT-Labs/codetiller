---
title: Concepts
description: The few terms the rest of the docs rely on — task, run, states, workspace, sandbox, verification, manifest.
---

The [architecture diagrams](https://codetiller.ai/architecture) show the parts named here and how a task moves through them.

## Task and run

A **task** is a piece of work: a title, a description, a repository. It comes from a GitHub issue, from Dependabot alerts (`security.sources: [dependabot]`), grouped per package (see [From Dependabot alerts](tasks.md#from-dependabot-alerts)), from code scanning alerts (`security.sources: [code-scanning]`, see [From code scanning alerts](tasks.md#from-code-scanning-alerts)), or from `tiller task create`, and it is identified as `T-1`, `T-2`, and so on.

A **run** is one execution of the agent on a task. A task usually has several: the first attempt, then one for each answer or review comment a human sends back. A task survives its runs. It keeps its workspace, its branch, its pull request and the agent's session, so a follow-up run continues where the last one stopped instead of starting over.

This split is the main idea of the factory. Questions, answers and review are part of the task, not failures of a run.

## Who decides what

- **A human queues every run.** Importing an issue creates a task and stops. `tiller task enqueue`, the button in the UI, or a `/tiller` comment on the task's pull request is the human saying "work on this now".
- **The factory decides whether a change is verified.** The agent saying it is done is the start of verification, not the result.
- **A human merges.** The factory opens draft pull requests and never merges one. The one opt-in exception: with [`security.merge: auto`](configuration-security.md#auto-merge), the factory may turn on GitHub's auto-merge for a dependency bump that passes every rule. GitHub then merges it once the branch protection is satisfied.

Three exceptions to the first rule are opt-in. With [`review.fix: auto`](review-loop.md) the factory sends the readers' findings back to the agent before the pull request opens, within a cap on rounds and cost. With `factory.ci.fix: auto` it may send a failing CI result back to the agent, a limited number of times. See [Pull requests](pull-requests.md#the-repositorys-ci). With [`security.queue: auto`](configuration-security.md#automatic-queueing) for a repository, the factory queues the tasks it made from that repository's Dependabot and code scanning alerts, within daily limits. The first run of a task from an issue is never queued by the factory.

## States of a task

| State | Meaning |
| --- | --- |
| `IMPORTED` | Created, nothing queued. A task that has not run yet also comes back here when the factory queued it by itself and [the day's cost limit](configuration-security.md#automatic-queueing) is spent before its agent starts; the factory queues it again on a later day. |
| `QUEUED` | A human asked for a run (or the factory did, by one of the [opt-in exceptions](#who-decides-what)); the worker will pick it up. A part of a split, or a task whose files overlap with work in flight (not a failed task, nor a parked one, nor one in `REVIEW`, `WAITING_FOR_HUMAN` or `PR_OPEN` without activity for `factory.queue.overlap_stale_days`), waits here for its turn; a run or a preflight cut off by the model API's rate limit also comes back here to wait. |
| `PREFLIGHT` | Read-only work before the first run is in progress: the assessment, or the writing of the [approach](configuration-factory.md#factoryapproach). |
| `RUNNING` | Work on the branch is in progress: the agent is working, the factory is [updating the branch from the base branch](pull-requests.md#when-the-base-branch-moves), or it is [verifying the branch again](cli.md#pull-requests-verification-ci). In all three the task cannot be cancelled until the work ends, and a restart of the worker sets it to `FAILED`. |
| `WAITING_FOR_HUMAN` | A person has to act: the preflight stopped the task, the agent asked a question, an approach waits for approval, a vulnerable package has no allowed version to go to, or the day's cost limit was spent before a further run of a task the factory queued. |
| `REVIEW` | The agent is done but nothing was pushed: there is no GitHub token, or verification failed. A human looks at it locally. |
| `PR_OPEN` | The verified commit is on the pull request. Review happens there. |
| `COMPLETED` | The pull request was merged, or a human completed the task. |
| `FAILED` | The last run or preflight ended in an error or a timeout, or the worker was restarted during it. It can be queued again. |
| `CANCELLED` | The pull request was closed, or a human cancelled the task. |

A run can be queued from `IMPORTED`, `WAITING_FOR_HUMAN`, `REVIEW`, `PR_OPEN` and `FAILED`.

## Preflight

Before a task's first run, a read-only agent looks at the repository and estimates how many files and how many domain concepts the work touches, lists questions that block the work and, for a large task, proposes a split into parts. The factory compares the estimate with its limits and either lets the run start or stops at `WAITING_FOR_HUMAN`. A task is assessed once. See [Tasks](tasks.md#preflight).

## Sandbox

A **sandbox** is a container the factory starts for one job and removes afterwards: an agent run, a dependency install, a test run. On Kubernetes it is a pod. Sandboxes run as a non-root user, without capabilities, and on a network with no route out.

What a sandbox needs to know about a repository is its **profile**: which image to use, how dependencies are installed and where they live, how tests run and report. The profile lives in the repository as `.factory/factory.yaml`. See [Add a repository](repositories.md).

## Workspace

Each task has a persistent **workspace**: a checkout of the repository on the task's branch, `tiller/<id>-<title>` by default (`tiller/t-10-onboarding-propose-a-build-check`; see [`factory.git`](configuration-factory.md#factorygit)), mounted into the agent's container. The factory commits after each run from a git directory the agent cannot reach, and never runs git inside a directory the agent could write to. The agent's own session state is kept next to the workspace, which is how a follow-up run resumes the conversation.

## Gateway and registry proxy

The agent's container can reach exactly one thing: the **model gateway**. The gateway forwards calls to the model API, adds the API key itself, allows only the model the run was started with and stops the run when its budget is spent.

A dependency install runs code the repository chose, so it gets a different single exit: the **registry proxy**, which lets it read from the configured package registries and nothing else. Go modules are read by list: only an install of a repository whose profile has a Go toolchain, and only the modules the task's base commit already names. What an install can still tell a registry is listed under [Dependency installs](trust-boundary.md#dependency-installs).

The agent therefore never resolves a dependency itself. To change one, it edits the manifest (`package.json`, `go.mod`, `pyproject.toml`); the factory then runs the repository's package manager in an install container behind the registry proxy, commits the lockfile it wrote to the task branch, and verifies that commit. See [From Dependabot alerts](tasks.md#from-dependabot-alerts).

Both are described in [Trust boundary](trust-boundary.md).

## Verification and baseline

After the agent says it is done, the factory **verifies** the commit: it exports a clean copy, takes its dependencies from the install container (installed through the registry proxy for the commit's lockfile, which the factory updated if the change touched a manifest), and runs the full test suite and the profile's checks in a fresh container without network.

The **baseline** is the same suite run at the commit the task started from. Only tests that passed at the baseline count, so a test that was already broken is not held against the change — and a test that passed at the baseline and no longer runs is a failure. See [Verification](verification.md).

## Skills and configs

A **skill** is a markdown document with instructions that is put into the agent's context: how this repository is built, what conventions it has. Skills come from the factory, from the repository and from the agent config. See [Skills](skills.md).

An **agent config** names the agent, the model, the skills, the prompt and the limits of a run (turns, time, budget). A task runs with one config; `default` ships as the default. See [Configuration](configuration-models.md#agent-configs).

## Manifest

Every run, preflight, approach and reading writes a `manifest.json`: the repository commits, the factory's version (the one `tiller --version` prints) and commit, the config hash, the model, the limits and where each came from, the image id, the hash of the prompt, each skill with its source and content hash, the hash of the context file and of the [repository map](configuration-factory.md#factoryrepo_map) in it, the human messages the run carried, and the result. `tiller task manifest <runId> --check` tells you whether a run could still be rebuilt from the same inputs.

## Worker

The **worker** is the part of the factory that executes queued runs, imports labelled issues and follows pull requests. One worker runs at a time: inside `tiller ui`, inside `tiller daemon` (the same without the UI), or in the foreground with `tiller task run`.
