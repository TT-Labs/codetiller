---
title: Status
description: What codetiller does today and what is not built yet, in two lists a team can read before adopting it. Kept in step with every release.
---

codetiller is young. The path from a task to a verified draft pull request is tested end to end on Docker and on Kubernetes; the second list is what a team should know before adopting it. Both lists change with every release.

## Works today

**From a task to a pull request**

- A task from issue to draft pull request, with Claude Code, or with OpenCode on a model you run yourself (Ollama, llama.cpp) through the model gateway. Local models run on a Docker host only, and the gateway still needs `ANTHROPIC_API_KEY` to start. See [Tasks](tasks.md).
- GitHub: issue intake, review comments, following the repository's CI. See [Pull requests](pull-requests.md).
- The factory as its own GitHub App: pull requests, comments and commits by its bot.
- An integration branch per repository: tasks start from it and their pull requests target it.
- Several attempts at one task side by side, on different models; a human picks one.
- A queue that holds a task whose files overlap work in flight, and preflight questions answered in one action.
- A model API rate limit holds runs back and queues them again, up to five times, instead of failing the task at once.
- An approach a person approves before the first run, for the paths of a repository where a wrong approach is expensive to undo (opt-in: [`factory.approach`](configuration.md#factoryapproach)).
- Follow-up rounds that resume the agent's session or start a fresh one ([`factory.followup`](configuration.md#factoryfollowup)), and `tiller task followups --replay` to compare the two on rounds you recorded.
- A short map of the repository in the agent's context file (opt-in: [`factory.repo_map`](configuration.md#factoryrepo_map)).

**Security work**

- Dependabot alerts (one task per package) and code scanning alerts (one per alert) as task sources; queued automatically if a repository opts in, within daily count and cost limits. See [From Dependabot alerts](tasks.md#from-dependabot-alerts).
- Lockfiles written by the factory through the registry proxy, after the agent edits a manifest.
- For npm the target version is picked from registry facts; for npm, Go and pip the resolved version is checked after the lockfile step (not vulnerable; for npm, not newly deprecated).
- Opt-in [auto-merge](configuration.md#auto-merge) for a dependency bump that passes every rule: the factory turns on GitHub's auto-merge, never merges itself, and a human on the pull request switches it off.
- Go modules reach an install by list: the modules the base commit names, plus the alerted one. See [Trust boundary](trust-boundary.md).

**Verification and review**

- The full suite, type check, lint and build on a clean export in a fresh, offline container, compared with the base commit. See [Verification](verification.md).
- Tests known to be unstable on the default branch: found at onboarding and reported apart in verification.
- Review before a person looks (opt-in): a second reader, a deep reader for paths that guard something, findings proven by a test the factory runs, and a [review loop](verification.md#the-review-loop-before-the-pull-request) capped by rounds and budget.
- A change to what decides the checks is named in the verdict and the suite runs once more with it put back: test, lint and runner configuration, install settings, agent configuration. See [Verification](verification.md).

**Running it**

- JS/TS, Go and Python repositories, onboarded with one command. See [Repositories](repositories.md).
- Docker on Linux, and Kubernetes on one node.
- Sign-in through your identity provider, with an authenticating proxy in front (oauth2-proxy, Cloudflare Access): actions recorded per person.
- Per-model limits (`factory.model_limits`): task size, turns, time and budget.
- A network of its own for every run and every install on Docker, and limits on what a container may write: its workspace (`factory.workspace_gb`) and its own filesystem (`factory.container_gb`). `tiller audit` measures the boundary on your host, including that one run cannot reach another. `tiller redteam` goes further and plays a hostile agent against the gateway, the registry proxy and what the host reads.
- Budgets that survive a restart of the gateway's container: the gateway writes down what each run spent, and a call that was in flight is charged in full. See [A restart of the gateway](trust-boundary.md#a-restart-of-the-gateway).
- One worker per working directory, and dependency volumes of single changes removed after some days without use.
- Releases built only from a commit of `main` that CI passed and that installed on a clean host; images with a build provenance attestation, release files with checksums. Security advisories are published with the release that fixes them.
- Dashboard: tasks, timelines, transcripts, diffs, metrics.
- `tiller analyze`: the factory's own runs as a report (spend, rounds, what started each run).
- Another agent as the operator: `tiller mcp` (stdio) with read tools, and write tools (create as tracker issues, queue, answer, cancel) when `server.mcp` allows them, within a daily write limit; plus a skill with the factory's context. See [Drive it from another agent](mcp.md).
- Benchmarks, paired comparison and the eval gate. See [Evals](evals.md).

## Not built yet

- Roles: everyone signed in may do what the API token allows.
- MCP over HTTP, and tokens with a role of their own for an MCP client: `tiller mcp` runs over stdio with the API token.
- Creating the GitHub App from the CLI, and webhooks (the app is set up by hand, and the factory polls).
- Other agents on hosted models: Codex is in the sandbox image, but its adapter refuses to run; OpenCode runs local models only.
- A Helm chart.
- Runs spread over several cluster nodes.
- Services for tests (databases), private registries, JVM.
- Skills shared across an organization.

Most pages of these docs end with a Limits section for their own area. The open work is in the [issues on GitHub](https://github.com/TT-Labs/codetiller/issues).

## What it sends out

Nothing to us. There is no telemetry, no account and no control plane elsewhere: the factory talks to the model API (or a model server you run), to GitHub, and to the package and image registries it installs from, and to no other host. Model usage is billed by your provider, on your key, capped per run.
