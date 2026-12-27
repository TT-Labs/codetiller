---
title: Model providers
description: Which agent runs on which model API, how to add an OpenAI or an Anthropic key on Docker and Kubernetes, and how to make another model the default.
---

No single provider is required. The factory needs at least one of these, and takes any mix of them:

- an Anthropic API key,
- an OpenAI API key,
- [a model server of your own](local-models.md), which needs no key.

## Which agent runs on what

A task's [agent config](configuration-models.md#agent-configs) names an agent (`harness`) and a model:

| Agent | Anthropic models | OpenAI models | Local models |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | yes | no | no |
| OpenCode (`opencode`) | yes | yes | yes |
| Codex (`codex`) | no | [not runnable yet](configuration-models.md#shipped-configs) | no |

The factory tells the API by the model: a model listed in [`factory.local_models`](configuration-models.md#factorylocal_models) is local, a name that starts like OpenAI's (`gpt-`, `o3`, `chatgpt-`, `codex-`) is OpenAI's, any other is Anthropic's. A model on an agent that does not speak its API is refused before anything starts.

Every run goes through the [model gateway](trust-boundary.md#no-credential-one-way-out), which holds the keys, counts the spend and lets a run call its own model only. The agent never holds a key.

## Add an OpenAI key

Use a dedicated key with a spend limit. A restricted key needs the Responses API and the list of models.

<!-- tabs -->

### Docker or a local computer

**1. Put the key into `.env`** in the working directory:

```bash
OPENAI_API_KEY=...
```

**2. Restart and check.** The factory replaces the model gateway by itself.

```bash
docker compose restart tiller
docker compose exec tiller tiller doctor
```

Without compose, restart `tiller ui` and run `tiller doctor`.

### Kubernetes

Only the gateway's pod reads the key:

```bash
kubectl -n tiller patch secret tiller-secrets --type merge \
  -p '{"stringData":{"OPENAI_API_KEY":"..."}}'
kubectl -n tiller rollout restart deploy/tiller-gateway
kubectl -n tiller exec deploy/tiller -- tiller doctor
```

<!-- /tabs -->

`doctor` must show `ok openai key`. Then run a task on the shipped config:

```bash
tiller task create --repo acme/shop --config opencode-gpt \
  --title "Add an empty state to the cart" --body "Show a message when the cart is empty."
```

To offer the models in the UI, list them under the agent that runs them:

```yaml
factory:
  models:
    claude-code: [claude-sonnet-5-5, claude-opus-5-5]
    opencode: [gpt-6.2-sol, gpt-6.3-astra, claude-sonnet-5-5]
```

## Prices and budget

The factory ships the list prices of the current Claude models and of OpenAI's GPT-6 models. Another hosted model needs an entry under [`prices`](configuration-models.md#prices) first: without a price its budget could not be enforced.

OpenAI runs are billed at the standard tier: the gateway asks for it on every call, whatever tier the account's project is set to. A project with data residency pays 10% more than the list: put its prices under `prices`.

## Make it the default

A task that names no agent config runs with `default`, and the shipped one is Claude Code on an Anthropic model. For another default put your own `configs/default.yaml` into the working directory, for example:

```yaml
name: default
harness: opencode
model: gpt-6.2-sol
skills: []
prompt_template: prompts/default.md
limits: { max_turns: 150, timeout_s: 1800, budget_usd: 5 }
```

`tiller doctor` warns (`default config`) when the default runs on a model whose API has no key.

## What needs an Anthropic key

Tasks do not. Two commands do: `tiller analyze --messages`, and `tiller redteam` (any value will do, with a config of an Anthropic model: `--config opus`).
