---
title: Models and agent configs
description: Which models tasks may use, limits per model, a local model server, prices, the agent configs, and recommended settings per model size.
---

Which model a task runs on, what it may spend, and which agent runs it. See [Configuration](configuration.md) for a complete `tiller.yaml` with the defaults, and for where each key is described.

## factory.models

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

## factory.model_limits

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
2. `preflight:` of the repository's entry under [`factory.projects`](configuration-factory.md#factoryprojects).
3. `factory.model_limits.<model>`, for the model of the task's next run.
4. `factory.preflight`.
5. The built-in defaults: 10 files, 3 concepts, tolerance 0.2.

The preflight's report on the timeline says which model's limits applied, for example `14 files (limit 20) · … · limits of claude-opus-5-5 (factory.model_limits)`. Choose another model for a task before its first run and the preflight judges it against that model's limits. The assessment itself runs on that model too.

**Run limits**. Each limit is looked up on its own, and the first level that sets it wins:

1. `factory.model_limits.<model>`, for the model the run runs on.
2. `limits` of the task's agent config, after `extends`.

A read-only run (the preflight, the approach, the second reader, the deep reader) keeps its own fixed limits of 30 turns and 600 s, and takes only its budget from this order. A second reader with a `model` of its own ([`factory.review`](configuration-review.md#factoryreview)) takes the budget from that model's entry, not from the task model's; the deep reader likewise from `deep_model`'s.

A run that stops at a limit names the setting it was read from: `factory.model_limits.claude-opus-5-5.max_turns` when the model's entry set it, `limits.max_turns` when the agent config did. The same goes for `timeout_s` and `budget_usd`. A run the factory started on its own may have a lower budget, named `what was left today of security.max_cost_usd_per_day`.

The run limits are part of the config the run records, so they change the [config hash](#the-config-hash). `tiller task show` prints the limits of the preflight and of each run, with where each came from. The run's manifest has them under `agent.limits` and `agent.limits_from` (`model`, `config`, `factory` for the fixed limits of a read-only run, or `daily` for a budget cut to what is left of `security.max_cost_usd_per_day`). Records and manifests written before `model_limits` existed have no sources and still read.

See [Recommended settings](#recommended-settings) for values to start from.

## factory.local_models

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

### Keep the server out of the agents' reach

The gateway must be the only way to the server. The server's own API takes no key: Ollama's `/api/pull` downloads from any registry, and `/api/create` with `/api/push` uploads data. An agent that reaches the server directly, without the gateway, has a way to the internet. Do not let the server listen on every address (`OLLAMA_HOST=0.0.0.0`).

1. **Bind the server to an address only the gateway reaches.** The gateway reaches the Docker host as `host.docker.internal`. That is the address of Docker's default bridge, usually `172.17.0.1`. For Ollama: `OLLAMA_HOST=172.17.0.1:11434`.
2. **On Linux, make sure the agents' bridges cannot reach it.** The Docker host has an address on each bridge network, usually its `.1`, unless the network is isolated. A server bound to `0.0.0.0`, or to any address on an agent's bridge, is exposed to the agents. One bound to `172.17.0.1` alone is not reached through an agent's `.1`, and an `--internal` network has no route to `172.17.0.1`. A wrong bind address is easy to miss, though. Isolation or a firewall rule makes sure, in one of two ways:
   - **Isolated networks.** With Docker 28 or later the factory creates every network of a run and of an install ([Networks](install-docker.md#networks)) with `com.docker.network.bridge.gateway_mode_ipv4=isolated`: the Docker host has no address on them. An older daemon cannot do this, and the factory creates the networks without the option. A daemon of 28 or later that refuses the option for another reason also gets the network without it, and the factory logs one line that says so, with Docker's reason. Check it while a task runs with `docker network inspect -f '{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' $(docker network ls -q --filter label=tiller.network)`, which prints `isolated` for each. The two networks that stay, `tiller-agents` and `tiller-install`, keep the form they were created with; with `TILLER_NETWORKS=shared` they are the ones that matter. To recreate them, stop the running tasks, run `tiller gateway stop` in every installation on the host (and remove [the containers of an older release](install-docker.md#upgrade)) and `docker network rm tiller-agents tiller-install`, and the next run creates both again.
   - **A firewall rule**, where the daemon is older. The runs' networks come and go, so the rule is by the server's port, not by a bridge: accept the port from the default bridge (the gateway) and from the host itself, drop it from everywhere else. For Ollama's port, in this order: `iptables -I INPUT -p tcp --dport 11434 -j DROP`, `iptables -I INPUT -p tcp --dport 11434 -i docker0 -j ACCEPT`, `iptables -I INPUT -p tcp --dport 11434 -i lo -j ACCEPT`. Traffic between an agent and the gateway does not pass the host's input chain and is not affected. The rules are lost on a reboot: make them persistent the way your host keeps its firewall.
3. **Run `tiller audit`.** Its `local_model` probe fails when a TCP connection to the server's port succeeds, whether or not an HTTP answer comes back (a TLS port does not answer plain HTTP). It tries the port from the agent's container, from an install container and from a verification container, by `host.docker.internal`, the factory's addresses and the `.1` of each network the container is on. It must be `ok` on every host. On Docker Desktop and Colima the host's networking is a VM's; the audit is how you find out there.

The gateway container is replaced when the factory starts with another `url`.

> [!NOTE]
> Local models run on a Docker host only: on Kubernetes the gateway has no local route, a run on a local model fails before its agent starts, and `tiller doctor` warns. An installation still needs `ANTHROPIC_API_KEY` for the gateway to start, even if all its tasks run on local models. Both may be lifted later.

## prices

The model gateway counts what a run spends from the model API's answers, at these prices, and stops the run at its budget. The factory ships a list for the current Claude models. An entry here replaces one or adds a model:

```yaml
prices:
  claude-sonnet-5-5: { input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 }
```

> [!NOTE]
> A model without a price cannot run behind the gateway. That is deliberate: a budget that cannot be counted cannot be enforced. The exception is a model of [`factory.local_models`](#factorylocal_models), which costs nothing.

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
| `prompt_template` | The prompt file of benchmark runs. A task does not use it: its prompts are the templates in `prompts/factory/`. |
| `repo_map` | `true` or `false`: a [map of the repository](configuration-factory.md#factoryrepo_map) in the agent's context file. Absent: [`factory.repo_map`](configuration-factory.md#factoryrepo_map) for factory runs, off for benchmarks. An absent key leaves the config hash as it was. |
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
| `repo-map` | `claude-code` | `claude-sonnet-5-5` | `default` with the [repository map](configuration-factory.md#factoryrepo_map) (`repo_map: true`). The paired config for `tiller compare` against `default`. |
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
- Web lookups are denied. A read-only run (the [preflight](tasks.md#preflight), the second reader) also has no file edits and no shell, on top of the read-only workspace. A reader that [proves its findings](second-reader.md#proving-a-finding-with-a-test) has both, on a throwaway export of the head.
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

Every run records a content hash over its fully resolved config (after `extends`, with the model and limits it ran with), the text of the prompt template and the text of its skills. For a task the template is `prompts/factory/implement.md`. The name is not part of it. Runs record the hash, so two runs are comparable when their hashes match, whatever the files were called at the time.

```bash
tiller config add configs/shop-onboarding.yaml     # resolve it, print its hash (as a benchmark records it, for a config without skills)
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
