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

  # read-only assessment before a task's first run
  preflight: { enabled: true, max_files: 10, max_concepts: 3, tolerance: 0.2 }

  # factory skills every task gets, as name@N. Empty until one has passed the eval gate.
  skills: []

  # second reader of every verified change. Off unless enabled here.
  review: { enabled: false, fix: off, max_rounds: 1 }

  # attempts one task may have side by side (`tiller task attempts`); 1 = off
  attempts: { max: 1 }

  # how branches, commits and pull requests are named
  git: { branch: "tiller/{id}-{slug}", commit: "{subject}", pr_title: "{title}", author: TLR }

  # the repository's CI on a task's pull request: ask | auto | off
  ci: { fix: ask, max_attempts: 2 }

  # models a human may choose in the UI or with `tiller task model`, per harness
  models:
    claude-code: [claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5]

  # repositories whose sandbox profile lives in this working directory
  projects:
    - repo: acme/shop
      profile: shop          # datasets/shop/profile.yaml
      config: default     # configs/default.yaml
      label: tiller          # issues with this label are imported
      preflight: { max_files: 20 }

  # what the factory may do on a repository of its own accord; all off without an entry
  repos:
    acme/shop:
      security: { sources: [], queue: manual, merge: manual, merge_only: [] }

# USD per 1M tokens, per model id
prices: {}
```

### factory.max_concurrent

How many tasks the factory runs at once, a positive integer. Default `2`. Each run is a sandbox with its own agent session, so the right number depends on the host's CPUs and memory and on the model API's rate limits. A small host or a Claude subscription token may need `1`; a strong host can take more. Any other value is an error when `tiller.yaml` is read. `tiller doctor` shows the value in use.

### factory.preflight

The limits of the [preflight](tasks.md#preflight). `tolerance` is the share of a limit an estimate may exceed and still pass: with `0.2`, a limit of 10 files tolerates 12. A repository can override the limits in its own `.factory/factory.yaml`, which wins over everything here.

### factory.skills

Factory [skills](skills.md) every task receives, before the repository's own and the config's. Each entry is `<name>@<N>` for the file `skills/<name>/v<N>.md` in the working directory.

### factory.review

Turns on the [second reader](verification.md#second-reader): after a change passes verification, a read-only agent reads it against the task and reports what tests cannot say. It costs one more agent call per verified change.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Run the second reader. |
| `model` | the task's model | The model the reader reads with. It must have a price. |
| `fix` | `off` | `off`: advisory. `auto`: its concerns go back to the agent before the pull request opens. See [A review round before the pull request](verification.md#a-review-round-before-the-pull-request). |
| `max_rounds` | `1` | With `fix: auto`, how many review rounds may run before the pull request opens. |

A repository overrides any of these in `review:` of its own `.factory/factory.yaml`.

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

What happens when the repository's CI fails on a task's pull request. `ask`: a human sends the failure to the agent. `auto`: the factory does, at most `max_attempts` times per task. `off`: CI is not read. See [Pull requests](pull-requests.md#the-repositorys-ci).

### factory.models

The models a human may choose as the default or for one task, listed per harness. A task offers only the models of the harness its [agent config](#agent-configs) runs: Claude Code runs Anthropic models, Codex runs OpenAI models. Choosing a model of another harness for a task, in the UI or with `tiller task model`, is refused with a message that names the harness the model belongs to. Without a list for a harness no model is on offer for it and its tasks run on the model of their agent config. A model must have a price, built in or under `prices`, to run.

```yaml
factory:
  models:
    claude-code: [claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5]
    codex: [gpt-5-codex]
```

Each harness has a default model of its own, set on the settings page or with `tiller task model`. See [Choose the model](tasks.md#choose-the-model).

The older form, one flat list, still works and is read as the list of `claude-code`. A default model set before the lists were per harness stays the default of `claude-code`:

```yaml
factory:
  models: [claude-sonnet-5-5, claude-opus-5-5]   # = models: { claude-code: [...] }
```

> [!NOTE]
> The `codex` harness is not runnable yet: there is no Codex adapter, the model gateway forwards to the Anthropic API only, and there are no built-in Codex prices. Its models can be listed, but a Codex model without a price is refused, and a run on a `codex` config stops before the agent starts.

### factory.projects

Repositories whose sandbox profile is kept in the factory's working directory (`datasets/<profile>/profile.yaml`) instead of in the repository. Most installations do not need this: `tiller repo add` onboards a repository without an entry here. An entry also sets the issue label and may carry preflight limits for that repository.

### factory.repos

Settings the factory's operator grants per repository, keyed by `owner/name`. They apply to a repository the factory knows: one onboarded with `tiller repo add` or listed under `factory.projects`. An entry for any other repository is not an error: its settings apply once the repository is onboarded or listed, so an entry can be written before `tiller repo add`. Until then `tiller repo list` and `tiller doctor` show it as a warning that names the repository, which also catches a typo in the name.

#### security

How much security work the factory may do on the repository without a human. Everything is off by default: a repository without an entry, or an entry without `security`, behaves as before.

| Key | Default | Meaning |
| --- | --- | --- |
| `sources` | `[]` | Where security work may come from: any of `dependabot`, `code-scanning`, `issues`. None = none. `dependabot` imports the repository's open [Dependabot alerts](tasks.md#from-dependabot-alerts) as tasks, whatever its issue label. |
| `queue` | `manual` | `manual`: a human queues such work. `auto`: the factory queues it. |
| `merge` | `manual` | `manual`: a human merges its pull requests. `auto`: the factory may merge them. |
| `merge_only` | `[]` | Dependency bumps that may merge on their own, by semver range: any of `patch`, `minor`, `major`. |
| `max_per_day` | none | At most this many tasks a day, a positive whole number. |
| `max_cost_usd_per_day` | none | At most this much spent a day, in USD, a positive number. |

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
> Only the operator grants autonomy. A repository cannot: `security:` in its own `.factory/factory.yaml` is an error, and its tasks do not run until it is removed. Unlike `preflight`, `review` and `git`, nothing here can be overridden from the repository.

> [!NOTE]
> Of these settings only `sources: [dependabot]` acts yet: it [imports Dependabot alerts](tasks.md#from-dependabot-alerts). The others are read and shown, and nothing acts on them yet. An imported alert is never queued, whatever `queue` says.

### prices

The model gateway counts what a run spends from the model API's answers, at these prices, and stops the run at its budget. The factory ships a list for the current Claude models. An entry here replaces one or adds a model:

```yaml
prices:
  claude-sonnet-5-5: { input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 }
```

> [!NOTE]
> A model without a price cannot run behind the gateway. That is deliberate: a budget that cannot be counted cannot be enforced.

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
| `TILLER_GATEWAY_ADMIN_TOKEN` | Kubernetes only. The secret the factory and the gateway share, at least 32 characters. |

Permissions the factory needs on GitHub, for the app or for a fine-grained personal access token limited to the repositories the factory works on:

| Permission | For |
| --- | --- |
| `Contents: read and write` | Cloning, pushing task branches. |
| `Pull requests: read and write` | Opening draft pull requests, reading and answering comments. |
| `Issues: read` | Importing labelled issues. |
| `Dependabot alerts: read` | Importing [Dependabot alerts](tasks.md#from-dependabot-alerts), for a repository with `dependabot` in [`security.sources`](#security). `tiller doctor` checks it for such a repository. |
| `Checks: read`, `Commit statuses: read` | Following the repository's CI. |
| `Actions: read` | The logs of failing CI jobs. |

> [!WARNING]
> Leave out `Workflows`. With it, a task could create or change files under `.github/workflows/`, and a workflow changed on a branch runs on its pull request with the repository's secrets before anyone has reviewed it. Without it GitHub refuses to push such a change. The task then stops at `REVIEW` and its timeline says so. Apply the patch yourself (`tiller task diff <id>`), or grant the permission (a classic token: the `workflow` scope) knowing that it lets every task change what CI runs with those secrets. Then `tiller task verify <id>` pushes again. Preflight warns ahead of time when it expects a task to touch `.github/workflows/`.

### GitHub App

With a GitHub App the factory has its own identity. Pull requests and comments appear as `<app>[bot]`, not as the person who owns a token. The factory sees only the repositories the app is installed on. It never stores a long-lived token: for each repository it signs a request with the app's private key and gets an installation token that expires within an hour. The factory makes a new one before the old one expires.

Create the app once per installation. Each factory has its own app and its own key; nothing is shared between installations.

1. On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App**, in the organization that owns the repositories.
2. Give it a name and a homepage URL. Leave the callback URL empty and turn the webhook off: the factory polls.
3. Under **Repository permissions** set `Contents`, `Pull requests` and `Issues` to read and write, and `Checks`, `Commit statuses` and `Actions` to read-only. Add `Dependabot alerts` read-only if a repository takes work from them (`security.sources: [dependabot]`). An app that is already installed gets a new permission only once its installation accepts it.
4. Let it be installed only on this account, and create it.
5. Note the **App ID** and generate a **private key**. GitHub downloads it as a `.pem` file.
6. **Install App** on the repositories the factory works on.

Put the key into the working directory, readable only by the factory:

```bash
install -m 600 -o 1000 -g 1000 app.private-key.pem /var/lib/tiller/github-app.pem
```

Then put this in `.env` and restart the factory:

```bash
TILLER_GITHUB_APP_ID=123456
TILLER_GITHUB_APP_KEY_FILE=github-app.pem
```

`tiller doctor` shows `forge  GitHub App` and, for each repository, whether the app is installed there and may push. When a repository has no installation, the check says where to install the app.

### Where things run

| Variable | Default | Meaning |
| --- | --- | --- |
| `TILLER_SANDBOX` | unset (Docker) | `kubernetes`: sandboxes are pods of the cluster the factory runs in. Set by the manifests. |
| `TILLER_BASE_IMAGE` | `ghcr.io/tt-labs/codetiller-base:<release>`; from a clone `codetiller/base:dev` | The sandbox image for repositories that name none. |
| `TILLER_CLAIM` | `tiller-home` | Kubernetes: the PersistentVolumeClaim of the working directory. |
| `TILLER_GATEWAY_URL` | `http://tiller-gateway:8080` | Kubernetes: where the model gateway is. |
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
| `harness` | The agent: `claude-code` or `codex`. `claude-code` is the one that runs; `codex` is [not runnable yet](#shipped-configs). The harness decides which models of [`factory.models`](#factorymodels) a task may choose. |
| `model` | The model, unless the task or the factory default of its harness says otherwise. |
| `skills` | Factory skills as `name@N`, rendered after the factory's and the repository's. |
| `prompt_template` | The prompt file. |
| `limits.max_turns` | The most turns the agent may take in one run. A backstop against a loop, set high: a turn costs nothing by itself. |
| `limits.timeout_s` | The longest a run may take, in seconds. |
| `limits.budget_usd` | The most a run may spend. Enforced by the model gateway. With `timeout_s` it is the limit that should stop a run. |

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
| `codex` | `codex` | `gpt-5-codex` | `default` on Codex. Not runnable yet. |

> [!WARNING]
> **The codex harness is not runnable yet**
>
> `configs/codex.yaml` loads, gets a hash and can be named for a task, but a run on it stops with `the codex harness is not runnable yet`. What is missing: the Codex adapter (`codex exec --json` and its transcript), an OpenAI route in the model gateway, and Codex prices. Until then a task on `codex` cannot run; create tasks with a `claude-code` config.

### The config hash

Every config has a content hash over the fully resolved config (after `extends`) and the text of its prompt template. The name is not part of it. Runs record the hash, so two runs are comparable when their hashes match, whatever the files were called at the time.

```bash
tiller config add configs/shop-onboarding.yaml     # resolve it, print its hash
```

### Which config a task uses

A task created with `tiller task create` uses the config named with `--config`, `default` by default. A task imported from an issue uses the config set for its repository at onboarding (`tiller repo add --config`).

## Limits

- Settings are files and environment variables. The UI's settings page covers the default model of each harness; the rest is edited on disk and read at start.
- One model provider: the Anthropic API.
- The `codex` harness has a shipped config and a list in `factory.models` and is not runnable yet: no adapter, no OpenAI route in the gateway, no Codex prices.
