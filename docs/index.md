---
title: Introduction
description: codetiller runs coding agents the way CI runs builds — in sandboxes, with every change verified before a human sees a pull request.
---

codetiller is an open-source, self-hosted software factory for work done by AI coding agents: CI/CD for the code an agent writes. It sits between your issue tracker and the agent, and treats the agent as an untrusted worker: the agent gets a sandbox, a task and a model, and nothing else. The factory holds the credentials, checks the result and opens the pull request.

```text
issue → preflight → queue → sandbox + workspace → agent
      → verification → draft PR → human review → agent resumes on feedback → merge (human)
```

## What it does

- **Takes tasks from GitHub issues** (a label marks an issue for the factory), from Dependabot alerts (`security.sources: [dependabot]`), grouped per package (see [From Dependabot alerts](tasks.md#from-dependabot-alerts)), from code scanning alerts (`security.sources: [code-scanning]`), or from the dashboard, the command line or an [MCP client](mcp.md).
- **Assesses a task before any code is written.** A read-only agent estimates the size of the work and lists blocking questions. Work that is too large or unclear stops and asks a human.
- **Runs the agent in a container with no credentials and no route to the internet.** Its only way out is a gateway that forwards calls to the model API and enforces the model and the budget of the run.
- **Verifies the result itself.** The full test suite and the repository's checks run on a clean copy of the commit, in a fresh container without network. A test that passed before the change and no longer runs fails verification.
- **Reads the change before a person does** (opt-in). A second reader reviews the verified change; paths that guard something get an adversarial deep reading, which may prove a finding with a test. With `review.fix: auto`, findings with a failing case go back to the agent before the pull request opens. See [Second reader](second-reader.md) and [Review loop](review-loop.md).
- **Opens a draft pull request** for a verified change and continues the same agent session when a reviewer answers with a `/tiller` comment.
- **Records what every run was made of**: commits, model, prompt, skills, image, cost. Runs are data you can compare.
- **Can be driven by another agent.** `tiller mcp` is an MCP server: an agent you already work with (Claude Code, Claude Desktop, a supervisor) creates tasks as tracker issues, queues them and reads results through the factory's API, under its own daily limit and with write tools off by default. A shipped skill gives that agent the factory's context. See [Drive it from another agent](mcp.md).
- **Measures changes to the factory itself.** A new skill or agent configuration is compared against the current one on a benchmark, with rerun noise taken into account, before it is enabled.

## What stays with humans

A human queues a run, or an agent over [MCP](mcp.md) when you allow it writes. A human merges: no MCP tool merges, accepts removed tests or chooses a model. Importing an issue never starts work, and a comment on a pull request reaches the agent only when it comes from someone who may push to the repository.

Two exceptions are opt-in per repository, for tasks made from security alerts only. With [`security.queue: auto`](configuration-security.md#automatic-queueing) the factory queues them itself, within daily limits. With [`security.merge: auto`](configuration-security.md#auto-merge) it may turn on GitHub's auto-merge for a dependency bump that passes every rule; GitHub then merges it once the branch protection is satisfied. The factory never calls merge itself, and a human on the pull request switches auto-merge off.

## What you need

| | |
| --- | --- |
| Where it runs | One Linux machine with Docker, or a Kubernetes cluster. A laptop with Docker for trying it. |
| Agent | Claude Code, with an Anthropic API key (or, for your own use, a Claude subscription token). OpenCode, on a model you run yourself (Ollama, llama.cpp) through the model gateway, on Docker only. |
| Code host | GitHub. |
| Repositories | JavaScript and TypeScript (npm, pnpm, yarn, bun; vitest, jest, `node --test`), Go modules, Python (uv, pip; pytest). Several of them in one repository work. |
| License | Apache-2.0. The source is at [github.com/TT-Labs/codetiller](https://github.com/TT-Labs/codetiller). |

## Status

codetiller is early. The path from a task to a verified draft pull request works end to end on Docker and on Kubernetes. [Status](status.md) lists what works today and what is not built yet: there are no roles, the GitHub App is set up by hand, tests that need a service are not covered, and Claude Code is the only agent for hosted models.

## Where to start

- [Quickstart](quickstart.md): run the factory from a clone on your machine and take one task to a pull request.
- [Concepts](concepts.md): tasks, runs, states and who decides what.
- [Architecture](https://codetiller.ai/architecture): diagrams of the parts of the factory, the pipeline a task goes through and its states.
- [Install on a Linux server](install-docker.md) or [on Kubernetes](install-kubernetes.md) for a team.
- [Trust boundary](trust-boundary.md): what an agent can and cannot reach, and how to measure it on your own host.
