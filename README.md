# codetiller

CI/CD for work done by AI coding agents. codetiller sits between your issue tracker and an existing coding
agent, and treats the agent as an untrusted, sandboxed worker:

```text
issue → preflight → queue → ephemeral container + persistent workspace → agent
→ verification in a fresh container → draft PR → human review → agent resumes on feedback → merge (human)
```

- A task is not a run: a task survives many runs, questions and review rounds.
- The factory owns every credential. The agent container reaches one thing, a model gateway that adds the
  API key, counts the spend and enforces the budget.
- "Done" is decided by plain code: the repository's tests and checks, run in a container the agent never
  touched.
- Every run is eval data, and a change to a skill or a config ships only with a measured comparison.
- Another agent can drive it: `tiller mcp` lets Claude Code or a supervisor create tasks (as tracker issues),
  queue them and read results through the same API, under limits of its own. It cannot merge. See
  [`docs/mcp.md`](docs/mcp.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/architecture/architecture-dark.svg" />
  <img src="docs/architecture/architecture/architecture-light.svg" alt="codetiller architecture: the factory holds the credentials; the agent, install and verification containers run untrusted code and reach only the model gateway, the registry proxy or nothing" width="100%" />
</picture>

Interactive versions of this and the task pipeline, with the code each part comes from:
https://codetiller.ai/architecture ([sources](docs/architecture/README.md)).

Documentation: [`docs/`](docs/index.md), published at https://codetiller.ai/docs.
Start with the [quickstart](docs/quickstart.md), the [concepts](docs/concepts.md) and the [FAQ](docs/faq.md).

## Status

Young. The path from a task to a verified draft pull request is tested end to end on Docker and on
Kubernetes. What works today and what is not built yet: [`docs/status.md`](docs/status.md).

## Install

One Linux machine with docker and `docker compose` v2:

```bash
mkdir tiller && cd tiller
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/install.sh
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/compose.yaml
sh install.sh            # TILLER_HOME=/var/lib/tiller TILLER_PORT=4317 TILLER_URL=https://tiller.example.com
# put ANTHROPIC_API_KEY (or OPENAI_API_KEY) and TILLER_GITHUB_TOKEN into $TILLER_HOME/.env, then:
docker compose restart
docker compose exec tiller tiller doctor
docker compose exec tiller tiller repo add <owner/name>
```

The script pulls the published images (`ghcr.io/tt-labs/codetiller-factory`, `codetiller-base`; amd64
and arm64); nothing is built on the machine.

The factory's container holds the docker socket, which is root on that host: give it a machine of its own.
Details: [Docker](docs/install-docker.md),
[Kubernetes](docs/install-kubernetes.md),
[trust boundary](docs/trust-boundary.md).

## Layout

```text
packages/core     engine: factory/ (tasks, runs, pull requests), sandbox/, verify/, store/, evals/ (benchmarks)
packages/cli      the `tiller` CLI
packages/server   HTTP API (Hono) over the store and run artifacts
packages/web      dashboard (React + Vite)
images/base       sandbox image: agent CLI, Node, Go, Python
images/gateway    model gateway and registry proxy (plain Node, no dependencies)
images/factory    the factory itself as an image
deploy/           compose file and install script; deploy/kubernetes = manifests
defaults/         what an installation starts with: agent configs, prompt templates, skills,
                  and tiller.example.yaml to copy into a working dir
docs/             the documentation, plain Markdown (codetiller.ai renders it)
```

Benchmark datasets and the evidence of past comparisons live in a separate repository,
`codetiller-benchmarks`.

## Development

Node ≥ 22, pnpm, Docker.

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm lint
pnpm tiller --help       # the CLI from source
```

Agent runs need a model: `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (use a dedicated key with a spend limit), or [a model you host yourself](docs/local-models.md). [Model providers](docs/model-providers.md) says which agent runs on what. See
[CONTRIBUTING.md](CONTRIBUTING.md); security reports go through [SECURITY.md](SECURITY.md).

## License

Apache-2.0. Third-party material: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
