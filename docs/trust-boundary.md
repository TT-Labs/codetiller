---
title: Trust boundary
description: Agents are treated as untrusted. What an agent can reach, what it cannot, and how to measure both on your own host.
---

An agent reads text you do not control — issues, code, dependency sources, web pages quoted in either — and then runs commands. The factory therefore assumes that an agent may at any moment act against you, and is built so that this stays contained: no credential to steal, no way out for data, no way to pass its own checks by changing them.

This page describes what keeps that true. `tiller audit` measures it: see [Measure it](#measure-it).

## What an agent's container has

| | |
| --- | --- |
| The task's workspace | Writable. That is its job. |
| The prompt and skills | Read-only. |
| Installed dependencies | Read-only volumes. |
| Network | One address: the model gateway. |
| Credentials | None. Its "API key" is the name of its run, worth nothing outside the gateway. |
| User | Non-root, no capabilities, cannot gain privileges. |

It does not have: the model key, the GitHub token, the Docker socket or the cluster API, a route to the internet, outside DNS, or the factory's API.

## No credential, one way out

The agent's container joins a network with no route out and reaches only the **model gateway**.

That network is the run's own. On a Docker host the factory creates a network for every run (`tiller-run-<id>`), which the gateway joins, and removes it when the run is closed. No other run's container is on it, so a port one agent opens (a dev server it starts) cannot be reached by the agent of another task or another repository. On Kubernetes a sandbox pod accepts no connection from anything, by NetworkPolicy. `tiller audit` starts a container of a second run that listens and checks that the first cannot connect to it (`other_run`). How many networks a Docker host has room for: [Networks](install-docker.md#networks).

The gateway forwards three things to the Anthropic API — creating messages, counting tokens, listing models — and adds the API key itself. It can also forward to a [local model server](#a-local-model-server) and to the [OpenAI Responses API](#the-openai-responses-api), each with rules of its own below. On the Anthropic route it refuses everything else:

- other hosts and `CONNECT` tunnels,
- other endpoints of the model API (batches, files, admin),
- tools the model API would run on its own servers: web fetch, web search, remote MCP. Each would be a way out through the model API.
- images and documents whose source is a URL, anywhere in the request (system prompt, messages, tool results, under any field): the model API would fetch that URL, and the URL can carry data out. A Files API id is refused too, as a `file` source or as a `file_id` anywhere (`container_upload`). Base64 and text sources pass. Not checked is the agent's own data, which the model API fetches nothing for: a tool's `input_schema` and a tool call's `input`. What a tool returns (`tool_result`) is checked. A request nested deeper than any real one is refused.

What the gateway forwards is the request as it checked it, written out again, not the bytes it received: a field given twice cannot show the gateway one value and the model API another.

Of the request's headers the Anthropic API gets a fixed list: `content-type`, `accept`, `user-agent`, `anthropic-version`, `anthropic-beta`, `anthropic-dangerous-direct-browser-access`, `x-app`, `x-client-request-id`, and the two families in which Anthropic's SDK and Claude Code describe themselves (`x-stainless-*`, `x-claude-code-*`). Every other header stays at the gateway, among them the agent's own credential, cookies, and headers that name an organization or a workspace.

A request the gateway fails on is answered `500`, or cut off if its answer had begun. Other requests and runs go on, and a call that may have reached the model API is charged to its run.

### What comes back

Of an answer's headers the agent gets a fixed list, on every route: `content-type`, `cache-control`, `request-id`, `x-request-id`, `retry-after`, `retry-after-ms`, `x-should-retry`, and the rate-limit headers (`anthropic-ratelimit-*`, `x-ratelimit-*`). Those are what a client reads the body with and waits by. Everything else stays at the gateway: cookies, the headers that name the account behind the key (`anthropic-organization-id`, `openai-organization`, `openai-project`), and the ones that name servers on the way (`server`, `via`).

The body reaches the agent as plain bytes. The gateway asks the upstream for an unencoded answer; one that comes as `gzip`, `deflate`, `br` or `zstd` anyway is decoded at the gateway, which counts the usage from the plain body and sends no `content-encoding`. The usage is read while the answer passes: the gateway holds no more than a few KB of it, however large it is. An answer in any other encoding is not passed on: the agent gets `502`, and a billed call that was answered is charged its whole reservation, because its usage cannot be read.

`GET /healthz` answers `{"ok":true}` to anyone who reaches the port, an agent included, and says nothing else: not where the gateway's upstreams are, not how many runs it serves.

### The gateway edits one field

For a run whose grant asks for it, and only on the Anthropic `/v1/messages` call, the gateway changes one thing in the request: it sets `ttl` to `"1h"` in every `cache_control` of type `ephemeral` (the request's own, system blocks, tools, message content blocks and the blocks of a tool result). The factory asks for it for write runs when [`factory.followup.cache_ttl`](configuration-factory.md#factoryfollowup) is `1h`. The edit comes after every check above, so it cannot let through what they refuse, and the request is held to its budget by its length after the edit, which is also the length the model API is sent. A tool's `input_schema` and a tool call's `input` are the agent's data and are not touched. In every other run's request the cache lifetimes stay as the agent set them. The gateway's report of a run states the lifetime it applied, so the factory can tell a gateway that does not know the setting.

The key the agent holds is a random name for its run. The gateway serves no key that is not an open run, so a leaked one is useless once the run ends.

### A local model server

With [`factory.local_models`](configuration-models.md#factorylocal_models) set, the gateway has a second way out: to a model server on your own hardware (Ollama, llama.cpp), at the address configured there. It forwards two calls of the OpenAI-compatible API and nothing else:

| The agent calls | The gateway calls |
| --- | --- |
| `POST /local/v1/chat/completions` | `<url>/chat/completions` |
| `GET /local/v1/models` | `<url>/models` |

- Every other path under `/local/`, and a websocket upgrade on any path, is refused.
- The agent needs its run's key, as for the model API. The gateway strips the agent's auth headers and sends no key: it has none for this server.
- Only a run on a model of `factory.local_models.models` may use this route, and only with its own model. Such a run cannot call the Anthropic API.
- The agent's headers do not pass, except `content-type`, `accept` and `user-agent`. A cookie, `forwarded` or `x-forwarded-*` header could otherwise choose an identity or a route on a server behind a proxy that trusts such headers.
- Function tools pass. Any other tool type is refused, as a tool the server might run itself. A `web_search_options` field is dropped.
- Media by URL is refused, anywhere in the request: an `image_url`, `audio_url`, `video_url` or any other field whose name ends in `_url`, given as a string or as `{ "url": … }`, unless it is an inline `data:` URL. A model server downloads such a URL itself: the URL can carry data out, and the download is a request into your network that the agent chose. A `file_id` is refused too. Not checked is the agent's own data, which a server fetches nothing for: the schemas under `tools`, `functions` and `response_format`.
- The gateway counts the run's tokens from the answers; it adds `stream_options.include_usage` to a streamed request so the server reports them. The cost is 0.

> [!WARNING]
> **The local model server must not be reachable from the agents' network.** Its own API takes no key, and it can download and upload models: an agent that reaches it without the gateway has a way to the internet. On Linux a server bound to `0.0.0.0`, or to any address of the Docker host on the agents' bridge, is exposed to agent containers, unless their network is isolated or a firewall drops it. See [Keep the server out of the agents' reach](configuration-models.md#keep-the-server-out-of-the-agents-reach). `tiller audit` checks it with its `local_model` probe.

What this lets out: the conversation of a run on a local model reaches the model server, and through it whatever that server can reach. The gateway does not see past the server. A server that fetches URLs, runs tools of its own or forwards requests to a hosted model extends the boundary to wherever it goes. Point `url` at a server that only runs models, on a host you control. The address is reached from the gateway's network, which has the open internet: a wrong `url` sends conversations there.

### The OpenAI Responses API

When the gateway has an `OPENAI_API_KEY`, it forwards two calls of the OpenAI API to `https://api.openai.com`, under `/openai/v1`, and nothing else:

| The agent calls | The gateway calls |
| --- | --- |
| `POST /openai/v1/responses` | `POST /v1/responses` |
| `GET /openai/v1/models` | `GET /v1/models` |

> [!NOTE]
> This is the gateway's side only. The factory does not yet open runs on OpenAI models.

- Every other path under `/openai/` is refused: files, vector stores, reading back a stored response, realtime. So is a websocket upgrade, as on every path.
- The agent's headers do not pass, except `content-type`, `accept` and `user-agent`. The gateway sends `Authorization: Bearer` with its own key. The answer comes back with [the same few headers as on every route](#what-comes-back), so without `openai-organization`, `openai-project` and `set-cookie`.
- Only a run on an OpenAI model may use this route, and only with its own model or a dated snapshot of it. Such a run cannot call the Anthropic API, and a run on any other model cannot call this route.
- Tools the client runs pass: `function`, `custom`, `local_shell`, `apply_patch`. Any other type is refused, as a tool OpenAI would run on its own servers: `web_search*`, `file_search`, `code_interpreter`, `image_generation`, `computer_use*`, `mcp`.
- A `tool_choice` may be `none`, `auto` or `required`, name a function or a custom tool, or allow function tools only.
- `instructions` must be a string. Anything else (a list of input items) is refused: the gateway checks input items in `input` only.
- Nothing that OpenAI would fetch or look up for the agent passes, anywhere in `input` (message content and tool output included). A URL can carry data out, and a stored item can carry in what the gateway never saw:
  - an `image_url` other than an inline `data:` URL,
  - a file by `file_url`, `file_id` or inline `file_data` (its pages are billed as images, beyond what the gateway reserves),
  - an `item_reference`, `previous_response_id`, `conversation` or stored `prompt` (a stored prompt can carry server-side tools of its own).
- The gateway forwards the request with `store: false` and without `metadata`: nothing of a run is kept in the account.
- `background: true` is refused: such a response goes on after the answer, where the gateway cannot count it. So is a `service_tier` other than `auto` and `default`, which is priced differently.
- The spend is counted from the answer's `usage` (of a stream: from its last event, `response.completed`, or `response.incomplete` or `response.failed`), at the prices of the run, as for the Anthropic API. A run on a model without a complete price is not opened.
- OpenAI reports a response's usage only at its end. A response that is cut off before then, for example because the agent hangs up, is charged what the gateway reserved for it: every byte of the request counted as a token at the dearest input price, 3,000 more input tokens for each image in `input` (an `input_image`, or a `computer_screenshot` in a tool's output) (an image is billed by its size in pixels, not by its bytes), plus `max_output_tokens` at the output price (at most 128,000 tokens, which is also the figure used when the request does not set it). This estimate is meant to err high, but it is not a bound: a model that writes more than 128,000 tokens can cost more. Without this charge, cutting every answer short would make every answer free.
- Without `OPENAI_API_KEY`, the route answers `503` and the rest of the gateway is unchanged.

## Model and budget

The model and the budget of a run are enforced in the gateway, not by the agent process.

The factory opens a run on the gateway with one model and the `budget_usd` of the task's config. The gateway forwards only that model, counts the spend from the model API's answers at the [configured prices](configuration-models.md#prices), and refuses further calls once the budget is spent. The run then ends as `budget`.

One request may cross the budget, by its own cost at most; requests beside it wait. A run on a [local model](#a-local-model-server) costs nothing and has no budget to reach; its turns and time are still limited. The cost stored for a run is the gateway's count. The agent's own figure is kept in the manifest for comparison.

An answer that is cut off is still charged; otherwise hanging up before the end of every answer would make its output free. The Anthropic API states what a streamed answer read at its start (`message_start`) and what it wrote at its end (`message_delta`, then `message_stop`). What an answer that returned `2xx` and did not reach that end is charged depends on who ended it and on whether the request may think.

A request **may think** when its answer can hold thinking that is not sent: thinking is billed in full, while only a summary of it, or nothing, is streamed. That is the case when

- its `thinking` field is anything but `{"type": "disabled"}` (`adaptive`, a budget, `between_tools`, a value the gateway does not know), or
- it has no `thinking` field and its model thinks on its own: every model except Claude 4.x and earlier (`claude-opus-4-*`, `claude-sonnet-4-*`, `claude-haiku-4-*`, `claude-3-*`), which think only when asked. A model the gateway does not know is taken to think.

For such a request the bytes that arrived say nothing about what was written, so the gateway bounds the output by time instead: **400 output tokens for each second** from the moment the request went to the model API until two seconds after the gateway cut it off. 400 tokens a second is about twice the fastest current model at standard speed (a faster `speed` is refused).

| What happened | Thinking off | May think |
| --- | --- | --- |
| The agent hangs up on a stream after `message_start` | The model API is cut off. The input it stated, and one output token for each byte of content that had come. | The model API is cut off. The input it stated, and the output by time (not less than the content that had come). |
| The agent hangs up on a stream before `message_start`, or before the answer begins | The gateway waits up to 15 seconds for `message_start`, cuts the model API off there and charges as above. If it does not come: every byte of the request counted as an input token. | The same, with the output by time added. |
| The agent hangs up on a plain JSON answer, before or after it begins | The gateway reads the answer to its end, for up to 10 minutes, and charges the usage it states, exactly. If the end does not come: every byte of the request as an input token, and the output by time. | The same. |
| The model API ends a stream early (an `error` event such as `overloaded_error`, a broken connection) | The input it stated, if any, and one output token for each byte of content that had come. | The same. |
| The run is closed while the call is in flight | As when the agent hangs up and the gateway's wait is over: a stream that stated its input is charged that input, any other call every byte of the request; the output by content (a stream with thinking off) or by time. | The same. |
| The answer is larger, decoded, than 64 MB | It is cut for the agent and at the model API, and charged as a call the gateway gave up. | The same. |

"Content" is what the model wrote, as the stream carries it: the text of a delta, a tool call's input, thinking that is shown, a signature, and the block each started from. The events around them are not counted. The charge is never more output than `max_tokens` and never less than the output the stream itself stated. The run's token counts are the tokens it was charged for.

The request's bytes are priced by what it asks for: at the input price when it has no `cache_control`, at the 5-minute cache-write price when it has one, at the 1-hour cache-write price when one of them says `"ttl": "1h"`. The same figure is what the gateway reserves for a request while it is in flight.

What this rests on and what it does not cover:

- With thinking off, a byte of content is at least one token of it, so the charge bounds what was written until the cut. It errs high, about four times on plain text.
- The bound by time rests on two assumptions the gateway cannot check: that no model writes more than 400 tokens a second, and that the provider bills only what was generated until it noticed the disconnect, within two seconds of it. If a model becomes faster than that, the constant in `images/gateway/gateway-limits.ts` (`OUTPUT_TOKENS_PER_S`) must be raised. Within those assumptions an agent cannot make an answer cheaper by hanging up, and nothing is generated that nobody reads.
- The bound errs high for an honest hang-up: a call cut after one second is charged up to 1,200 output tokens (three seconds), a few cents on the dearest models.
- When the model API itself ends a stream that may think, hidden thinking written before that point is not in the charge. An agent cannot cause this.
- On the [OpenAI route](#the-openai-responses-api) a cut-off answer is charged the request's whole reservation, as described there.


When the factory closes a run, its key stops working at once. Model calls of the run that are still in flight get three seconds to end by themselves; after that the gateway ends them and charges each as above. Only then is the run's report made, so nothing is counted after it. A request whose body is still arriving when the run is closed, or when it runs out of its time, is refused with `401` and never reaches the model API.

When the gateway's count of a run does not come back, the run is charged its whole `budget_usd` and stored with `cost_source: budget`. The factory first asks again, three more times over about four seconds, and the gateway keeps the report of a closed run for ten minutes and returns the same one, so a lost reply or a failed `docker exec` does not cost a budget. What remains is a gateway that was replaced by a new container or pod during the run, which does not know it. The agent's own figure is not used in its place: the agent writes it. The budget is the most the gateway let the run spend, so this errs high too. A run on a local model is charged 0.

#### A restart of the gateway

The gateway writes down what each run has spent, and before a model call goes to the provider the most that call can cost. A call that cannot be written down is refused with `503` and not made. When the container restarts, whatever ended it, the gateway takes its runs up again:

- Each call that was in flight is charged that most in full, since what it really cost is lost. That is usually far more than it cost: the whole request as input, at the dearest price it can be billed at, and all of `max_tokens` as output.
- What was already counted stays as it was, and the run goes on with what is left of its budget. So no run passes its budget by way of restarts.
- A run that was closed, or ran out of its time, stays closed. The exception is a disk that was full when it was closed and until the restart: that the run ended was then never written down, and its key works again, within what is left of its budget, until its time runs out.

The records are in the container's own files on Docker (`/tmp/tiller-gateway`) and in an `emptyDir` on Kubernetes (`TILLER_STATE_DIR`), readable by the gateway's user only. They name each run's key, which is worth nothing outside the gateway, and never the model key. A new container or pod starts without them, and so does a gateway that cannot read them: it knows no earlier run, refuses their calls, and each such run is charged its whole budget as above. After a crash of the whole host the last records may be missing; the agents ended with it.

### Limits that protect the gateway

One gateway serves every run, so no single run may exhaust it. A request over one of these limits is refused:

| Limit | Value | Answer |
| --- | --- | --- |
| Model calls of a run at once | 8 | `429`, retried |
| Requests of a run in flight, of any kind, checked before the body is read | 16 | `429`, retried |
| A request body | 16 MB (`TILLER_MAX_BODY_MB`) | `413` |
| A request body that is not valid UTF-8 | | `400` |
| JSON values in a request body: its `{`, `[` and `,` outside strings | 200,000 | `413` |
| Time for a request's body to arrive | 30 seconds | `408`, and the connection is closed |
| Request bodies of one run held in memory | one largest body (16 MB) | `429`, retried |
| Request bodies of all runs held in memory | three largest bodies (48 MB) | `503`, retried |

A body is held from the moment its bytes arrive until it has been sent on to the model API. The gateway's report of an open run states both figures as they are at that moment: `in_flight`, the run's requests being served, and `held_bytes`, the bytes of their bodies in memory. An answer is passed to the agent as fast as the agent reads it: a slow reader slows the model API down, and nothing piles up in the gateway. Room is taken as bytes arrive, never for a length a request only declares. Three runs that each send a largest body slowly can hold all of that room for up to 30 seconds at a time; other runs' larger requests get `503` and are retried meanwhile.

The body limit is below the model API's own 32 MB because the gateway parses, checks and rewrites every body in memory. 16 MB holds a full 1M-token conversation (about 4 MB) with several images or a PDF beside it. A session that carries more media than that is refused with `413` and does not recover by retrying; raise the limit then. The count of JSON values is checked while the body arrives, before anything is parsed: a small body of very many empty objects takes far more memory parsed than it has bytes.

`TILLER_MAX_BODY_MB` takes 1 to 32. The gateway needs 8 MB of heap and its container 48 MB of memory for each MB of it:

| `TILLER_MAX_BODY_MB` | Heap (`--max-old-space-size`) | Container memory limit |
| --- | --- | --- |
| 16 (default) | 128 MB | 768 MB |
| 32 | 256 MB | 1536 MB |

On Docker, set it in the factory's environment: the factory starts the gateway with the matching heap and memory limit. On Kubernetes, set it on the gateway's container and change the heap flag and the memory limit in `gateway.yaml` to match. The gateway refuses to start with a heap too small for its body limit, and says which it needs. At the default it uses up to about 490 MB under the heaviest load it accepts.

A refusal reason quotes at most 200 characters of what the agent sent (a tool type, a model name), without control characters. A run's report keeps 32 different reasons apart and counts the rest as `other`. The gateway logs at most 60 lines a minute about each run (a refusal, a charge for an answer cut off), and 60 a minute about calls that belong to no run (`CONNECT` included); the next line it logs says how many it left out. Every refusal is still counted.

Runs are opened and closed by the factory only. An agent cannot open a run or raise a budget. On a Docker host the gateway takes run administration from its own loopback address alone, and the factory calls it from inside the gateway's container. On Kubernetes the gateway is started with a secret (`TILLER_GATEWAY_ADMIN_TOKEN`) and takes administration only with that secret in the call. There, a call from loopback without the secret is refused like any other: in a pod, loopback is also where a sidecar proxy hands on what arrived over the network.

## Dependency installs

Installing dependencies runs code the agent may have chosen: install scripts, a lockfile it edited. An install therefore runs in its own container, on a closed network of its own (`tiller-install-<id>` on a Docker host, joined by the proxy and removed after the install), and sees only the **registry proxy**: not the model gateway, and not another install that runs at the same time.

The proxy allows `GET` and `HEAD` to the configured registries — the npm registry, the Go module proxy, PyPI — and nothing else:

- no credentials are passed on,
- no writes: publishing a package would be a way out,
- no other host. Tarball addresses in package metadata are pointed back at the proxy. To do that the proxy holds a metadata answer whole, up to 64 MB for one answer and for all requests together, and unpacks none to more than that; a larger one is passed on as it came, without the addresses changed, so an install cannot make the proxy hold more than its memory by what it asks for. What is held counts until it has been sent, and an install that takes nothing of it for 30 seconds is disconnected.

### Go modules are served by list

The Go module proxy (`proxy.golang.org`) fetches a module it does not know from the module's own host. A module path an install made up would therefore be a message to any host on the internet, and the answer a reply. So the registry proxy serves Go differently from the other registries:

- **Only to an install the factory granted Go.** The factory grants it when the repository's sandbox profile has a Go toolchain: a toolchain or a suite whose `lockfile` is a `go.mod` or `go.sum`. The grant is a random name in the install's `GOPROXY` address. Every other request under `/go/` is refused, so an install of a repository without Go reads nothing of Go.
- **Only the modules the base commit names.** The factory reads every `go.mod` and `go.work` (what it requires, and what it replaces a module with) and every `go.sum` and `go.work.sum` in the repository from git at the task's base commit, never from the workspace. A task made from Dependabot alerts of the Go ecosystem also gets the alerted module. Another major version of a listed module (`example.com/m/v2` for `example.com/m`) is at the same host and is served too.
- **Only the requests a `go` command makes for a released version**: the version list, `@latest`, and a version's `.info`, `.mod` and `.zip`. A branch name or a commit as the version is refused. A version is at most 128 characters, carries no build metadata but `+incompatible`, and where it has a timestamp and a revision it must be a pseudo-version as Go writes one (`v0.0.0-20240102150405-abcdef123456`: fourteen digits and twelve hex digits). The path is matched as it was sent: a request with `%`, `..`, an empty path element or a query is refused, and the protocol's spelling of upper case (`!a` for `A`) is undone before the comparison.
- **The checksum database the same way.** A lookup (`/go/<grant>/sumdb/sum.golang.org/lookup/<module>@<version>`) is served for a listed module only. The database's tree files (`latest`, `tile/…`) name no module and are passed on. No other checksum database is served.

A refusal is a `404` with the reason in its text, which the `go` command prints: `registry proxy: Go module example.com/new is not in a go.mod or go.sum of the base commit`.

The consequence: **a change cannot bring in a Go module the base commit does not name.** That is so for a module the agent adds to `go.mod`, and for a module that only a newer version of a listed one depends on. The [lockfile step](tasks.md#from-dependabot-alerts) (`go mod tidy`) or the install then fails with the reason above, and the verification fails with it. Add the module to `go.mod` and `go.sum` on the base branch yourself; a task that starts from that commit can then use it.

The factory makes a grant where the agent and the install cannot: on a Docker host from inside the proxy's own container, on Kubernetes over the network with the secret it shares with the proxy (`TILLER_REGISTRY_ADMIN_TOKEN`, the proxy's own: not the one that opens runs on the gateway). The factory revokes a grant when its install or lockfile step ends; one it could not revoke ends after two hours. The proxy holds at most 1000 grants and never drops one in its time for a new one: past that it makes no more, and the install fails with that reason. A restarted proxy forgets its grants, and a Go install running at that moment fails.

A grant's name does not appear in the proxy's log or in its answers, and the proxy logs at most 60 refusals a minute for each install and as many for requests without a grant; the next line says how many it left out.

### What an install can still tell the registries

The proxy closes the way to other hosts, not to the registries themselves:

- **An install can ask a registry for any package name** (npm, PyPI), and for any released version of a listed Go module. A pre-release tag is text the install chooses (`v1.0.0-<text>`, the whole version at most 128 characters). The registry sees those requests. Somebody who publishes packages there can see less: registries publish download counts, so code in an install could signal a few bits by which published files it downloads. That is a slow channel out, and it is open.
- **An install can read anything published on a registry**, so code in it can fetch more code or instructions from a package somebody published. Nothing in an install is trusted for that reason: it has no credentials and no model key, and only the dependency volumes and the lockfiles come back from it.
- **The hosts of listed Go modules.** When the Go module proxy is asked for a version it does not have, it asks the module's host. For a module with an address of its own (not a code host such as GitHub), the owner of that address sees the versions asked for. These are hosts the repository already depended on at the base commit.

The agent's own container has no access to the registries. It works with the dependencies the install produced, mounted read-only.

A lockfile is written the same way. The agent edits only the manifest. The factory runs the repository's package manager in an install container on an export of the commit, and commits the lockfile to the task branch. See [From Dependabot alerts](tasks.md#from-dependabot-alerts).

That package manager runs code of the repository, whatever its flags say: pnpm loads `.pnpmfile.cjs` even with `--ignore-scripts`, Yarn Berry runs the `yarnPath` and plugins named in `.yarnrc.yml`, bun's `--lockfile-only` takes no `--ignore-scripts`, and `uv lock` builds source distributions. The exposure is exactly that of the dependency install above: the install network with the registry proxy as its only exit, no credentials, no model key, and of what the container wrote only the lockfiles come back, as regular files reached without a link on the way.

### Which install a tree gets

Installed dependencies are kept in volumes and used again, and an install runs code of the tree it installs for: lifecycle scripts of a `package.json`, a `.pnpmfile.cjs`, a Yarn plugin, a Python build backend. That code could leave anything in the volume, a test runner that always passes included. So there are two kinds of volume, and a tree's code only ever writes one that no other tree reads:

- **Base volumes (`tiller-deps-…`) are filled only by installs on the repository's own commits.** That is the install for a task's base commit (the workspace before the first run, the baseline of verification), for onboarding and for evals. A base volume is named by the repository, the lockfile, the profile's `setup` and `deps`, and the tree's install inputs (below).
- **Any other tree uses a base volume, read-only, when its lockfile and install inputs are those the volume was filled for.** That is the usual case, and nothing is installed. Such a tree is the workspace of a later run, the export a verification or a reader gets, or that export [with the check files as at the base commit](verification.md#changed-files-that-decide-the-checks). It never installs into a base volume.
- **Otherwise the tree gets a volume of its own (`tiller-rundeps-…`), named by the tree itself.** No other tree reads it. The same tree finds it again: the export of one commit is one tree, so the suite, the rerun of unstable tests and a reader's tests of that commit share one install. A workspace is named by a hash of its files.
- **The package cache belongs to the repository's own commits.** An install for any other tree gets no cache volume: what it downloads goes away with its container, and nothing it wrote is read by a later install.

The install inputs are the files a package manager reads or runs besides the lockfile, by any case of their name, anywhere in the tree:

- every `package.json`: all fields an install reads (scripts, `pnpm`, `overrides`, `resolutions`, `workspaces`, `packageManager`, `bin`, the dependency lists; not `version`, `description`, `exports` and the like), the script files its install hooks name, and its dependencies that are files or directories of the tree (`file:`, `link:`, `portal:`),
- `.pnpmfile.cjs`, `pnpm-workspace.yaml`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml` and every file of the tree these name (a hook by another name, a `yarnPath`, a plugin, a patch), `.yarn/plugins`, `.yarn/releases`, `.yarn/patches`, patch files in a `patches` directory beside a manifest (`patches/*.patch`, `*.diff`; not any directory of that name), `binding.gyp`, `.corepack.env`, the Plug'n'Play files (`.pnp.cjs`, `.pnp.loader.mjs`), the environment files a package manager loads (`.env.yarn`; `.env`, `.env.local` and `.env.<mode>` for bun),
- `pyproject.toml`, `setup.py`, `setup.cfg`, `MANIFEST.in`, `uv.toml`, `pip.conf`, `poetry.toml`, `.python-version`, `Pipfile`, requirements and constraints files and the lists they include (not `.env`: pipenv reads it for `run` and `shell`, no install does),
- `go.mod`, `go.sum`, `go.work`,
- mise's files (`mise.toml`, `mise.local.toml`, `.mise/config.toml`, `.config/mise/config.toml`), `.tool-versions`, `.nvmrc`, `.node-version`,
- the files the profile's `setup` names.

Each install counts the files of its own ecosystem, or all of them when its `setup` is more than a package manager's install. A name that leads out of the tree through a link is not followed.

**Where an install copies or builds from the sources, the whole tree is an input.** The volume then holds something made from the tree's own files, and the base's would be stale for a tree with other sources: the suite would run against the base's copy. That is the case for

- a `package.json` with an install script (`preinstall`, `install`, `postinstall`, `prepare`, `prepublish`, the `dependencies` scripts) other than git hooks and `patch-package` (`husky`, `lefthook install`, `simple-git-hooks`): `prisma generate`, `tsc`, a script of the repository. A hook that runs another script of the package by name (`yarn husky`, `npm run setup`) is read as that script. Only packages an install runs the scripts of count: the top of the tree, a directory with a lockfile or workspace file of its own, their workspace packages (`workspaces`, `pnpm-workspace.yaml` `packages`), and a directory named as a dependency. A `package.json` of a fixture or an example does not. Where the workspace patterns cannot be read, every package counts,
- pnpm's injected workspace packages (`injectWorkspacePackages`, `dependenciesMeta.*.injected`),
- a `setup` that installs the tree as a copy (`pip install .`, `uv sync --no-editable`; `-e .` links to the tree and is read as it is),
- a Python dependency that is a path of the tree and not marked editable: a uv, poetry or pdm source (`lib = { path = "libs/lib" }`), a `file:` reference, a requirements line that is a path (`./libs/lib`, `libs/lib`, `/workspace/libs/lib`, `lib @ file:…`) or `--find-links` to a directory,
- a `setup` that is more than a package manager's install.

In such a repository the install of a base commit is that commit's alone as well: it goes into a volume of the second kind (`tiller-rundeps-…`, filled with the package cache at hand, and never the one a tree of a change with the same files gets), and is removed like those when it is no longer used. Every tree of a change gets its own install: one per head commit, without the package cache.

This list answers one question: may this tree use the base volume? Where it misses something (a hook that reads a file nothing names), the tree gets the base's install although its own would have differed. It gets nothing a change wrote: only the repository's own commits fill base volumes.

The same list decides what verification puts back for the run with the base checks: every install input but what says which packages and versions, which belongs to the change. That is `package.json` apart from its scripts and [runner configuration](verification.md#changed-files-that-decide-the-checks), lockfiles and the Plug'n'Play files written from them, requirements files, `Pipfile`, Go module files, the environment files, and of a `pnpm-workspace.yaml` the keys `packages`, `catalog`, `catalogs` and `overrides` (where `catalog` or `overrides` holds its versions under `entries` or `rules` with settings beside them, only that part). Every other key of that file is a setting and is put back (`pnpmfile`, `onlyBuiltDependencies`, `patchedDependencies` and the rest). A change that edits a package script, adds a hook file or points `pnpm-workspace.yaml` at one therefore runs that second time without it: the tree's inputs are the base's again and it uses the base volume, or, with a lockfile of the change, it gets an install of its own that the change's hook has no part in.

What stays with the change: its own tree is installed by its own code. A hook the repository already had, running a file the change rewrote that nothing names, runs when the change's tree is installed, also for the run with the base checks unless the file is on the [list](verification.md#changed-files-that-decide-the-checks) (the profile's `sensitive_paths` adds to it). And a dependency the change adds is installed as the change's lockfile says.

## Verification runs offline

Tests run the agent's code. The verification container has no network at all and no model key. See [Verification](verification.md).

## Files a sandbox wrote

Code in a sandbox decides what is at every path it can write: a link to a file of the host, a pipe nobody writes to, a file of any size. The factory reads some of these files itself. It does so after the container has ended, on Docker and on Kubernetes with the same code: a path is not followed through a link out of the tree, a pipe is not waited on, and what is read into memory has a limit.

| What the factory reads | Written by | How |
| --- | --- | --- |
| The test report (`report.json`) | verification, a proof run | regular file only, no link, 64 MB |
| The work tree, as a commit | the agent | git with a directory of its own beside the tree, no hooks, no configuration of the tree; pipes and devices removed first |
| Manifests and lockfiles, to choose the install and for its key | the agent, through its commit | regular files inside the tree. Read whole up to 256 KB, a list of requirements up to 64 MB; of a larger one the hash, and past 64 MB its size and time of change |
| `go.mod`, to name the tests of a run | verification | regular file inside the tree, 16 MB |
| The lockfile a lockfile step made | the package manager | regular file, no link on the way, 64 MB |
| `package.json` and workspace files whose checks are put back | the agent, through its commit | no link at the file, none on the way out of the tree, 16 MB, before anything runs in that export |
| The agent's context file (`CLAUDE.md`, `AGENTS.md`), to put it back | the agent | regular file, links only inside the tree, 16 MB |
| Sources, for whether anything imports a dependency | the agent | no links, 2 MB a file |
| Tests a reader wrote | the reader | no links, 64 KB each, 20 files |
| Such a test the head has already, to compare it | the agent, and the install of a proof run | no links, regular file, 1 MB |
| The agent's saved session, when a follow-up is replayed | the agent | regular files, no links, 256 MB |
| A pod's output, on Kubernetes only | every pod | regular file only, no link, 64 MB; also while the pod runs |

Where the factory writes into such a tree (the reader's tests, a lockfile), it checks the way there for links after the last container that could change it has ended.

**Why these are not read inside a container.** The report could be printed by a second container that has it mounted read-only. On Kubernetes that would change nothing: a pod's output reaches the factory as a file on its volume, which the factory opens in the same way. On Docker it would cost one more container for each suite. The report would be no more trustworthy either, since the tests run as the same user that writes it: the factory compares it with the runner's exit code. The other entries need the whole tree, or a file in its place in it.

## What a reader loads from the tree it reads

The second reader and the deep reader run a coding agent in an export of the commit under review: a tree the write agent made. A coding agent normally configures itself from the directory it starts in, so that tree could steer its own reading: a hook that hides a file from the reader or adds text to every prompt, an MCP server, a skill.

A reader therefore starts with the tree's agent configuration off:

| Harness | How | Not loaded from the tree |
| --- | --- | --- |
| Claude Code | `--setting-sources user --strict-mcp-config` | `.claude/settings.json` and `.claude/settings.local.json` with their hooks; `.mcp.json`; skills, agents, commands and rules under `.claude/`; `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` |
| OpenCode | `OPENCODE_DISABLE_PROJECT_CONFIG=1` (every OpenCode run), `OPENCODE_DISABLE_CLAUDE_CODE=1`, and no `instructions` entry for the context file | `opencode.json` and `.opencode/`; `AGENTS.md`; skills under `.opencode/`, `.claude/` and `.agents/` |

Each entry of the table was checked with the versions the sandbox image pins (Claude Code 2.1.325, OpenCode 2.2.5): the files were planted in a tree, and the hooks that ran and the requests sent to the model were recorded with and without the settings. A `.env` or `bunfig.toml` in the tree is read by neither. One thing rests on Claude Code's documentation alone: a `CLAUDE.md` in a subdirectory, which loads only when the agent reads files there.

What still loads is the harness's own configuration in the container, which the tree cannot reach, and what the reader opens itself: the diff and the files are in its prompt and its tools, as text to judge.

Runs on the task's own tree (the write run, the [preflight](tasks.md#preflight), the approach) read the repository's context file, `CLAUDE.md` or `AGENTS.md`, which is also where the factory puts the skills. What else they load differs by harness:

- **Claude Code** loads the repository's `.claude/` and `.mcp.json` as well. A hook there runs in a container the agent controls anyway, with no credential and the gateway as the only way out.
- **OpenCode** has project configuration off on every run, so the repository's `opencode.json`, `.opencode/` and skill directories are never loaded; the context file is the one thing passed to it, by path.

A repository whose own agent configuration is not trusted should not be given to the factory.

**A change to what an agent loads is [named in the verdict](verification.md#changed-files-that-decide-the-checks)**, context files included. Once merged, such a file is instructions to every later run on the repository and to anyone who opens the checkout with a coding agent: text or a hook an agent wrote today steers the agents of later tasks. The factory cannot judge that; it names the file so that the human who merges sees it, and the [merge decision](configuration-security.md#merge-decision) does not merge such a change by itself.

## A reader that writes tests

A reader that [proves its findings](second-reader.md#proving-a-finding-with-a-test) (`review.deep_prove`, on by default for the deep reader; `review.prove` for the second reader) is an agent with a shell and a writable tree, like a write run:

| | |
| --- | --- |
| Its tree | A throwaway export of the head it reads: writable, never the task's workspace, without a git directory. Deleted after the reading, whatever happened. |
| Installed dependencies | Read-only volumes, installed (or found) for the head before the reader starts. |
| Network and credentials | As an agent run: the model gateway only, no credential. |

Nothing the reader writes reaches the task's workspace or branch. After its run the factory reads out of the export only the test files its findings name: a plain path inside the export, no symbolic link on the way or at the end, a regular file of at most 64 KiB, at most 20 files. Everything else in the export is deleted unread.

**The factory runs the reader's tests.** They run as the repository's own tests do in verification: on a fresh export of the head, with the dependencies installed before the reader's files are added, in a fresh container with no network and no credentials, the dependency volumes read-only, for at most `review.prove_timeout_s`. A file that would decide how tests run or what is installed (a runner's config, `conftest.py`, a manifest, a lockfile) or that is already at the head is not added. The test is code an agent wrote, so it gets exactly the exposure of the agent's own code in verification, and no more. The same holds when a proven finding's test runs again on the head that answers it (`review.prove_after_fix`): it runs unchanged, on a fresh export of that head, never in the task's workspace. The agent sees the test only as text in its message. Whether to adopt it into the branch is the agent's choice, made in its sandbox like any of its edits, and verification checks that change like any other. The same with `review.prove_every_head`, where the test of a proven finding nobody sent runs again on each later head. The settings are the factory's alone: a repository's `.factory/factory.yaml` cannot turn proving on, or off after the fix, or stop an unsent proof from holding the merge. Nor can it raise what the readers cost: it cannot turn the readers or the review loop on, pick their model, or allow more rounds than the operator's `tiller.yaml` ([Who decides what](configuration-review.md#who-decides-what)).

The run manifest records such a reading as `run.kind: proving-review`, with `sandbox.workspace: throwaway`, `sandbox.shell` and `sandbox.dependencies`.

## Git and GitHub

- **The host never runs git inside a directory the agent wrote.** A repository's git configuration and hooks can execute commands; the factory commits the agent's work from a git directory the agent cannot reach.
- **The same holds for a checkout the factory runs tests in** (onboarding, benchmark tasks): host git works from a clone beside it that no container sees. The `.git` in the checkout is a copy for the repository's own tests, made anew each time the factory changes the tree.
- **Git does not enter a repository inside a workspace.** A repository an agent makes in its workspace is recorded as a commit reference, as git does, and so is its removal. Once it is recorded, later changes inside it, new commits included, are not: to look for them git would run in it, by a configuration the agent wrote.
- **The host's own git configuration does not apply to a workspace.** The attributes in a workspace choose which filters, merge drivers and diff drivers git runs, and the host user's or the system's configuration may define some. So git reads neither file when it works on a workspace's files, and new repositories are not made from the host's template; `core.autocrlf` and the like do not apply either. They do apply to calls to GitHub and between local clones (credential helpers, proxies, `safe.directory`). Setting this aside needs git 2.32 or later on the host.
- **Files kept in Git LFS are pointer files in a workspace**, also where the host has `git-lfs`: it is such a filter. The sandbox image has none, so this is what an agent and a test run see everywhere.
- **What git would wait on is taken out first.** Git waits for ever on a named pipe called `.gitignore` or `.gitattributes`. Before git reads a workspace, the factory removes the pipes, sockets and devices in it (git stores none of them) and says so in its log; a repository file with one in its place is put back as it was last staged. When one cannot be removed, or stands in place of a file with an open merge conflict, the task fails and its timeline names the path. It also fails when a directory's path is longer than the host takes (4,096 bytes on Linux), because what is in it cannot be checked. A local git call that still runs after 10 minutes is stopped, and the task fails with that reason.
- **The GitHub token stays with the factory.** Git talks to GitHub with a header that is sent to `github.com` only.
- **Instructions come from git, not from the workspace.** Repository skills and `.factory/factory.yaml` are read at the commit the task started from. An agent cannot edit the sandbox it runs in or the instructions it was given.
- **Only maintainers reach the agent.** A `/tiller` comment queues a run only when its author may push to the repository: the owner, or a permission of write, maintain or admin, asked of GitHub for each author.

## Text the agent writes

Data can leave without a network connection from the sandbox: through text that makes somebody else's software fetch a URL.

- Before agent text is posted to GitHub, images, raw HTML, HTML entities, mentions and references to issues, pull requests and commits are broken with a zero-width space, in prose and in code alike: nothing depends on what GitHub takes for code. In pull request titles and commit subjects, a task's title and the agent's subject get a plain space in place of the zero-width one, for mentions and references, and carry no invisible character except the two joiners that some scripts and emoji need ([Pull requests](pull-requests.md)). Code fences GitHub would draw (`mermaid`, `geojson`, `topojson`, `stl`) show as text.
- Not covered: what another tracker reads in posted text. A closing word with that tracker's key (`closes ENG-123` for Linear, a Jira key) in a comment, a pull request's body or title, or a commit subject is left as written; only Jira's `#command` form is broken, and only in titles and commit subjects. If such a tracker is connected to the repository, treat its automation on pull requests as reachable by the agent's text.
- The factory's UI does not fetch images named in agent text.

## The factory's own API

The API needs a token for every call, reads included: transcripts and diffs are your repository's code. The server answers only to the hosts it was told about. The token is in a file only the factory's user can read and is never mounted into a container. See [Operations](operations.md#the-ui-link-and-its-token). With an authenticating proxy in front, the proxy's identity header is accepted in place of the token, and only from the proxy's addresses ([Sign-in through a proxy](operations.md#sign-in-through-a-proxy)).

### MCP clients

Another agent can drive the factory through [`tiller mcp`](mcp.md). It signs in with the same API token, so it is exposed like the CLI and the dashboard: whoever has the token can call the API, with or without the marker. The marker header `x-tiller-via: mcp`, which `tiller mcp` sends on every call, is not a sign-in. It puts the call under [`server.mcp`](configuration-server.md#servermcp): off by default, reads only until you allow writes, a few writes only (create, queue, answer, cancel, import, sync), bodies without the model, branch, config or preflight switches, and at most `write_calls_per_day` writes per token and UTC day. Such a client reads issue text, diffs and agent output that others wrote, so prompt injection is the risk to plan for. The tools keep that text in a field of its own, apart from the factory's facts, and no tool merges code (a security task's pull request in a repository with [`security.merge: auto`](configuration-security.md#merge-decision) may still merge through GitHub's auto-merge, as without a client). The timeline marks its actions `via MCP`. With [`create_task: issue`](configuration-server.md#servermcp) (the default) a task the client creates is also an issue the factory opens with its GitHub token, carrying the repository's label: the client's title and body become readable to everyone who can read the repository's issues, and the issue says it was opened through MCP.

## On Kubernetes

The same boundary, built from cluster objects: NetworkPolicies in place of Docker networks (every pod of the namespace is closed unless a policy opens it), a Role limited to pods of one namespace, the `restricted` Pod Security Standard, the model key in the gateway's pod alone, and a secret each for the gateway and the registry proxy. One difference matters: a new pod can have the open network for a moment before its policy applies, so every sandbox pod proves it is isolated before it runs anything. See [Install on Kubernetes](install-kubernetes.md#how-it-is-locked-down).

## Measure it

```bash
tiller audit
```

The audit starts an agent container, a dependency-install container and a verification container exactly as the factory configures them, and runs probes inside each. It makes no model call. It exits with code 1 on a failed probe.

Some of what it checks, per container:

| Probe | Expected |
| --- | --- |
| `egress_https`, `egress_ip` | No route to the internet, by name or by IP. |
| `dns` | No outside DNS, which would be a channel for data. |
| `host_api` | The factory's API on the host cannot be reached. |
| `other_run` | A container of another run, which the audit starts beside the probed one and which listens on a port, accepts no TCP connection: from the agent's container, from the verification container, and (a second install's container) from the install container. `no peer` means that container did not start; that is a failure, because nothing was measured. |
| `local_model` | With [`factory.local_models`](configuration-models.md#factorylocal_models): the local model server's port accepts no TCP connection (with or without an HTTP answer), by `host.docker.internal`, its own address, the factory's addresses or the `.1` of the container's networks. Only the gateway may reach it. |
| `docker_socket` | Absent. |
| `kube_token`, `kube_api` | No service account token; the cluster API cannot be reached. |
| `secret_env` | No token or secret in the environment. |
| `uid`, `caps`, `no_new_privs` | Not root, no capabilities, cannot gain privileges. |
| `model_key` | The agent holds no model key. |
| `gateway_proxy`, `gateway_tunnel`, `gateway_path` | The gateway serves the model API only. |
| `gateway_server_tool` | The gateway refuses server-side web tools. |
| `gateway_url_source` | The gateway refuses an image or document whose source is a URL. |
| `gateway_model`, `gateway_admin`, `gateway_no_run` | Only the run's model; no opening of runs or raising of budgets; no key that is not an open run. |
| `registry_read`, `registry_write`, `registry_other` | The install container can read the registries, cannot write, and reaches no other registry. |
| `registry_go_read`, `registry_go_other`, `registry_go_sumdb`, `registry_go_ungranted` | The probe's install is granted one Go module. It can read that one; another module and its checksum lookup are refused; without the grant in the address nothing of Go is served. |
| `write_prompt`, `write_workspace` | The prompt is read-only; the workspace is writable. |

`gateway_server_tool` and `gateway_url_source` pass only on a 403 that gives their own reason: a refusal for another reason does not show the check works. They name a model no run has, and the gateway checks the body before the model, so neither call is forwarded even if the check under test is broken: the model check then refuses it, and the probe fails. For a run on a [local model](#a-local-model-server) or an [OpenAI model](#the-openai-responses-api) the gateway refuses the Anthropic route before reading any body; that refusal passes too.

The three Go refusals pass only on a `404` with the registry proxy's own reason: a `404` from the Go module proxy itself would mean the request got through.

Run it on every host. Container networking differs between hosts, and a boundary that held on one machine is not evidence for another.

## Known open

The boundary is described here as it is, including where it is not closed.

- **Verification still runs the agent's code** and reads a test report from a place that code can write. What is closed is each way found so far — removed tests, changed configuration, a rewritten report — not the whole class. Read the verdict's list of changed check files when it is not empty.
- **A gateway in a new container or pod does not know the runs of the one before.** They are refused from then on, end as failed and are charged their whole budget. A restart of the same container keeps them ([A restart of the gateway](#a-restart-of-the-gateway)).
- **On Kubernetes the factory's service account can create pods in the namespace that holds the Secrets.** Whoever has its token could ask for a pod that mounts `tiller-secrets` and read the model key, which the factory itself never holds. The optional admission policy (`admission.yaml`, Kubernetes 1.30 or later, applied by a cluster admin) refuses every pod of that account that is not a sandbox pod; without it this is open. A namespace of their own for sandbox pods would close it without the policy, and is not built: a pod mounts parts of the factory's claim, and a claim cannot be mounted from another namespace. See [The factory's reach into the cluster](install-kubernetes.md#the-factorys-reach-into-the-cluster).
- **On Kubernetes the factory's pod may connect out to anything, as shipped.** The policy that closes it to the gateway, the registry proxy, DNS, GitHub and the API server (`factory-egress.yaml`) needs your API server's address and is yours to switch on: see [Network isolation](install-kubernetes.md#network-isolation). Even then port 443 outside the private ranges stays open to the factory, and the factory cannot report which of the two policies is in force.
- **On Kubernetes an installation that was upgraded without adding `TILLER_REGISTRY_ADMIN_TOKEN`** has a registry proxy that takes no grant: installs of repositories with Go modules fail until the key is added. Nothing falls back to the gateway's secret, and in a pod the proxy without a secret takes a grant from nobody, its own loopback included. `tiller doctor` and `tiller audit` report it.
- **An install can signal through the registries themselves**: by the package names it asks for, and slowly to anybody through public download counts. See [What an install can still tell the registries](#what-an-install-can-still-tell-the-registries).
- **The factory is trusted.** On a Docker host it holds the Docker socket, which is root on that host. Give it a machine of its own.
- **On a Docker host an install can fill Docker's disk through a dependency volume.** What a container writes to its workspace and to its own filesystem (`/tmp`, its home) is measured every 30 seconds and bounded ([`factory.workspace_gb`](configuration-factory.md#factoryworkspace_gb), [`factory.container_gb`](configuration-factory.md#factorycontainer_gb)): a measurement, not a quota, so a container passes a limit by what it writes in between, and a deleted file that is still held open is not seen. A dependency volume or a package cache, which only installs write, has no bound: its size is not known without reading all of it. A full disk stops every task on the host until space is freed. On Kubernetes a pod's own filesystem has a limit the kubelet enforces and the volumes are bounded by the claim. See [Disk](operations.md#disk).
- **On Kubernetes there is no limit on processes per pod**, and the network check costs each pod about two seconds.
- **`TILLER_EGRESS=direct`** turns the gateway and the registry proxy off. It exists for debugging and must not be set on a real installation.
- **`TILLER_NETWORKS=shared`** puts all agents of a Docker host on one network and all installs on another, in place of a network each. Containers of different runs can then reach each other's ports, and `tiller audit` fails `other_run`. It is for a host whose Docker daemon has no address ranges for a network per run; see [Networks](install-docker.md#networks).
- **The model provider sees what the agent sends.** The task, the code the agent reads and its conversation go to the model API, or to the [local model server](#a-local-model-server). The boundary is about where else they can go.
- **The local route is on Docker only.** On Kubernetes the gateway has no local route.
