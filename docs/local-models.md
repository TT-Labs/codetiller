---
title: Local models
description: Run tasks on a model of your own with OpenCode, on Ollama, llama.cpp or another OpenAI-compatible server, on Docker or Kubernetes, with or without an Anthropic key.
---

Tasks can run on a model you host yourself. The agent is [OpenCode](https://opencode.ai), and it reaches your model server through the factory's model gateway, like every other agent: it holds no credential and has no other way out. No Anthropic key is needed.

## What to know first

- **The server** needs an OpenAI-compatible chat API with tool calls, such as Ollama, llama.cpp or vLLM. One server for each installation.
- **The model** has to call tools and hold a long conversation. A small one finishes small tasks only: see [Small or local models](configuration-models.md#small-or-local-models).
- **The context window** has to be large. Ollama cuts a conversation at a small default without an error, and the agent then forgets its task: set `OLLAMA_CONTEXT_LENGTH` to 32768 or more, as far as the memory of the machine allows.
- Runs cost 0 and have no budget to reach. What stops one is `timeout_s`.
- OpenCode has no turn limit: `limits.max_turns` is not enforced.

## On a Docker host

The example is Ollama on the host the factory runs on.

**1. Start the server where only the gateway reaches it.** `172.17.0.1` is usually the address of Docker's default bridge (`docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}'`). With Ollama installed as a service, `sudo systemctl edit ollama`:

```ini
[Service]
Environment="OLLAMA_HOST=172.17.0.1:11434"
Environment="OLLAMA_CONTEXT_LENGTH=32768"
```

```bash
sudo systemctl restart ollama
OLLAMA_HOST=172.17.0.1:11434 ollama pull qwen3-coder:30b
```

Do not use `0.0.0.0`: [why](#keep-the-server-out-of-the-agents-reach).

**2. Name it in `tiller.yaml`** in the working directory:

```yaml
factory:
  local_models:
    url: http://host.docker.internal:11434/v1
    models: [qwen3-coder:30b]
  models:
    opencode: [qwen3-coder:30b]      # offered in the UI and to `tiller task model`
  model_limits:
    qwen3-coder:30b: { max_files: 5, max_concepts: 2, timeout_s: 900 }
```

`host.docker.internal` is the Docker host as the gateway sees it, on Linux too. The keys are described under [`factory.local_models`](configuration-models.md#factorylocal_models).

**3. Restart the factory and check.**

```bash
docker compose restart
docker compose exec tiller tiller doctor    # `local models`: the server answers, and serves the model
docker compose exec tiller tiller audit     # `local_model`: no agent reaches the server directly
```

**4. Run a task on it**, with the shipped agent config `opencode-local`:

```bash
docker compose exec tiller tiller task create --repo acme/shop --config opencode-local \
  --title "Reject empty product names" \
  --body "POST /products accepts an empty name. Return 400 and add a test."
docker compose exec tiller tiller task enqueue T-1   # the ID that `task create` printed
```

`opencode-local` names `qwen3-coder:30b`. For another model, put a config of your own into `configs/` in the working directory: [Agent configs](configuration-models.md#agent-configs). For a whole repository, onboard it with `tiller repo add acme/shop --config opencode-local`.

## On Kubernetes

The gateway's pod reaches nothing but the hosted model APIs until you give it the address of your server and a way out to it. Both are in `kubernetes/gateway-local-models.yaml`, which is not applied as shipped:

1. Replace `MODEL_SERVER_ADDRESS` in both places, and the port if it differs. For a server that runs in the cluster, the file shows the rule to use in place of the address.
2. Name the file under `resources` in `kustomization.yaml`, and apply: `kubectl apply -k kubernetes`.
3. Put the same `url` and the models into `tiller.yaml` in the working directory, as in step 2 above.
4. Restart both: `kubectl -n tiller rollout restart deploy/tiller-gateway deploy/tiller`.
5. Run `tiller doctor` and `tiller audit`. `doctor` asks the server for its models through the gateway, so it checks the address and the policy together.

Carry the edits over on every upgrade. Sandbox pods stay closed to the server: the policy lets the gateway's pod out and no other.

## Without an Anthropic key

An installation that runs local models only needs no `ANTHROPIC_API_KEY`: leave it empty in `.env`, or out of the Secret `tiller-secrets`. `tiller doctor` then says `tasks run on local models only`. Hosted models can run beside local ones: [Model providers](model-providers.md).

One thing is left to do. A task that names no agent config runs with `default`, and the shipped one is Claude Code on an Anthropic model. `doctor` warns about it (`default config`). Put your own `configs/default.yaml` into the working directory:

```yaml
name: default
harness: opencode
model: qwen3-coder:30b
skills: []
prompt_template: prompts/default.md
limits: { max_turns: 60, timeout_s: 1800, budget_usd: 1 }
```

A task that still asks for an Anthropic model fails before its agent starts, and says that the key is missing. Two commands still need the key: [What needs an Anthropic key](model-providers.md#what-needs-an-anthropic-key).

## Keep the server out of the agents' reach

The gateway must be the only way to the server. On Kubernetes the network policies see to that; this section is for a Docker host. The server's own API takes no key: Ollama's `/api/pull` downloads from any registry, and `/api/create` with `/api/push` uploads data. An agent that reaches the server directly, without the gateway, has a way to the internet. Do not let the server listen on every address (`OLLAMA_HOST=0.0.0.0`).

1. **Bind the server to an address only the gateway reaches.** The gateway reaches the Docker host as `host.docker.internal`. That is the address of Docker's default bridge, usually `172.17.0.1`. For Ollama: `OLLAMA_HOST=172.17.0.1:11434`.
2. **On Linux, make sure the agents' bridges cannot reach it.** The Docker host has an address on each bridge network, usually its `.1`, unless the network is isolated. A server bound to `0.0.0.0`, or to any address on an agent's bridge, is exposed to the agents. One bound to `172.17.0.1` alone is not reached through an agent's `.1`, and an `--internal` network has no route to `172.17.0.1`. Make sure in one of two ways:
   - **Isolated networks.** With Docker 28 or later the factory creates every network of a run and of an install ([Networks](install-docker.md#networks)) with `com.docker.network.bridge.gateway_mode_ipv4=isolated`: the Docker host has no address on them. An older daemon cannot do this, and the factory creates the networks without the option. A daemon of 28 or later that refuses the option for another reason also gets the network without it, and the factory logs one line that says so, with Docker's reason. Check it while a task runs with `docker network inspect -f '{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' $(docker network ls -q --filter label=tiller.network)`, which prints `isolated` for each. The two networks that stay, `tiller-agents` and `tiller-install`, keep the form they were created with; with `TILLER_NETWORKS=shared` they are the ones that matter. To recreate them, stop the running tasks, run `tiller gateway stop` in every installation on the host (and remove [the containers of an older release](install-docker.md#upgrade)) and `docker network rm tiller-agents tiller-install`, and the next run creates both again.
   - **A firewall rule**, where the daemon is older. The runs' networks come and go, so the rule is by the server's port, not by a bridge: accept the port from the default bridge (the gateway) and from the host itself, drop it from everywhere else. For Ollama's port, in this order: `iptables -I INPUT -p tcp --dport 11434 -j DROP`, `iptables -I INPUT -p tcp --dport 11434 -i docker0 -j ACCEPT`, `iptables -I INPUT -p tcp --dport 11434 -i lo -j ACCEPT`. Traffic between an agent and the gateway does not pass the host's input chain and is not affected. The rules are lost on a reboot: make them persistent the way your host keeps its firewall.
3. **Run `tiller audit`.** Its `local_model` probe fails when a TCP connection to the server's port succeeds, whether or not an HTTP answer comes back (a TLS port does not answer plain HTTP). It must be `ok` on every host. On Docker Desktop and Colima the host's networking is a VM's; the audit is how you find out there.

## When it does not work

| What you see | What to do |
| --- | --- |
| `FAIL local models … does not answer` | The server listens on another address, or a firewall drops the gateway. On Linux check that it listens on the bridge's address: `ss -ltn`. |
| `FAIL local models … HTTP 403` | Ollama that listens on a loopback address only (behind a port forward, or in a VM such as Colima's) refuses host names it does not know. Name it in `url` by its address, or as `host.docker.internal`. |
| `warn local models … not qwen3-coder:30b` | Load the model on the server, or correct its name in `factory.local_models.models`: it is compared as the server lists it. |
| `FAIL local_model` in `tiller audit` | An agent reaches the server. Bind it to an address only the gateway reaches, or drop it with a firewall rule. |
| The run ends early, or forgets its task | The context window is too small. |
| The run stops at `timeout_s` | The model is too slow for the task: split the task, or raise `timeout_s` in [`factory.model_limits`](configuration-models.md#factorymodel_limits). |

What the gateway lets through to the server, and what it refuses: [Trust boundary](trust-boundary.md#a-local-model-server).
