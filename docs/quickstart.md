---
title: Quickstart
description: Install the factory from its published images on a Linux server, onboard a repository and take one task to a draft pull request.
---

This page puts codetiller on one Linux server with Docker and takes one task to a draft pull request. The factory and its sandbox come as published images: there is nothing to clone or build. For a cluster, [install it on Kubernetes](install-kubernetes.md) and continue here at [step 5](#5-create-a-task-and-queue-a-run), with [the cluster's form of the commands](#how-commands-are-written-in-these-docs).

The installation takes about 11 minutes, nearly all of it pulling the sandbox image. To try codetiller on a laptop, or to change its code, [run it from a clone](install-docker.md#run-from-a-clone).

## Before you start

- A Linux server (x86_64 or arm64) with Docker and `docker compose` v2, and a user who may use Docker. Give the factory a machine of its own: its container holds the Docker socket, which is equal to root on that host. See [What the machine is trusted with](install-docker.md#what-the-machine-is-trusted-with).
- An Anthropic API key, or a Claude subscription token from `claude setup-token`. A subscription token works for your own use only; a factory a team uses runs on an API key. Use a dedicated API key with a spend limit: agent runs cost money.
- A GitHub token for the repositories you want the factory to work on: a fine-grained personal access token limited to those repositories with `Contents: read and write`, `Pull requests: read and write` and `Issues: read`. Add `Checks: read`, `Commit statuses: read` and `Actions: read` if the factory should follow the repository's CI.

> [!WARNING]
> **Use a repository you can experiment on**
>
> The factory pushes branches and opens draft pull requests. Start with a test repository, not one where a stray pull request is a problem.

## 1. Install

On the server:

```bash
mkdir tiller && cd tiller
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/install.sh
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/compose.yaml
sh install.sh
```

The script pulls the images, starts the factory and runs `tiller doctor`. One failed check is expected now, `model key`: that is the next step. The factory keeps everything it owns in `/var/lib/tiller`. Another directory, port or address: [settings of the script](install-docker.md#install).

Stay in this directory. The commands below are run in it.

## 2. Add the credentials

The script created `/var/lib/tiller/.env`, readable by the factory's user only. Open it with `sudo` and fill in the two empty entries:

```bash
ANTHROPIC_API_KEY=...
TILLER_GITHUB_TOKEN=...
```

With a subscription token, put `CLAUDE_CODE_OAUTH_TOKEN=...` in place of `ANTHROPIC_API_KEY`; `tiller doctor` then reports it as a subscription token, for your own use only. These stay with the factory. The agent never receives either of them: see [Trust boundary](trust-boundary.md).

For a team, a [GitHub App](install-docker.md#with-a-github-app-recommended) is better than a personal token: the factory then acts as its own bot.

Restart the factory so it reads the file, and check the installation:

```bash
docker compose restart
docker compose exec tiller tiller doctor
```

`doctor` measures what a task needs, and must end with `ready`. A check that fails says what to do about it.

## 3. Onboard a repository

```bash
docker compose exec tiller tiller repo add acme/shop
```

Onboarding looks at the repository, proposes how to install its dependencies and run its tests, and then proves the proposal by running it: one install and every test suite twice (a test whose outcome differs is recorded as unstable; `--single-baseline` runs each once), at the default branch. It prints a `.factory/factory.yaml` for you to commit to the repository. Until that file is merged the factory uses its own copy, so you can go on right away. Details: [Add a repository](repositories.md).

The command exits with code 2 when the proposed profile does not run.

## 4. Open the UI

The factory has been running since step 1: the API, the web UI and the worker that executes queued runs. Print the link to the UI:

```bash
docker compose logs tiller | grep 'tiller ui'
```

```text
tiller ui → http://127.0.0.1:4317/#token=…
```

The port is published on the server's `127.0.0.1` only. From your own machine, forward it over SSH, then open the link:

```bash
ssh -L 4317:127.0.0.1:4317 you@your-server
```

Keep the local port at 4317: the server refuses requests for an address it was not told about. The link carries the API token once, after the `#`; the page keeps it and removes it from the address. Treat the link like a password. To give a team access, see [Access for a team](install-docker.md#access-for-a-team).

## 5. Create a task and queue a run

On the server, in the directory of `compose.yaml`:

```bash
docker compose exec tiller tiller task create --repo acme/shop \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
docker compose exec tiller tiller task enqueue T-1   # the ID that `task create` printed
```

Use the ID `task create` prints. It is `T-1` only when the factory has no other tasks: the repository's issues that carry the factory's label are imported as tasks too.

Creating a task starts nothing. `enqueue` is the human decision to spend money on a run. You can do both from the UI as well.

What happens next, visible on the task's page:

1. **Preflight.** A read-only agent estimates the files and concepts the work touches. Too large or unclear: the task stops at `WAITING_FOR_HUMAN` with the report.
2. **Run.** The agent works in a container on the task's workspace and ends with a summary or with questions.
3. **Verification.** The factory runs the tests and checks on a clean copy of the commit.
4. **Draft pull request.** A verified branch is pushed and a draft pull request is opened. The task is now `PR_OPEN`.

## 6. Review

Review the pull request as you would any other. To send the agent back to work, write a comment that starts with `/tiller`:

```text
/tiller the 400 response should use the shared error format in src/errors.ts
```

The factory queues a run with that text, the agent continues its session, the factory verifies again and pushes to the same pull request. Merging the pull request completes the task. More: [Pull requests](pull-requests.md).

## How commands are written in these docs

The rest of the docs write `tiller …`. How that is typed depends on the installation:

| Installation | Command |
| --- | --- |
| Docker on a server | `docker compose exec tiller tiller …`, in the directory of `compose.yaml`. A [build from source](install-docker.md#build-from-source) adds `-f deploy/compose.yaml`. |
| Kubernetes | `kubectl -n tiller exec deploy/tiller -- tiller …` |
| From a clone | `pnpm tiller …` |
