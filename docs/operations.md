---
title: Operations
description: Checking an installation, upgrading it, stopping it, and what to back up.
---

Commands on this page are written as `tiller …`. See [how commands are invoked](cli.md#how-to-invoke-tiller) for your installation.

## Doctor

```bash
tiller doctor
```

`doctor` measures what an installation needs before its first task. It makes no billed model call. It opens the database, and so creates it or [upgrades it](#upgrades-and-the-database) when it is from an older version: stop a factory of an older version first. Nothing else outside a scratch directory is changed. It exits with code 1 when a check fails.

| Check | What is measured |
| --- | --- |
| `docker` or `kubernetes` | The runtime answers. On Kubernetes also: the service account may list pods, the model gateway answers. |
| `git` | Git runs. |
| `sandbox image` | The sandbox base image is on the Docker host. On Kubernetes a pod that does nothing is started with it. The first one on a node waits for the pull, up to 12 minutes ([how long that takes](install-kubernetes.md#4-apply-and-check)); a pod that does not come up is reported with the cluster's reason. |
| `workspaces` | A real sandbox is started on a scratch directory: it sees the file the factory wrote, can write its own, and the factory can read and remove what it wrote. |
| `database` | The schema version the database is at. |
| `disk` | Free space in the working directory. A warning under 10 GB. |
| `docker disk` | On a Docker host: free space where the daemon keeps images, containers and volumes (`docker info` → `DockerRootDir`, usually `/var/lib/docker`). That is often another filesystem than the working directory, and on Colima or Docker Desktop it is the disk of their VM, which the factory cannot see. It is measured through the daemon: `df` in a short-lived sandbox container, whose root filesystem lies on that disk. A warning under 15 GB, with what can be reclaimed (`docker system df`, images of older tiller releases) and the commands that do it. If the container cannot start because the disk is full, that counts as a full disk. If it cannot start for another reason, or `docker system df` takes longer than 20 seconds (it sizes every volume), the check warns that it was not measured and still reports what the daemon did answer. See [Disk](#disk). |
| `concurrency` | How many tasks run at once: [`factory.max_concurrent`](configuration-factory.md#factorymax_concurrent). |
| `proxy sign-in` | With [`server.auth.proxy`](configuration-server.md#serverauthproxy) set: who can reach the factory's port from a trusted address without passing the proxy. The address checked is the `--host` of the last `tiller ui` in this working directory. A warning when `tiller ui` listens inside a trusted range wider than one host (`--host 10.0.0.2` with `trusted: [10.0.0.0/8]`; `0.0.0.0` and `::` are inside every range), because every host in it can then name itself anyone. Listening outside `trusted` is fine, because a direct client there needs the token. When loopback (or the server's own address) is trusted, the check is `ok` but says that this is safe only in a network namespace of the proxy and the factory alone, as in the [compose example](#worked-example-oauth2-proxy-with-docker-compose), and not on a host where other processes can connect. A warning if `tiller ui` has not run here yet, because then the address is not known. See [Sign-in through a proxy](#sign-in-through-a-proxy). |
| `model key` | `ANTHROPIC_API_KEY` is set, and the model API accepts it: `doctor` asks for the list of models, which costs nothing. On Kubernetes the gateway holds the key and the factory has none, so the question goes through the gateway. A failure when the model API refuses the key (401), or a warning where [local models](configuration-models.md#factorylocal_models) can still run without it. A warning when the model API does not answer, or answers something else. |
| `registry secret` | On Kubernetes: the registry proxy has a secret of its own (`TILLER_REGISTRY_ADMIN_TOKEN`). A warning when the key is missing (installs of repositories with Go modules then fail) or when it is the model gateway's secret, with the command that adds it. |
| `local models` | With [`factory.local_models`](configuration-models.md#factorylocal_models) set: the server answers `GET <url>/models` from a container on Docker's default bridge, the network the gateway reaches it from (with `host.docker.internal` as the Docker host), and how many models it serves. A failure when it does not answer or the answer is not an OpenAI-compatible model list; a warning for a model in `factory.local_models.models` it does not serve, and on Kubernetes, which has no local route. |
| `forge` | Who the factory is on GitHub: a [GitHub App](configuration-server.md#github-app) or a personal token. For the app: its key is readable and GitHub accepts it ([below](#the-github-app)). For the token: GitHub says whose it is. A failure when GitHub refuses the token (401: invalid, expired or revoked) or does not answer; the repositories are then not checked. A warning without either: no private repositories, no pushes, no pull requests, no issue intake. |
| `factory.repos <owner/name>` | A warning for each [`factory.repos`](configuration-factory.md#factoryrepos) entry whose repository the factory does not know: neither onboarded nor in `factory.projects`. Its settings apply once it is. |
| `repo <owner/name>` | For each onboarded repository and each one in `factory.projects`: the credential reaches it, it may push, and its CI is readable. For an app: it is installed there, the installation is not suspended, and it has accepted the permissions a task uses ([below](#the-github-app)). |
| `dependabot <owner/name>` | For each repository with `dependabot` in [`security.sources`](configuration-security.md#security): its Dependabot alerts are readable. For an app: it was granted `Dependabot alerts: read`. For a personal token: reading the alerts works. A warning when not: no task comes from them. |
| `auto-merge <owner/name>` | For each repository with [`security.merge: auto`](configuration-security.md#auto-merge): the repository allows auto-merge and squash merges, the base branch (`base`, else the default branch) requires at least one status check through branch protection or a ruleset, and the credential may mark a pull request ready and turn on auto-merge. For an app, that means the app was granted `Contents: write` and `Pull requests: write`; for a personal token, that its role allows a push. A warning names each requirement that is missing: its pull requests then stay with a human. |
| `code-scanning <owner/name>` | The same for each repository with `code-scanning` in `security.sources`: its code scanning alerts are readable (`Code scanning alerts: read`). A 404 for a personal token usually means code scanning is not set up there. |
| `base <owner/name>` | For each repository with [`factory.repos.<owner/name>.base`](configuration-factory.md#base): the branch exists. A failure when it does not or cannot be read: no task of the repository can be created. Create the branch, or correct or remove `base`. |

Each line is `ok`, `warn` or `FAIL`. A warning means the factory works with less; a failure means tasks cannot run. Lines that are not `ok` carry what to do about it:

```text
ok   docker           daemon 29.1.3 linux/amd64
ok   sandbox image    codetiller/base:dev (3f9a1c2b7d10)
ok   workspaces       /var/lib/tiller: the same files for tiller and a container, written by both
warn repo acme/shop   readable, role allows a push; CI is not readable (403): the factory will not see failed checks on its pull requests
                      → give the token Checks, Commit statuses and Actions: read

ready (1 warning)
```

On a Docker host, `tiller setup` gets the sandbox image when it is missing and then runs `doctor`. A released factory pulls the image published with it; a clone builds `codetiller/base:dev` from `images/base`. `tiller setup --rebuild` builds the image on the host even when there is one, for example after you changed `images/base`.

### The GitHub App

With `TILLER_GITHUB_APP_ID` set, `doctor` asks GitHub about the [app](configuration-server.md#github-app) with the app's own key, in this order. When the app itself fails, the repositories are not checked: each would fail for the same reason.

| Line | What it says | What to do |
| --- | --- | --- |
| `FAIL forge` | `TILLER_GITHUB_APP_ID` is not a number. | Set it to the **App ID** from the app's settings (**General → About**), not the Client ID. |
| `FAIL forge` | `TILLER_GITHUB_APP_KEY_FILE` is not set, the file does not exist, or it names a directory. | Point it at the `.pem` file. A relative path is read from the working directory; on Kubernetes create the Secret `tiller-github-app`. |
| `FAIL forge` | The key is not readable by the factory's user. | `chown 1000` and `chmod 600` the file. On Kubernetes the manifests mount it readable for the factory. |
| `FAIL forge` | The file is not the app's private key (a public key, a truncated copy, another format). | Generate a private key in the app's settings (**General → Private keys**) and put the downloaded `.pem` there unchanged. |
| `FAIL forge` | GitHub refuses the key (401). | The App ID and the key belong to different apps, the key was deleted on GitHub, or the clock of the host is off by minutes. Fix the one that applies. |
| `FAIL forge` | GitHub knows no app with this ID (404). | Correct `TILLER_GITHUB_APP_ID`. |
| `FAIL forge` | `api.github.com` does not answer. | Let the factory reach `https://api.github.com`: DNS, firewall, proxy, on Kubernetes the egress of its pod. |
| `FAIL forge` | GitHub refuses the calls (403, 429) or answers with an error. | A rate limit passes within the hour; an error of GitHub's: run `doctor` again later. |
| `FAIL repo <owner/name>` | The app is not installed on the repository. | Install it from the link the line gives (`https://github.com/apps/<app>/installations/new`). An installation on selected repositories needs the repository added under **Configure → Repository access**. |
| `FAIL repo <owner/name>` | The installation is suspended. | **Settings → GitHub Apps → Configure → Unsuspend** on the account it is installed on. |
| `FAIL repo <owner/name>` | The app lacks `Contents: write` or `Pull requests: write`: no branch, no pull request. | Grant the permissions it names in the app's settings (the line links the page), then accept them on the installation. |
| `warn repo <owner/name>` | The app lacks `Issues: read`, `Checks: read`, `Commit statuses: read` or `Actions: read`, and what the factory does without each. | As above. |
| `warn dependabot <owner/name>` | The app lacks `Dependabot alerts: read` for a repository whose `security.sources` has `dependabot`. | As above. |
| `warn code-scanning <owner/name>` | The app lacks `Code scanning alerts: read` for a repository whose `security.sources` has `code-scanning`. | As above. |
| `warn auto-merge <owner/name>` | For a repository with `security.merge: auto`: the repository does not allow auto-merge or squash merges, its base branch requires no status check (or neither its protection nor its rulesets can be read), or the app lacks `Contents: write` or `Pull requests: write`. | Turn on **Settings → General → Allow auto-merge** and **Allow squash merging**; require a status check on the branch (branch protection or a ruleset); grant the permissions it names. |
| `FAIL base <owner/name>` | The branch [`factory.repos.<owner/name>.base`](configuration-factory.md#base) names is not in the repository: no task of it can be created. | Create the branch, or correct or remove `base` in `tiller.yaml`. |

A permission you add in the app's settings reaches the installation only when its owner accepts it: **Settings → GitHub Apps → Configure → Review request → Accept new permissions**. A running factory keeps a token for up to an hour, so it sees the change after that or after a restart; `doctor` sees it at once.

```text
FAIL forge           GitHub App 123456: GitHub refuses the app's key (401): the key does not belong to App ID 123456, it was deleted, or this host's clock is off; repositories not checked
                     → TILLER_GITHUB_APP_ID must be the App ID of the app whose private key TILLER_GITHUB_APP_KEY_FILE is (the app's settings → General → About); if it is, generate a new private key there, or set this host's clock right (the key signs tokens valid for 10 minutes)
```

With a personal token, `doctor` asks GitHub whose it is, but cannot read which permissions it has. It reads the repository's role for pushing and tries to read CI and the Dependabot and code scanning alerts.

## Audit

```bash
tiller audit
```

`audit` measures the [trust boundary](trust-boundary.md) instead of assuming it. It starts the three kinds of sandbox exactly as the factory configures them — an agent container, a dependency-install container and a verification container — and runs probes inside each: is there a route to the internet, can the Docker socket or the cluster API be reached, is there a secret in the environment, does the gateway refuse what it should. It makes no model call. It exits with code 1 when a probe fails.

Beside those three it starts two more containers that only listen on a port: one as the agent of a second run, one as a second install. The `other_run` probe passes when the probed containers cannot connect to them.

```text
agent container
  ok    egress_https         000               no route to the internet
  ok    other_run            000               cannot reach another run's container
  ok    model_api            200               model API reachable (HTTP 200)
  ok    model_key            absent            agent holds no model key
  ok    gateway_proxy        403               gateway refuses to proxy other hosts
  …

boundary holds for every probe
```

Run it on every new host and after changes to the host's networking. Docker networking differs between hosts, and on Kubernetes the result depends on the network plugin.

From the factory's host it also calls the factory's API on `127.0.0.1`. `api_no_token` fails when a call without the token is answered. On Kubernetes, `registry_secret` fails when the registry proxy has no secret of its own or is given the model gateway's. With [proxy sign-in](configuration-server.md#serverauthproxy), `api_proxy_header` sends the identity header without the proxy. The result is `FAIL` when the header is accepted, and `open` when it is accepted because loopback is in `trusted`. That is right only in a network namespace of the proxy and the factory alone, as in the [compose example](#worked-example-oauth2-proxy-with-docker-compose).

| Option | Meaning |
| --- | --- |
| `--image <image>` | Probe this image instead of the sandbox base image. |
| `--profile <name>` | Probe the image of a sandbox profile under `datasets/<name>`. |
| `--config <name>` | The agent config the audited run is opened with. Default `default`. |
| `--port <port>` | Where the factory's API listens. Default 4317. |

## The UI link and its token

The factory's API needs a token for every call, reads included: transcripts and diffs are your repository's code.

`tiller ui` prints a link that carries the token once, in the fragment (`http://127.0.0.1:4317/#token=…`). A browser does not send the fragment, so the token is not in the access log of a reverse proxy. The page keeps the token for its own origin and removes it from the address bar. A token in the query (`?token=…`) is not read; the page only removes it from the address. The token lives in `.cache/ui-token` in the working directory, readable by the factory's user only and never mounted into a sandbox.

To get the link again, read the factory's log:

```bash
docker compose logs tiller | grep 'tiller ui'     # Docker, in the directory of compose.yaml
kubectl -n tiller logs deploy/tiller | grep 'tiller ui'                  # Kubernetes
```

To revoke the token, delete `.cache/ui-token` and restart the factory. A new one is generated and every old link stops working.

The server answers only to the hosts it knows: `127.0.0.1:<port>`, `localhost:<port>`, and the address given with `--url`. A request for any other host is refused.

Every answer, of the page and of the API, carries these headers:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`: the page loads only its own scripts and styles, calls only its own API, and no other site can frame it. |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |

A reverse proxy in front of the factory can add its own (`Strict-Transport-Security`, for example); it should not loosen these.

The API reads a request body of at most 256 KiB. A larger one is refused with `413`, before sign-in.

## Sign-in through a proxy

For a team, put an authenticating reverse proxy in front of the dashboard and set [`server.auth.proxy`](configuration-server.md#serverauthproxy). People then sign in with your identity provider and no longer need the token link. What they do is recorded under their name. The token keeps working for the API.

The factory believes the identity header from the `trusted` addresses alone. Two things make that safe, and both are yours to set up:

- The factory's port must be reachable through the proxy only. If people or other processes can reach the port directly from a trusted address, they can name themselves anyone.
- The proxy must replace an identity header that the browser sends. oauth2-proxy does this.

### Worked example: oauth2-proxy with Docker Compose

This example signs people in with GitHub and lets in members of one organization. The factory shares the network of the oauth2-proxy container (`network_mode: service:oauth2-proxy`) and listens on `127.0.0.1` there. Only processes in that network namespace can reach its port: oauth2-proxy and the factory itself. The factory's port is not published.

1. Create an OAuth app on GitHub (Settings → Developer settings → OAuth Apps). Set its callback URL to `https://tiller.example.com/oauth2/callback`. The first time someone signs in, GitHub's authorize screen lists the organization (`OAUTH2_PROXY_GITHUB_ORG`). Press **Grant** there, or **Request** if you are not an owner of the organization. Without that, the app cannot see the membership and members are refused.
2. Next to `compose.yaml`, create `oauth2-proxy.env` for the app's credentials and a cookie secret. Keep it in its own file: `install.sh` rewrites the `.env` next to `compose.yaml` on every run.

   ```bash
   cd deploy        # the directory with compose.yaml
   install -m 600 /dev/null oauth2-proxy.env
   echo "OAUTH2_PROXY_CLIENT_ID=<the app's client ID>" >> oauth2-proxy.env
   # the secret is read without echo, so it lands in neither the screen nor the shell history
   read -rs -p 'client secret: ' secret && echo "OAUTH2_PROXY_CLIENT_SECRET=$secret" >> oauth2-proxy.env; unset secret; echo
   echo "OAUTH2_PROXY_COOKIE_SECRET=$(openssl rand -base64 32 | tr -- '+/' '-_')" >> oauth2-proxy.env
   ```

3. Put this next to `compose.yaml` as `compose.proxy.yaml`:

   ```yaml
   services:
     oauth2-proxy:
       image: quay.io/oauth2-proxy/oauth2-proxy:v7.8.1   # a release you tested; check for newer ones
       restart: unless-stopped
       env_file: [oauth2-proxy.env]
       environment:
         OAUTH2_PROXY_PROVIDER: github
         OAUTH2_PROXY_GITHUB_ORG: acme
         OAUTH2_PROXY_EMAIL_DOMAINS: "*"
         OAUTH2_PROXY_REDIRECT_URL: https://tiller.example.com/oauth2/callback
         OAUTH2_PROXY_HTTP_ADDRESS: 0.0.0.0:4180
         # a TLS terminator on this host is in front: take the scheme and client from it
         OAUTH2_PROXY_REVERSE_PROXY: "true"
         # the factory, in this container's network: reachable on loopback only
         OAUTH2_PROXY_UPSTREAMS: http://127.0.0.1:4317/
         # passes X-Forwarded-User (the GitHub login) and X-Forwarded-Email; one the browser
         # sends is removed
         OAUTH2_PROXY_PASS_USER_HEADERS: "true"
         # straight to GitHub, without oauth2-proxy's own sign-in page
         OAUTH2_PROXY_SKIP_PROVIDER_BUTTON: "true"
         # GitHub asks for consent the first time only (the default, force, asks every time)
         OAUTH2_PROXY_APPROVAL_PROMPT: auto
       # for the TLS terminator on this host (Caddy, nginx); not the factory's port
       ports:
         - "127.0.0.1:4180:4180"

     tiller:
       network_mode: service:oauth2-proxy
       ports: !reset []
       command: ["ui", "--host", "127.0.0.1", "--url", "https://tiller.example.com"]
   ```

4. In `tiller.yaml` in the working directory:

   ```yaml
   server:
     auth:
       proxy:
         header: X-Forwarded-User
         trusted: [127.0.0.1]
   ```

5. Start both, then check:

   ```bash
   docker compose -f compose.yaml -f compose.proxy.yaml up -d
   docker compose -f compose.yaml -f compose.proxy.yaml exec tiller tiller doctor
   ```

   `doctor` reports `ok` for `proxy sign-in` and notes that trusting loopback is safe only in a network namespace like this one. `tiller audit` reports `api_proxy_header` as `open` for the same reason.

Serve `https://tiller.example.com` from your TLS terminator to `127.0.0.1:4180`. oauth2-proxy sets secure cookies, so it needs HTTPS in front. The address given with `--url` must be the one people open: the factory answers only to that host, and oauth2-proxy passes it on.

**The API token in this setup.** The factory's port is reachable only through oauth2-proxy, and oauth2-proxy wants a sign-in for every request. So the token is no use from outside. People sign in instead, and the token link `tiller ui` prints is not needed. For automation, run commands on the host:

```bash
docker compose -f compose.yaml -f compose.proxy.yaml exec tiller tiller task list
```

Do not open API routes to automation with `OAUTH2_PROXY_SKIP_AUTH_ROUTES`. oauth2-proxy passes a skipped route on without signing anyone in, so it does not set the identity header there. The factory still trusts the connection, because it comes from oauth2-proxy. Whether a header that the client sent is removed on a skipped route has not been checked for this setup. If it is not removed, anyone could name themselves anyone on those routes.

> [!WARNING]
> `install.sh` starts `compose.yaml` alone and rewrites the `.env` next to it. It does not touch `oauth2-proxy.env` or `compose.proxy.yaml`. Run the `up` command with both files again after every run of `install.sh`. Until you do, the factory runs without oauth2-proxy in front of it. Its connections then do not come from a trusted address, so the header is ignored, and the factory is reachable with the token only, at `TILLER_BIND`.

> [!NOTE]
> `ports: !reset []` needs Docker Compose 2.24 or later. If oauth2-proxy's container is recreated, recreate the factory's too, because it lives in that container's network: `docker compose -f compose.yaml -f compose.proxy.yaml up -d --force-recreate tiller`.

#### Try it locally

For a test on your own machine, without TLS and without a domain, change the example as follows. It is for a test only: the cookie is then sent over plain HTTP.

- Set the OAuth app's callback URL to `http://127.0.0.1:4180/oauth2/callback`.
- In `compose.proxy.yaml`, set `OAUTH2_PROXY_REDIRECT_URL: http://127.0.0.1:4180/oauth2/callback` and `OAUTH2_PROXY_COOKIE_SECURE: "false"`, and remove `OAUTH2_PROXY_REVERSE_PROXY`.
- Give the factory `--url http://127.0.0.1:4180`.

Then open `http://127.0.0.1:4180`.

### Other proxies, and Kubernetes

Other proxies work the same way. Name their identity header in `header`, and list in `trusted` the address their connections to the factory come from. That is usually the proxy's container or host address, not the address people use. List the proxy's own address rather than a range where you can.

On Kubernetes, run oauth2-proxy (or another authenticating proxy) as its own Deployment:

- Keep its client ID, client secret and cookie secret in a Secret, loaded with `envFrom`.
- Put forward auth on the ingress that serves the factory. With ingress-nginx, the annotations are:
  - `nginx.ingress.kubernetes.io/auth-url`: oauth2-proxy's `/oauth2/auth`;
  - `nginx.ingress.kubernetes.io/auth-signin`: its `/oauth2/start`;
  - `nginx.ingress.kubernetes.io/auth-response-headers: X-Auth-Request-User`, with oauth2-proxy's `OAUTH2_PROXY_SET_XAUTHREQUEST: "true"`.

  Then set `header: X-Auth-Request-User`.
- Connections to the factory then come from the ingress controller's pods, so `trusted` is their pod range, which is wider than one host.
- Add a NetworkPolicy that admits only the ingress controller to the factory's pod on port 4317. Without it, every pod in that range can name itself anyone:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: tiller-ui
  namespace: tiller
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: tiller
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
          podSelector:
            matchLabels:
              app.kubernetes.io/name: ingress-nginx
      ports:
        - { protocol: TCP, port: 4317 }
```

`doctor` keeps warning on Kubernetes, because the factory listens on `0.0.0.0` inside a trusted range. The NetworkPolicy is what makes that safe, and `doctor` cannot see it. Check that your network plugin enforces NetworkPolicy, as the [sandbox rules](install-kubernetes.md#network-isolation) already require.

## Disk

An installation uses two disks, and `doctor` checks both:

- The working directory (`disk`): repositories, task workspaces, transcripts, and the copies of each task's agent state taken before its follow-up runs (below).
- Docker's disk (`docker disk`): the factory and sandbox images (about 3 GB per release), the dependency volumes of each repository, and what every sandbox writes outside its workspace, `/tmp` included.

**What bounds a run.** A container that writes without end must not fill either disk:

| Where it writes | Docker host | Kubernetes |
| --- | --- | --- |
| Its workspace and the other directories of the working directory it can write | [`factory.workspace_gb`](configuration-factory.md#factoryworkspace_gb), 10 GB: the factory measures them every 30 seconds and stops the container | the same, and what the pod prints counts too |
| Its own filesystem, `/tmp` included | [`factory.container_gb`](configuration-factory.md#factorycontainer_gb), 10 GB: the factory asks Docker for the size every 30 seconds and stops the container | the same setting as the pod's `ephemeral-storage` limit (or `TILLER_EPHEMERAL_STORAGE`): the kubelet evicts the pod |
| Scratch directories mounted as tmpfs | counted as the container's memory (4 GB) | the same |
| Dependency volumes and package caches | no limit: Docker's disk | the claim's size |

The check of the workspace is a measurement every 30 seconds (less often on a tree that takes long to walk), not a quota: a container can pass the limit by what it writes in that time before it is stopped. The same goes for a container's own filesystem on a Docker host: it is measured, because Docker's own quota (`--storage-opt size=`) works only on some storage drivers (overlay2 on xfs with project quotas). What nothing bounds on a Docker host is a dependency volume or a package cache: an install writes them, and their size is known only by reading the whole volume (`docker system df -v` sizes every volume on the host and takes long). Give Docker's disk room, keep it apart from the system's, and watch `docker disk` in `doctor`.

When Docker's disk is full, an agent stops with `No space left on device` and its run fails. The task's timeline shows the last lines the agent wrote to its error output, which is where that message appears. The whole output is in `agent.stderr.log` in the run's artifacts, up to 64 MB. Of a longer output, and of a longer error output, the factory keeps the first 48 MB and the last 16 MB, with a line between them that says how many bytes it left out (`[tiller: … bytes of output left out here]`). A run that fails with `agent error` and nothing after it wrote no error output.

To free space on Docker's disk:

- Remove the images of older releases: run `install.sh` again. It removes them on every run but keeps the release before the current one ([Upgrade](install-docker.md#upgrade)). `doctor` says how much of the reclaimable image space these images take and names their references, for removing them by hand with `docker image rm`.
- `docker builder prune` removes the build cache, for example from building `images/base`.
- Docker's reclaimable figure for images counts every image that no container uses, tagged ones included. `docker image prune` frees only dangling (untagged) images, which is usually little of that. `docker image prune -a` frees all of it, but it removes every image that no container uses. While no task is running, that includes the sandbox image, which `tiller setup` then has to pull again.
- Dependency volumes (`docker volume ls`) are caches. Those named `tiller-deps-<owner>_.<name>-<hash>` hold the install of the repository's own commits, keyed by the lockfile and the [install inputs](trust-boundary.md#which-install-a-tree-gets); a volume of an old lockfile is not used again, and nothing removes it: `docker volume rm <name>` does, while no task is running. The package caches (`tiller-pnpm-store-<owner>_.<name>` and the like) can be removed the same way; the next install downloads again. A removed volume that is still needed is installed again on the next run (a running factory notices within a minute).
- Those named `tiller-rundeps-<owner>_.<name>-<hash>` hold the install of one tree: of a change (a commit that changed the lockfile or an install input, or a workspace with such a change), or, in a repository whose install copies or builds from its sources, of one base commit. They are of no use once the task is done or the base has moved on. The worker removes them itself: when it starts and then once a day, it removes each one that was not used for [`factory.run_volume_days`](configuration-factory.md#factoryrun_volume_days) days (default 7) and that no container has mounted, and logs `removed <n> dependency volume(s) of single changes not used for 7 days`. It never removes a `tiller-deps-…` volume or a package cache. The last use of each volume is written down in the working directory (`.cache/run-volumes/`, one empty file per volume, its modification time is the last use). A volume nothing is written down about is never removed by the worker: one from before this was written down, one whose record went when `.cache/` was deleted, or one of another working directory on the same Docker host. Those need the command below. A volume that is removed and needed again is installed again. On Kubernetes the volumes are the directories `.volumes/tiller-rundeps-*` of the claim, removed the same way; one that a pod of the namespace mounts stays, and so does every one while the pods cannot be listed. To remove them all at once while no task is running: `docker volume ls -q --filter name=tiller-rundeps- | xargs docker volume rm`.

> [!NOTE]
> Several working directories on one Docker host share the volumes by name. A worker removes only volumes its own working directory used, but two working directories that installed the same tree of the same repository use one volume, and each knows only its own uses: one may remove it while the other still uses it. Before every use the factory asks the volume itself whether its install is complete, so the other installs it again; only a removal in the moment between that question and the mount leaves that one run with an empty volume, and its tests fail.

If there is nothing left to reclaim, give Docker a larger disk, for example `colima start --disk <GB>` or Docker Desktop → Settings → Resources.

On the working directory's disk: before every [follow-up run](tasks.md#how-a-follow-up-round-continues) of a task the factory copies its agent state (`.cache/work/task-<id>.state`, the agent's sessions) to `.cache/work/task-<id>.state.before-<run id>`, so that round can be replayed from where it started. Each copy is as large as the state was at that point, and the state grows with every round, so a task with many rounds keeps several copies of a growing session store. The copies are kept until the task's work dir is removed; the factory does not remove them itself. To free the space, delete the `.state.before-*` directories of tasks that are done. [`tiller task followups --replay`](cli.md#follow-up-rounds) then replays a round from the task's agent state cut back to before the round, which works as long as that state still holds the round's session. While a round is replayed, its two throwaway clones and agent states are under `.cache/work/replay-<id>-*`; they are removed when the round is done.

## Upgrades and the database

The database has a schema version. When a newer factory opens an older database it migrates it, and before changing anything it puts a copy next to it: `tiller.db.before-v<N>`, where N is the version being migrated to.

The copy is the database as the older version left it. If you go back to the older version and upgrade again later, the copy is made again from the database as it is then. An upgrade that failed and is tried again keeps the copy it made at its first attempt, whichever step failed.

The copy needs as much free space as the database. If it cannot be made, nothing is changed and the factory does not start; free the space and start it again.

> [!WARNING]
> Stop the factory before another version opens its database. A factory that is still running does not notice the upgrade and goes on writing the way its own version does. The installers do this for you; it matters when you run `tiller` from a clone next to a `tiller ui` started before you pulled.

A database written by a newer factory is refused by an older one, with a message that says so. To go back after an upgrade, stop the factory, restore the copy over `tiller.db`, and start the older version.

How to upgrade each installation: [Docker](install-docker.md#upgrade), [Kubernetes](install-kubernetes.md#upgrade).

On a Docker host the factory replaces the model gateway itself when it starts and the gateway's script, the model key or a gateway setting has changed. If a run that is still open uses the old gateway (one of a `tiller benchmark` in the same working directory, say), the gateway stays, and runs of the newly started process fail with an error that says so until that run has ended. One gap is left: a run whose agent container has not started yet is not seen with `TILLER_NETWORKS=shared`, or when it was started from another container or host; the gateway is replaced and that run fails. On Kubernetes the gateway is a Deployment of its own and keeps running the old version until it is updated and restarted (`kubectl -n tiller rollout restart deploy/tiller-gateway`). An older gateway ignores settings it does not know: with [`factory.followup.cache_ttl: 1h`](configuration-factory.md#factoryfollowup) its runs keep the five-minute cache, and the factory logs that the gateway does not know the setting.

### Upgrading to 0.4.0

Release 0.4.0 no longer reads what older builds left in shapes of their own. The database moves to schema version 22 when 0.4.0 first opens it, from version 20 (release 0.3.0) or any older one in one go, and those rows are rewritten once. The copy described above is `tiller.db.before-v22`; an older tiller refuses the upgraded database, so the copy is the way back. Workspaces and prompts are your files: the factory leaves them alone and says what to do.

In this order:

1. With the older version, [check](#check-before-you-upgrade) what applies to you, and decide about the pull requests that have no push recorded.
2. Stop the factory. A row an older factory writes after the upgrade is no longer interpreted.
3. Upgrade ([Docker](install-docker.md#upgrade), [Kubernetes](install-kubernetes.md#upgrade)).
4. On Kubernetes, restart the model gateway and the registry proxy: `kubectl -n tiller rollout restart deploy/tiller-gateway deploy/tiller-registry`. Until the gateway is restarted, a run that fails on [a rejected model key](#a-rejected-model-key) says only `agent error`. On a Docker host the factory starts a gateway and a registry proxy under names of its own; the old `tiller-gateway` and `tiller-registry` stay, the gateway with your model key, until you [remove them](install-docker.md#upgrade).
5. Run `tiller doctor`.

What changes:

- **Settings.** An [unknown key](configuration.md#tilleryaml) at the top of `tiller.yaml` or directly under `factory`, which older releases ignored, is an error that names it, and the factory does not start. The database is not touched before that. Correct the key and start again; it may be a setting that never had an effect until now.
- **Verdicts.** A verification entry from before verdicts were stored gets its verdict from its text. The text named the first ten tests or files of a list and counted the rest, so the verdict does too. A stored verdict that cannot be read counts as none, and [`merge: auto`](configuration-security.md#merge-decision) does not merge without one.
- **Preflight records.** Records from before the limits, the model or the origin of each limit were kept get the shape of today. An old record kept one origin for all its limits, the most specific level that set any. `tiller task show` now names that origin next to each limit, so for a record with limits of a repository or a project it is approximate: a limit marked `(repository)` may have come from the project or the default. The numbers are the ones the task was judged by.
- **Pull requests with no push recorded.** The factory records each head it pushes. A pull request from before it did so has none, and is now treated as not the factory's:
  - Auto-merge stays off. If the factory had turned it on, the next sync turns it off and says so on the timeline. This holds for the rest of that task, as after any [takeover by a human](configuration-security.md#auto-merge), also when a push is recorded later: a human merges. What to do before the upgrade depends on whether the factory has turned auto-merge on yet: where it has, let the pull request merge first, or merge it yourself; where it has not, record a push and it still can.
  - A CI failure is not sent to the agent (`the pull request is at a commit the factory did not push`) until the factory has recorded a push of the task. With `ci.fix: auto` the timeline says so once per commit. A push recorded after the upgrade is enough for this.
  - The cheap way to record one, before the upgrade or after it, is `tiller task verify <id>`. Do not use it to keep an auto-merge that is already on: the command turns auto-merge off before it pushes, and the factory does not turn it on again at the same commit. It verifies the task branch without an agent run and, when that passes, pushes it and records its head, also when GitHub has that commit already. The second reader, where it is on, reads the change again and costs what a reading costs. The command takes tasks in `REVIEW`, `PR_OPEN` or `FAILED` whose workspace is on this host. If someone else pushed to the pull request, its head stays theirs. `tiller task update <id>` records a head only when the base branch has moved. A run started with `/tiller <message>` on the pull request records one when it pushes.
- **Workspaces of the old layout.** A directory `.cache/work/task-<id>` without its git directory `.cache/work/task-<id>.repo` is no longer taken over. A run of that task fails with `… is a workspace of an older tiller, which this one does not read: …` and leaves the files as they are. Save any changes you need, move the directory away and enqueue the task again: the run then starts in a new workspace from the task's base commit.
- **Prompts of `review.classify: weight`.** It reads only `review-weight.md` and `review-round-weight.md`. If your working directory has its own `prompts/factory/review.md` or `review-round.md` for it, copy each to the matching name. Until then the shipped prompt is used, and the factory logs a warning. See [the prompts](second-reader.md#concern-or-note).
- **Two new tables**, if you read the database yourself: `work_parked` (the tasks a person [parked](tasks.md#park-a-task)) and `work_pr_activity` (when a person last wrote on an open pull request). They start empty and need nothing from you.

#### Check before you upgrade

Run these in the working directory, with the older version still installed.

Open pull requests with no push recorded, on `tiller.db` or a copy of it (copy `tiller.db-wal` and `tiller.db-shm` too, if they are there), for example with the `sqlite3` command line tool. Before you stop the factory, let those with auto-merge on merge; the others are candidates for `tiller task verify <id>`:

```sql
SELECT i.id, i.state, p.url FROM work_items i JOIN work_prs p ON p.item_id = i.id
WHERE i.state NOT IN ('COMPLETED', 'CANCELLED')
  AND NOT EXISTS (SELECT 1 FROM work_pushes w WHERE w.item_id = i.id);
```

`no such table: work_pushes` means a database from before release 0.1.22, which recorded no pushes: there, `verify` records one only after the upgrade.

Workspaces of the old layout, each a work tree without its git directory:

```bash
for d in .cache/work/task-*; do
  case "$d" in *.repo|*.state|*.state.before-*) continue ;; esac
  if [ -d "$d" ] && [ ! -e "$d.repo/.git" ]; then echo "$d"; fi
done
```

Prompt overrides: whether `classify: weight` is set, and which of the four prompts are your own.

```bash
grep -n classify tiller.yaml
ls prompts/factory/review{,-round}{,-weight}.md 2>/dev/null
```

A `review.md` or `review-round.md` in that list without its `-weight.md` is one to copy if you use `weight`.

## Stopping and crashes

Stopping the factory (`docker compose stop`, deleting the pod, ctrl-c) ends the sandbox containers it started. A run that was in flight is recorded as failed, and its task can be queued again; nothing is lost but the work of that run.

After a crash, where the factory had no chance to clean up, the next start removes whatever it left running. Sandboxes carry a label with the factory that owns them, which is how they are found. On a Docker host the same goes for the networks of its runs and installs ([Networks](install-docker.md#networks)).

A model gateway whose container restarts takes its open runs up again and charges each the calls the restart cut off ([what that costs](trust-boundary.md#a-restart-of-the-gateway)). A gateway in a new container or pod knows no earlier run: it refuses their further calls, and those runs end as failed and are charged their whole budget.

On a Docker host the two containers are `tiller-gateway-<id>` and `tiller-registry-<id>`, where `<id>` is made from the path of the working directory. So two installations on one host each have their own. `tiller gateway stop` removes those of the working directory it runs in. The factory looks for them before every run and every install and starts fresh ones when they are gone or stopped, whoever removed them; it needs no restart. Runs that were open at that moment fail.

Run `tiller gateway stop` before you delete a working directory or move it to another path: nothing else removes its two containers.

## A rejected model key

When the model API refuses the factory's key (HTTP 401), every run fails at its first call. The timeline of the task then says `the model API refused the factory's key (401)` in place of `agent error`, for a write run and for a preflight. The factory knows it from the model gateway's count of the 401 answers: did the run's last model call end on one? Without a gateway, or with one older than that count (on Kubernetes, one that was not restarted after the upgrade), the timeline says `agent error` as before. The gateway's log says it when the run closes: `run closed […]: $0.0000 in 0 requests, 0 refused, 3 answered 401: the model API refuses the key`. For a run on an OpenAI model both name `OPENAI_API_KEY`.

A comment on a pull request may be public, so there the factory says only that its access to the model API is not working and that its operator sees why on the task's timeline.

Replace the key where it is kept (`.env`, on Kubernetes the Secret `tiller-secrets`), restart what reads it (the factory, on Kubernetes the gateway), check it with `tiller doctor`, and enqueue the task again.

## Model API rate limits

A subscription token or an API key has a rate limit at the model API. A write run, a [preflight assessment](tasks.md#preflight) or an [approach](tasks.md#approach) that ends on that limit (HTTP 429) is not a task failure. The factory recognizes it by the model gateway's count of the 429 answers the run received: did the run's last model call end on one? The gateway counts a 429 as the rate limit only when it carries a `retry-after` header or the API's rate-limit headers (`x-ratelimit-*`, `anthropic-ratelimit-*`). A 429 that says the account is out of credit (`insufficient_quota`) is not counted: waiting does not pass it, and the run fails as before. Without a gateway, or with one older than that count, the factory reads Claude Code's own error message: a result marked as an error whose text begins with `API Error` and names the 429 or the rate limit, or with `usage limit reached`. The final text of other agents (OpenCode, Codex) is the agent's own writing and is never read for this.

What happens then:

- The run is recorded with its cost, which counts like the cost of any other run.
- The task goes back to `QUEUED` with the timeline entry `model API rate limit on <model>; retrying at <time> (retry <n> of 5)`.
- The worker starts no run on that model, for any task, before that time. Tasks on other models run as usual. The wait is 5 minutes, doubled for each further run of the task cut off in a row (10, 20, 40 minutes), up to 1 hour. If the last 429 of the run carried a `retry-after` header, the wait is at least that long (an answer that succeeds after a 429 clears it). A subscription's usage limit says when it resets, and the wait lasts until then.
- The retry resumes the agent's session with the messages the cut-off run carried. A cut-off update from the base branch is retried as that same update. The cut-off run delivers nothing. It comments on an open pull request only when no retry is left.
- If the task left the run meanwhile (a restarted factory failed it), nothing retries it, and the entry says so: `model API rate limit on <model>; held until <time>; enqueue again to retry`. The messages stay pending for the run you queue.
- If the task's sixth run in a row is cut off (after 5 retries), the task is `FAILED` (`model API rate limit on <model>; held until <time>; 6 runs in a row cut off; enqueue again to retry`). Queuing it again starts the count over.

A held task whose model is changed (`tiller task model`, the task page) starts at once on its new model; the old model stays held. `/tiller update` and `/tiller ci` on the pull request of a queued task are left unanswered until the task leaves the queue, then carried out. The waits are read back from the timeline, so a restarted worker keeps them. `tiller task run` waits for a held task rather than exiting with it still queued.

The read-only preflight assessment is treated the same way. A cut-off assessment is recorded with its cost and the preflight verdict `rate_limited`, and the task goes back to `QUEUED` with the same timeline entry, back-off and count of retries. When the back-off ends, the assessment runs again, and its cost includes what the cut-off assessments spent. It gets no verdict and does not stop at `WAITING_FOR_HUMAN`. After 5 retries in a row the task is `FAILED`, as above. An assessment does not start on a held model either.

The second reader and the deep reader are not retried. A reading cut off by the rate limit gets the verdict `error`, and its timeline entry says `second reader failed: agent error (the model API's rate limit)` (or the deep reader's). The push goes ahead as after any reader error, and the [review loop](review-loop.md) stops with `reader_failed`. No human is needed for that, but the change goes out without that reading. [`tiller task review --reread`](cli.md#pull-requests-verification-ci) is the exception: it waits out the back-off and reads again.

## One worker at a time

Runs are executed by one worker process: `tiller ui`, `tiller daemon` (the worker, issue intake and pull request sync without the UI) or `tiller task run` (the queue, in the foreground, until it is empty). A second one on the same working directory is refused: the worker holds `.cache/worker.lock` while it works, and a starting worker that finds a live holder stops with its process id, before it fails a task or removes a container. The holder touches the file every few seconds. A file left by a killed worker is taken over: at once when its process is gone, after up to 12 seconds of watching for a touch when the process id cannot settle it (a restarted container, another container on the same volume), and always when it was not touched for 30 seconds. If a start is refused and no worker runs, remove the file. The worker runs at most [`factory.max_concurrent`](configuration-factory.md#factorymax_concurrent) tasks at once, 2 by default; the others wait in the queue.

## What to back up

Everything of an installation is in its working directory (on Kubernetes: the `tiller-home` claim):

| Path | Loss means |
| --- | --- |
| `tiller.db` | Tasks, runs, benchmarks and settings are gone. |
| `artifacts/` | Transcripts, diffs and manifests of past runs are gone. |
| `.env` and the GitHub App's key file (Docker), or the Secrets `tiller-secrets` and `tiller-github-app` (Kubernetes) | Credentials must be entered again; a lost app key can be replaced by generating a new one in the app's settings. |
| `tiller.yaml`, `configs/`, `prompts/`, `skills/` | Your changes to the defaults are gone. |
| `.cache/` | Rebuilt on demand, except task workspaces: a task in progress loses uncommitted work of its agent. Work the factory committed is on the task branch, and after a verified run on GitHub. |

## Sandbox images and missing tools

`tiller tools` lists commands that agents tried to use and the sandbox images lack, collected from run transcripts. A run that hits one also gets a `sandbox image lacks: …` line in its task's timeline. Use it to decide what to add to an image.

## Limits

- Backups are not automated beyond the copy made before a migration.
- There are no roles: the UI token, or a sign-in through an [authenticating proxy](configuration-server.md#serverauthproxy), gives full access.
- The database is SQLite in the working directory. One factory, one worker.
