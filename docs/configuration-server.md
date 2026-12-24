---
title: Server and environment
description: Sign-in through a proxy, what an MCP client may do, and the environment variables for secrets, the GitHub App and where things run.
---

How people and other agents reach the factory, and what it reads from its environment. See [Configuration](configuration.md) for a complete `tiller.yaml` with the defaults, and for where each key is described.

## server.auth.proxy

Sign-in to the dashboard through an authenticating reverse proxy in front of the factory, for example oauth2-proxy, Authelia, Cloudflare Access, Tailscale Serve, or an ingress with forward auth. The proxy signs people in with whatever your team uses (GitHub, Google, Entra, SAML) and names the person in a request header. The factory has no OAuth code of its own. Off by default: then the [token](operations.md#the-ui-link-and-its-token) is the only way in.

```yaml
server:
  auth:
    proxy:
      header: X-Forwarded-User   # the header with the person's identity
      trusted: [10.0.0.5]        # the proxy's address: the header is accepted from it only
```

| Key | Meaning |
| --- | --- |
| `header` | The request header that names the person, for example their login or e-mail address. Default `X-Forwarded-User`; `X-Forwarded-Email` is common too. It cannot be one the factory reads for itself (`Host`, `Origin`, `Cookie`, `Content-Type`, `X-Tiller-Token`, `X-Tiller-Via`). |
| `trusted` | Required. The addresses of the proxy, as IP addresses or CIDR ranges (`10.0.0.5`, `fd00::/8`). Only a connection from one of these may name a person. List the proxy's own address where you can: every host in a range can name itself anyone if it reaches the factory's port. A range that covers every address (`0.0.0.0/0`, `::/0`) is an error. IPv4 written as IPv6 (`::ffff:10.0.0.5`) is the IPv4 address. |

What the factory does with a request:

1. If the connection comes from a `trusted` address and the header names a person, the person is signed in. The dashboard does not ask for the token, and it shows who is signed in.
2. Otherwise the header is ignored, wherever it came from. The request needs the token, as without proxy sign-in.
3. With neither, the request is refused. A request that passes the proxy without the header is refused too, so the dashboard is never open by accident.

The token keeps working next to the proxy, for the API and automation.

What a signed-in person does is recorded under their name: tasks they create, messages, queued runs, accepted removed tests and changed check files, model choices, splits, attempts, and completed or cancelled tasks. Changes to settings are recorded too. The task's timeline shows the name, and `tiller task show` prints it in parentheses. Where the token was used, or a command ran on the CLI, there is no name: the dashboard shows `you` on a message and nothing on other entries, `tiller task show` prints `human`.

Everyone the proxy lets in may do everything the token allows. The factory has no roles yet.

The value is read as UTF-8, so `Jan Smrčka` stays `Jan Smrčka`. A blank value names nobody: the request then needs the token. From a trusted address, the request is refused, even with the token, when the header:

- occurs more than once, or holds a list (a `,`);
- is not valid UTF-8;
- is longer than 200 characters, or contains a control character, an invisible or formatting character (a bidi override, a zero-width space), a line or paragraph separator, or a space other than the plain one. These make one name look like another.

A broken `server.auth.proxy` is an error when `tiller ui`, `tiller doctor` or `tiller audit` reads `tiller.yaml`.

> [!WARNING]
> The factory believes the header from every `trusted` address. So the factory's port must be reachable through the proxy only, and the proxy must replace a header of the same name that the browser sends. `tiller doctor` warns when other hosts can reach the port from a trusted address, and `tiller audit` tries the header from the factory's host. See [Sign-in through a proxy](operations.md#sign-in-through-a-proxy) for a worked example.

## server.mcp

What an MCP client may do with the factory's API: another agent that reads tasks and queues work. Such a client calls the API with the [token](operations.md#the-ui-link-and-its-token) and marks every call with the header `x-tiller-via: mcp`. These settings apply to marked calls only. A call without the header (the dashboard, the CLI, your own scripts) behaves as it does without this section. [`tiller mcp`](mcp.md) is such a client.

```yaml
server:
  mcp:
    enabled: true              # default false: every marked call is refused
    tools: [read, write]       # default [read]
    write_calls_per_day: 50    # default 50, per token and UTC day
    create_task: issue         # default issue: issue | local | off
```

| Key | Default | Recommended | Meaning |
| --- | --- | --- | --- |
| `enabled` | `false` | `true` only while you run an MCP client against this factory | Off, every call with the header is refused with `403`, reads included. |
| `tools` | `[read]` | `[read]` to start; `[read, write]` once you have watched what the client reads | What a client may do. `read`: every `GET`. `write`: create a task, queue a run (`enqueue`), cancel a task, import issues and sync pull requests. A list of `read` and `write`; `[]` refuses everything but `GET /api/session`, which tells a client what it may do whatever `tools` says. |
| `write_calls_per_day` | `50` | `20` while you try a client, `50` for one in daily use | How many writes one token may make per UTC day. A positive integer. |
| `create_task` | `issue` | `issue`; `local` for repositories without a tracker | What a new task through MCP (`POST /api/tasks`, the tool `create_task`) does. `issue`: the factory opens an issue in the repository's tracker and imports it at once. `local`: a task with no issue. `off`: refused. |

`create_task` in detail:

- **`issue`** (default, recommended): the factory opens an issue in the repository's tracker (GitHub) with the client's title and body, adds the repository's label (of [`tiller repo add --label`](cli.md#repositories), else of its [`factory.projects`](configuration-factory.md#factoryprojects) entry) and imports it right away, as intake would. The task's source is `github`, its `external_url` is the issue, and the issue can be found, commented on and closed in the tracker like other work. The issue ends with a line that says it was opened through MCP. Only the title, the body and the label reach the tracker. In the body, mentions (`@name`), references (`#12`, issue and pull request URLs), images and HTML are made inert, as in every text the factory posts ([Pull requests](pull-requests.md)): nobody is notified, nothing is fetched, no issue is closed. The title is posted as written (a tracker reads a title as plain text) and is made inert where it becomes a pull request title or a commit subject. A repository without a label, or a factory without a tracker (no GitHub token), is refused (`400`) with the next step: set a label with `tiller repo add <owner/name> --label tiller`, or use `local`. If the issue is opened but its task cannot be made (a broken config, say), the call fails and names the issue; the next import picks it up.
- **`local`**: a task in the factory only (source `manual`, no `external_url`), nothing in the tracker. For repositories without a tracker.
- **`off`**: `POST /api/tasks` through MCP is refused (`403`) before it is counted. `GET /api/session` reports `create_task: off`, and `tiller mcp` does not offer the tool.

Either way the task is not queued, counts as one write toward `write_calls_per_day`, and its timeline says `via MCP`.

What the factory does with a call that carries the header, in order:

1. Sign-in first, as for every call: without the token the call gets `401`. A client signed in through [`server.auth.proxy`](#serverauthproxy) is refused (`403`): an MCP client signs in with the token.
2. With `enabled: false` the call is refused (`403`).
3. A read without `read` in `tools`, or a write without `write`, is refused (`403`). `GET /api/session` is answered whatever `tools` says: it tells the client what it may do.
4. A write other than the five above is refused (`403`), whatever `tools` says. Accepting removed tests or changed check files (`verify`), completing a task, settings, updating a branch, [parking and unparking](tasks.md#park-a-task) a task, sending findings, splits, attempts, picking an attempt, the experiment flag and the model of a task stay a human's.
5. A write whose body carries a key the route does not allow through MCP is refused (`403`), naming the key, before the call is counted. Keys the API does not know yet are refused too. So a client that may have read injected text cannot choose the model, the config or the branch of a task, skip the [preflight](tasks.md#preflight) or the overlap wait, or answer the preflight's questions.
   - A new task (`POST /api/tasks`) is refused with `create_task: off`. Otherwise it may carry `title`, `body` and `repo` only. `model`, `ref`, `config` and `dataset` are refused. The task gets the profile and config of its repository: those of `tiller repo add`, else of its entry in [`factory.projects`](configuration-factory.md#factoryprojects). A repository the factory knows neither way is refused (`400`); that call counts as a write.
   - An `enqueue` may carry `message` only. `model`, `skipPreflight`, `outOfOrder`, `asOne` and `acceptRecommendations` are refused.
6. A write after the token's writes of the day reach `write_calls_per_day` is refused with `429` and the reason. Every write the gate lets through counts, also one the factory then answers with an error. The count starts again at 00:00 UTC. The factory keeps it in `tiller.db` per digest of the token, never the token.

A header with another value than `mcp`, or the header twice, is refused with `400`.

The timeline marks what came through an MCP client: a task it created, its messages, queued runs and cancellations say `via MCP`, on the dashboard and in `tiller task show`.

A broken `server.mcp` (an unknown key, a tool other than `read` and `write`, a limit that is not a positive integer, a `create_task` other than `issue`, `local` and `off`) is an error when `tiller ui`, `tiller doctor` or `tiller audit` reads `tiller.yaml`.

> [!WARNING]
> The marker header is not a sign-in. The token signs a client in, and it allows everything without the header. Give an MCP client the token only where you would let the client's agent use the dashboard.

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
| `TILLER_GATEWAY_ADMIN_TOKEN` | Kubernetes only. The secret the factory shares with the model gateway, at least 32 characters: with it the factory opens and closes runs. |
| `TILLER_REGISTRY_ADMIN_TOKEN` | Kubernetes only. The secret the factory shares with the registry proxy, at least 32 characters and not the gateway's: with it the factory grants an install its Go modules. Without it those installs fail. |

Permissions the factory needs on GitHub, for the app or for a fine-grained personal access token limited to the repositories the factory works on:

| Permission | For |
| --- | --- |
| `Contents: read and write` | Cloning, pushing task branches. |
| `Pull requests: read and write` | Opening draft pull requests, reading and answering comments. |
| `Issues: read`, or `read and write` | Importing labelled issues. Write: opening an issue for an MCP client ([`create_task: issue`](#servermcp)). `tiller doctor` checks read only. |
| `Dependabot alerts: read` | Importing [Dependabot alerts](tasks.md#from-dependabot-alerts), for a repository with `dependabot` in [`security.sources`](configuration-security.md#security). `tiller doctor` checks it for such a repository. |
| `Code scanning alerts: read` | Importing [code scanning alerts](tasks.md#from-code-scanning-alerts), for a repository with `code-scanning` in [`security.sources`](configuration-security.md#security). `tiller doctor` checks it for such a repository. |
| `Checks: read`, `Commit statuses: read` | Following the repository's CI. |
| `Actions: read` | The logs of failing CI jobs. |

> [!WARNING]
> Leave out `Workflows`. With it, a task could create or change files under `.github/workflows/`, and a workflow changed on a branch runs on its pull request with the repository's secrets before anyone has reviewed it. Without it GitHub refuses to push such a change. The task then stops at `REVIEW` and its timeline says so. Apply the patch yourself (`tiller task diff <id>`), or grant the permission (a classic token: the `workflow` scope) knowing that it lets every task change what CI runs with those secrets. Then `tiller task verify <id>` pushes again. Preflight warns ahead of time when it expects a task to touch `.github/workflows/`.

### GitHub App

With a GitHub App the factory has its own identity. Pull requests and comments appear as `<app>[bot]`, not as the person who owns a token. The factory sees only the repositories the app is installed on. It never stores a long-lived token: for each repository it signs a request with the app's private key and gets an installation token that expires within an hour. The factory makes a new one before the old one expires.

Create the app once per installation. Each factory has its own app and its own key; nothing is shared between installations.

1. On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App**, in the organization that owns the repositories.
2. Give it a name and a homepage URL. Leave the callback URL empty and turn the webhook off: the factory polls.
3. Under **Repository permissions** set `Contents`, `Pull requests` and `Issues` to read and write, and `Checks`, `Commit statuses` and `Actions` to read-only. Add `Dependabot alerts` read-only if a repository takes work from them (`security.sources: [dependabot]`), and `Code scanning alerts` read-only for `security.sources: [code-scanning]`. An app that is already installed gets a new permission only once its installation accepts it.
4. Let it be installed only on this account, and create it.
5. Note the **App ID** and generate a **private key**. GitHub downloads it as a `.pem` file.
6. **Install App** on the repositories the factory works on.

Then give the factory the App ID and the key.

**Docker.** Put the key into the working directory, readable only by the factory:

```bash
install -m 600 -o 1000 -g 1000 app.private-key.pem /var/lib/tiller/github-app.pem
```

Then put this in `.env` and restart the factory (`docker compose restart`):

```bash
TILLER_GITHUB_APP_ID=123456
TILLER_GITHUB_APP_KEY_FILE=github-app.pem
```

**Kubernetes.** Put both into the Secret `tiller-github-app`. The manifests read the App ID from it and mount the key at `/etc/tiller/github-app/private-key.pem`, readable by the factory's user only. Without that Secret the factory uses `TILLER_GITHUB_TOKEN`.

```bash
kubectl -n tiller create secret generic tiller-github-app \
  --from-literal=app-id=123456 \
  --from-file=private-key.pem=app.private-key.pem
kubectl -n tiller rollout restart deploy/tiller
```

`tiller doctor` checks the app: the key is readable and is a private key, GitHub accepts it for the App ID, and for each repository the app is installed there, the installation is not suspended, and it has accepted the permissions above. A missing `Contents: write` or `Pull requests: write` is a failure, a missing read permission a warning, and each names the permission and the page where you grant it. See [Doctor: the GitHub App](operations.md#the-github-app) for every check and what to do when it fails.

### Where things run

| Variable | Default | Meaning |
| --- | --- | --- |
| `TILLER_SANDBOX` | unset (Docker) | `kubernetes`: sandboxes are pods of the cluster the factory runs in. Set by the manifests. |
| `TILLER_BASE_IMAGE` | `ghcr.io/tt-labs/codetiller-base:<release>`; from a clone `codetiller/base:dev` | The sandbox image for repositories that name none. The model gateway and the registry proxy run in it too, on Docker: it needs Node 22.18 or later. |
| `TILLER_CLAIM` | `tiller-home` | Kubernetes: the PersistentVolumeClaim of the working directory. |
| `TILLER_EPHEMERAL_STORAGE` | unset ([`factory.container_gb`](configuration-factory.md#factorycontainer_gb), 10 GB) | Kubernetes: the most a sandbox pod may write outside its mounts (its container's own filesystem, `/tmp`), as a quantity in `Mi` or `Gi`, in place of `factory.container_gb`. A pod that writes more is evicted by the kubelet and its run fails. Set it on the factory's container. |
| `TILLER_GATEWAY_URL` | `http://tiller-gateway:8080` | Kubernetes: where the model gateway is. |
| `TILLER_NETWORKS` | unset (a network per run) | Docker: `shared` puts all agents on the network `tiller-agents` and all installs on `tiller-install`, in place of a network for each run and each install. Containers of different runs can then reach each other's ports. Only for a host whose Docker daemon has no address ranges for a network per run: see [Networks](install-docker.md#networks). |
| `TILLER_MAX_BODY_MB` | `16` | The largest request body the model gateway accepts, in MB (1 to 32). The gateway needs 8 MB of heap and 48 MB of container memory for each MB. On Docker the factory passes it to the gateway and sets both; on Kubernetes set it on the gateway's container together with the heap flag and the memory limit. See [Limits that protect the gateway](trust-boundary.md#limits-that-protect-the-gateway). |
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
