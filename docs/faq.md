---
title: FAQ
description: Short answers about what codetiller is, what it needs, what it costs, how it keeps agents away from your credentials, and what it does not do yet.
faq: true
---

## What is codetiller?

codetiller is an open-source, self-hosted software factory: CI/CD for work done by AI coding agents. It takes a task from a GitHub issue, runs a coding agent on it in a sandbox that holds none of your credentials, verifies the result in a fresh container and opens a draft pull request. A human decides what runs and what merges, except where you let the factory queue and auto-merge fixes of security alerts.

## How is it different from running a coding agent myself?

An agent in your terminal works with your credentials, on your network, and decides by itself when it is done. In codetiller the agent is an untrusted worker: it gets a container without credentials and without a route to the internet, and the factory decides whether the change is verified by running the repository's tests on a clean copy of the commit. See [How codetiller compares](comparison.md).

## Which coding agents does it run?

Claude Code, with an Anthropic API key (or, for your own use, a Claude subscription token), for Anthropic models. The agent sits behind an adapter and transcripts are stored in a harness-neutral form. Codex has a shipped config, but its adapter refuses to run. Local models run on OpenCode through the model gateway (see [the opencode harness](configuration-models.md#the-opencode-harness)).

## Which languages and repositories work?

JavaScript and TypeScript (npm, pnpm, yarn, bun; vitest, jest, `node --test`), Go modules and Python (uv, pip; pytest), also several of them in one repository. Tests that need a service such as a database, private package registries and JVM projects are not covered yet. See [Add a repository](repositories.md).

## Where does it run?

On one Linux machine with Docker, or in one namespace of a Kubernetes cluster. A laptop with Docker is enough to try it. Nothing is hosted for you: the factory, its database and the code stay on your infrastructure. See [Install on a Linux server](install-docker.md) and [Install on Kubernetes](install-kubernetes.md).

## Where does my code go?

Nowhere new. Code reaches the model API through the gateway, as it does when an engineer uses the agent, or a [local model server](trust-boundary.md#a-local-model-server) you run, and no other host. The agent's container has no other route out. The factory itself has no telemetry and no account: see [What it sends out](status.md#what-it-sends-out).

## Can the agent read my API key or GitHub token?

No. The model API key lives only in the model gateway, which adds it to the calls it forwards. The GitHub credential (the app's key, or a token) stays in the factory, which pushes branches and opens pull requests itself. `tiller audit` probes this from inside the containers on your own host. See [Trust boundary](trust-boundary.md).

## How does it know a change is correct?

It does not claim that; it verifies what can be measured. The full test suite and the repository's checks run on a clean export of the commit, in a fresh container without network, and are compared with the same suite at the task's base commit. A test that passed before and no longer runs fails verification, so deleting a test does not pass. The diff is still what a human reviews. See [Verification](verification.md).

## Does it merge pull requests?

No. It opens draft pull requests, and queuing a run and merging are human actions. Two exceptions are opt-in per repository, for tasks made from security alerts: with `security.queue: auto` the factory queues them within daily limits, and with `security.merge: auto` it may turn on GitHub's auto-merge for a dependency bump that passes every rule. GitHub then merges once the branch protection is satisfied; the factory never calls merge itself. Follow-up runs on a task you queued can be switched on too, within limits: for failed CI ([`ci.fix: auto`](configuration-factory.md#factoryci)) and for review findings (`review.fix: auto`). See [Automatic queueing](configuration-security.md#automatic-queueing) and [Auto-merge](configuration-security.md#auto-merge).

## How do I give the agent feedback?

Comment on the task's pull request with a line that starts with `/tiller`, followed by the instructions. The same agent session continues with your message. Only comments from people who may push to the repository reach the agent. See [Pull requests](pull-requests.md).

## What does a run cost?

What the model API charges for it, capped by the budget of the run (`budget_usd` in the agent config, 5 USD by default). `factory.model_limits.<model>.budget_usd` in `tiller.yaml` overrides it for runs on that model. The gateway counts the spend from the API's answers and stops the run at the budget. A run on a [local model](configuration-models.md#factorylocal_models) costs nothing per token. codetiller itself is free. See [Agent configs](configuration-models.md#agent-configs) and [Recommended settings](configuration-models.md#recommended-settings).

## What happens when a task is too large or unclear?

Before the first run, a read-only agent estimates how many files and concepts the work touches and lists blocking questions. Over the limits, the task stops and waits for a human, who can answer, accept the agent's recommendations with one button, split it into the proposed parts, or run it as one task. The factory's `tiller.yaml` can let recommended answers through without a human (`accept_recommendations`), for all repositories or for one project; a repository's own `.factory/factory.yaml` cannot. A task over the size limits still stops. See [Tasks](tasks.md#preflight) and [Answering with the recommendations by setting](tasks.md#answering-with-the-recommendations-by-setting).

## Can it try a task with several models?

Yes, side by side: `tiller task attempts T-1 --models claude-opus-5-5,claude-sonnet-5-5` turns a task that has not run into attempts of its own, each with a branch, a verification and a draft pull request. You compare them and keep one with `tiller task pick`. It is off until `factory.attempts.max` in `tiller.yaml` allows it. See [Attempts](tasks.md#attempts-try-a-task-more-than-once).

## What does it need from GitHub?

A fine-grained personal access token limited to the repositories you add: `Contents` read and write, `Pull requests` read and write, `Issues` read, read access to checks if the factory should follow the repository's CI, and `Dependabot alerts` or `Code scanning alerts` read, needed only for a repository that takes work from those alerts. Or a [GitHub App](configuration-server.md#github-app) so the factory acts under its own identity. `Issues` write is needed as well if an [MCP client](mcp.md) creates tasks as issues. `tiller doctor` says what is missing, per repository.

## How do I improve how the agent works?

With skills: instructions the agent reads before it works, from the factory, the repository (`.factory/skills/`) or the agent config. A change to a skill or a config is compared against the current one on a benchmark of real past changes, with rerun noise taken into account, before it is enabled. See [Skills](skills.md) and [Evals](evals.md).

## Is it production-ready?

It is early. The path from a task to a verified draft pull request works end to end on Docker and on Kubernetes. Sign-in works only through an authenticating proxy and there are no roles yet, Claude Code is the only agent for hosted models, and OpenCode runs local models only; [Status](status.md) lists what works and what is not built yet.

## How is it licensed?

Apache-2.0. The source is at [github.com/TT-Labs/codetiller](https://github.com/TT-Labs/codetiller); you run it yourself and pay only your model provider.
