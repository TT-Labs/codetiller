---
title: Quickstart
description: Install the factory on a server, in a Kubernetes cluster or on your own computer, onboard a repository and take one task to a draft pull request.
---

This page installs codetiller, onboards one repository and takes one task to a draft pull request. On a server and in a cluster the factory and its sandbox come as published images: there is nothing to clone or build. On your own computer it runs from a clone, for trying it out or for working on its code.

## Before you start

- A model. Usually that is an Anthropic API key, or a Claude subscription token from `claude setup-token`. A subscription token works for your own use only; a factory a team uses runs on an API key. It goes into `CLAUDE_CODE_OAUTH_TOKEN` in place of `ANTHROPIC_API_KEY`; the Kubernetes manifests take an API key only. Use a dedicated API key with a spend limit: agent runs cost money. For OpenAI models use `OPENAI_API_KEY` in place of it, or beside it ([Model providers](model-providers.md)). To run on a model you host yourself, leave both empty and follow [Local models](local-models.md) after the install.
- A GitHub token for the repositories you want the factory to work on: a fine-grained personal access token limited to those repositories with `Contents: read and write`, `Pull requests: read and write` and `Issues: read`. Add `Checks: read`, `Commit statuses: read` and `Actions: read` if the factory should follow the repository's CI.

Both stay with the factory. The agent never receives either of them: see [Trust boundary](trust-boundary.md).

> [!WARNING]
> **Use a repository you can experiment on**
>
> The factory pushes branches and opens draft pull requests. Start with a test repository, not one where a stray pull request is a problem.

## 1. Install

<!-- tabs -->

### Docker

For a server: you need a Linux machine (x86_64 or arm64) with Docker, `docker compose` v2 and 25 GB of free disk, and a user who may use Docker and `sudo`. Give the factory a machine of its own: its container holds the Docker socket, which is [equal to root on that host](install-docker.md#what-the-machine-is-trusted-with).

```bash
mkdir tiller && cd tiller
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/install.sh
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/compose.yaml
sh install.sh
```

The script pulls the images, starts the factory and runs `tiller doctor`. It takes about 11 minutes, nearly all of it pulling the sandbox image. `doctor` now reports a missing `model key` and `forge`, the credential for GitHub: open `/var/lib/tiller/.env` with `sudo` and fill in a model key and the GitHub token.

```bash
ANTHROPIC_API_KEY=...
TILLER_GITHUB_TOKEN=...
```

Restart the factory so it reads the file, check it, and print the link to the UI:

```bash
docker compose restart
docker compose exec tiller tiller doctor          # must end with `ready`
docker compose logs tiller | grep 'tiller ui'     # the link with the API token
```

The UI is published on the server's `127.0.0.1` only. Forward its port from your own machine, then open the link:

```bash
ssh -L 4317:127.0.0.1:4317 you@your-server
```

Keep the port the same on both sides: the server refuses requests for an address it was not told about.

Settings of the script, a GitHub App in place of the token, access for a team, upgrades: [Install on a Linux server](install-docker.md).

### Kubernetes

You need a cluster whose network plugin enforces NetworkPolicy (Calico, Cilium and k3s do, plain flannel does not), a storage class for a 50 Gi `ReadWriteOnce` volume, and `kubectl` with rights to create a namespace, a Role and NetworkPolicies.

```bash
curl -fsSL https://github.com/TT-Labs/codetiller/releases/latest/download/kubernetes.tar.gz | tar xz
kubectl apply -f kubernetes/namespace.yaml
kubectl -n tiller create secret generic tiller-secrets \
  --from-literal=ANTHROPIC_API_KEY=... \
  --from-literal=TILLER_GITHUB_TOKEN=... \
  --from-literal=TILLER_GATEWAY_ADMIN_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=TILLER_REGISTRY_ADMIN_TOKEN="$(openssl rand -hex 32)"
kubectl apply -k kubernetes
kubectl -n tiller wait --for=condition=Available deploy --all --timeout=10m
kubectl -n tiller exec deploy/tiller -- tiller doctor     # must end with `ready`
```

The first `tiller doctor` waits until a node has pulled the sandbox image, ten minutes or more on a slow connection. If it fails with `the cluster is still pulling`, run it again a few minutes later. Then print the link to the UI, forward its port and open the link:

```bash
kubectl -n tiller logs deploy/tiller | grep 'tiller ui'   # the link with the API token
kubectl -n tiller port-forward svc/tiller 4317:4317
```

Keep the local port at 4317: the server refuses requests for an address it was not told about.

A registry of your own, a GitHub App in place of the token, an ingress, how the namespace is locked down: [Install on Kubernetes](install-kubernetes.md).

### Local computer

For trying it out, or for working on its code: you need Node.js 22 or newer, pnpm, git and Docker, running. On macOS a Docker VM such as Docker Desktop or Colima works. The factory runs as a process on your machine; only the sandboxes are containers.

```bash
git clone https://github.com/TT-Labs/codetiller && cd codetiller
pnpm install
pnpm build
```

The clone is also the working directory: the database, run transcripts, repositories and task workspaces live in it, ignored by git. Create a file named `.env` in it, ignored by git too, and make it readable by you only (`chmod 600 .env`):

```bash
ANTHROPIC_API_KEY=...
TILLER_GITHUB_TOKEN=...
```

```bash
pnpm tiller setup     # builds the sandbox image, then runs doctor: must end with `ready`
pnpm tiller ui        # the API, the UI and the worker; prints the link; leave it running
```

`setup` builds the sandbox image from `images/base` when it is missing. It is a few gigabytes and takes most of the time: on a laptop with 4 CPUs and 8 GB for Docker, expect about 16 minutes to the first draft pull request.

When the check `workspaces` fails: on macOS the Docker VM has to share the clone with your machine, which Docker Desktop and Colima do for directories under your home. On Linux the sandboxes write as uid 1000, so the factory has to run as that user.

<!-- /tabs -->

## 2. Onboard a repository and queue a task

<!-- tabs -->

### Docker

On the server, in the directory of `compose.yaml`:

```bash
docker compose exec tiller tiller repo add acme/shop
docker compose exec tiller tiller task create --repo acme/shop \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
docker compose exec tiller tiller task enqueue T-1   # the ID that `task create` printed
```

### Kubernetes

In a second terminal, while the port-forward runs:

```bash
kubectl -n tiller exec deploy/tiller -- tiller repo add acme/shop
kubectl -n tiller exec deploy/tiller -- tiller task create --repo acme/shop \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
kubectl -n tiller exec deploy/tiller -- tiller task enqueue T-1   # the ID that `task create` printed
```

### Local computer

In a second terminal, in the clone:

```bash
pnpm tiller repo add acme/shop
pnpm tiller task create --repo acme/shop \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
pnpm tiller task enqueue T-1   # the ID that `task create` printed
```

<!-- /tabs -->

**`repo add`** looks at the repository, proposes how to install its dependencies and run its tests, and then proves the proposal by running it: one install and every test suite twice (a test whose outcome differs is recorded as unstable; `--single-baseline` runs each once), at the default branch. It prints a `.factory/factory.yaml` for you to commit to the repository. Until that file is merged the factory uses its own copy, so you can go on right away. Details: [Add a repository](repositories.md).

It exits with code 2 when the proposed profile does not run.

**`task create`** starts nothing. It prints the ID of the task, which is `T-1` only when the factory has no other tasks: the repository's issues that carry the factory's label are imported as tasks too.

**`task enqueue`** is the human decision to spend money on a run. You can create and queue a task in the UI as well.

What happens next, visible on the task's page:

1. **Preflight.** A read-only agent estimates the files and concepts the work touches. Too large or unclear: the task stops at `WAITING_FOR_HUMAN` with the report.
2. **Run.** The agent works in a container on the task's workspace and ends with a summary or with questions.
3. **Verification.** The factory runs the tests and checks on a clean copy of the commit.
4. **Draft pull request.** A verified branch is pushed and a draft pull request is opened. The task is now `PR_OPEN`.

## 3. Review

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
| Local computer, from a clone | `pnpm tiller …` |
