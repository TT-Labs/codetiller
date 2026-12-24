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

A new finding gets its regression case in the suite in the same change as its fix. The suite's
cases live in `packages/core/src/ops/redteam.ts`; the reachability of the boundary (another run's
container, the host, the internet, the forge, files the sandbox leaves) is measured by
[`tiller audit`](docs/trust-boundary.md), which the suite runs alongside rather than repeating.
