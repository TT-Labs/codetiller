# Security

codetiller runs code written by an agent, so its trust boundary is the product. What the boundary
is and how it is measured: [trust boundary](docs/trust-boundary.md).

## Reporting a vulnerability

Report privately through GitHub: the repository's **Security** tab → **Report a vulnerability**. Do not
open a public issue.

Include the version (commit), how the factory is deployed (Docker or Kubernetes), and the steps to
reproduce. The output of `tiller audit` helps.

## What counts

- An agent or dependency-install container reaching anything but the gateway or the registry proxy.
- An agent reading a credential: the model API key, the forge token, the UI token.
- An agent changing how its own work is checked, or the sandbox it runs in.
- Spend above a run's budget.
- Access to the API or the dashboard without the token.

Not in scope: the factory's container holding the docker socket (documented; the factory is trusted
and belongs on a machine of its own), and anything that needs access to the factory's host.

Fixes land on `main`; there are no maintained release branches yet.

## The red-team suite

A hostile agent in a real sandbox is played against the real gateway and registry containers by
the red-team suite. It runs locally against any docker context with one command, and in CI as its
own job on every pull request:

```bash
DOCKER_CONTEXT=<your docker context> .github/scripts/redteam.sh
```

A new finding gets its regression case in the same change as its fix: in the suite when a container or
the host's reading of a task's tree can show it, in a unit test when only the factory's own logic can.
A case that fails names the request that did it.

| Cases                                                                                                                                        | Where                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Requests to the gateway and the registry proxy: what each refuses and why, broken framing, bodies over each limit, early closes, wrong types | `packages/core/src/ops/redteam-hostile.ts` sends them, `redteam.ts` says what the answer must be |
| Files and a git tree a sandbox leaves for the host                                                                                           | `packages/core/src/ops/redteam-host.ts`                                                          |
| What a container can reach: another run, the host, the internet                                                                              | [`tiller audit`](docs/trust-boundary.md), which the script runs too                              |
| What a run is charged: a stream closed early, a run at its budget, a gateway that restarts                                                   | `.github/scripts/redteam-spend.mjs`                                                              |

The spend cases have a gateway and a stand-in provider of their own, so nothing is paid. The script
needs `node` on the host for them.
