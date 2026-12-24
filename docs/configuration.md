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

Every key is optional. An example with the defaults. `model_limits`, `models`, `projects` and `repos` are filled in to show their form; their default is empty:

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

  # models a human may choose in the UI or with `tiller task model`, per harness. Default: none.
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

A key that is no setting, at the top level or directly under `factory`, is an error that names it and, when one is close, the key it was probably meant to be: `tiller.yaml: unknown key factory.reviw (did you mean factory.review?)`. So is YAML that does not parse. Every command that reads the file stops there, `tiller ui`, `tiller daemon` and `tiller doctor` included, with exit code 1 and nothing started. Check a file you edited with `tiller doctor` before you restart the factory. It does not check the values of `prices` and `factory.run_volume_days`, nor on Docker those of `factory.workspace_gb` and `factory.container_gb`: a broken one stops `tiller ui` and `tiller daemon` at their start.

Top-level keys that start with `x-` are yours, for example to hold a value that YAML anchors point to. The file is read before the database is opened, so a refused file leaves the database as it was.

Four keys of the first example file are ignored too: `paths`, `env`, `concurrency` and `defaults`. Nothing ever read them, so the factory only warns, and you can remove them. For `concurrency`, set `factory.max_concurrent`.

## Where each setting is described

| Page | Settings |
| --- | --- |
| [Factory settings](configuration-factory.md) | [`factory.max_concurrent`](configuration-factory.md#factorymax_concurrent), [`factory.run_volume_days`](configuration-factory.md#factoryrun_volume_days), [`factory.workspace_gb`](configuration-factory.md#factoryworkspace_gb), [`factory.container_gb`](configuration-factory.md#factorycontainer_gb), [`factory.preflight`](configuration-factory.md#factorypreflight), [`factory.approach`](configuration-factory.md#factoryapproach), [`factory.skills`](configuration-factory.md#factoryskills), [`factory.repo_map`](configuration-factory.md#factoryrepo_map), [`factory.attempts`](configuration-factory.md#factoryattempts), [`factory.git`](configuration-factory.md#factorygit), [`factory.ci`](configuration-factory.md#factoryci), [`factory.queue`](configuration-factory.md#factoryqueue), [`factory.followup`](configuration-factory.md#factoryfollowup), [`factory.projects`](configuration-factory.md#factoryprojects), [`factory.repos`](configuration-factory.md#factoryrepos), [`base`](configuration-factory.md#base), [`review`](configuration-factory.md#review), [`queue`](configuration-factory.md#queue), [`approach`](configuration-factory.md#approach) |
| [Review settings](configuration-review.md) | [`factory.review`](configuration-review.md#factoryreview) |
| [Security work settings](configuration-security.md) | [`security`](configuration-security.md#security), [Merge decision](configuration-security.md#merge-decision), [Auto-merge](configuration-security.md#auto-merge), [Automatic queueing](configuration-security.md#automatic-queueing) |
| [Models and agent configs](configuration-models.md) | [`factory.models`](configuration-models.md#factorymodels), [`factory.model_limits`](configuration-models.md#factorymodel_limits), [`factory.local_models`](configuration-models.md#factorylocal_models), [`prices`](configuration-models.md#prices), [Agent configs](configuration-models.md#agent-configs), [Recommended settings](configuration-models.md#recommended-settings) |
| [Server and environment](configuration-server.md) | [`server.auth.proxy`](configuration-server.md#serverauthproxy), [`server.mcp`](configuration-server.md#servermcp), [Environment variables](configuration-server.md#environment-variables), [Secrets](configuration-server.md#secrets), [GitHub App](configuration-server.md#github-app), [Where things run](configuration-server.md#where-things-run), [Debugging only](configuration-server.md#debugging-only) |

## Limits

- Settings are files and environment variables. The UI's settings page covers the default model of each harness; the rest is edited on disk and read at start.
- One hosted model provider: the Anthropic API. Local models run on the `opencode` harness through the gateway's local route only, from a [local model server](configuration-models.md#factorylocal_models) with an OpenAI-compatible API (Docker hosts only, and still with an `ANTHROPIC_API_KEY`).
- The `opencode` harness has no turn limit: `limits.max_turns` is not enforced there.
- The `codex` harness has a shipped config and a list in `factory.models` and is not runnable yet: no adapter, no runs on the gateway's OpenAI route, no Codex prices.
