---
title: Install on a Linux server
description: One Linux machine with Docker runs the factory as a container, with an install script that is safe to run again.
---

This installation puts the factory on one Linux machine. The factory itself runs as a container and starts the sandbox containers on the same Docker daemon. Nothing else is installed on the machine.

## Requirements

- A Linux machine (x86_64 or arm64) with Docker and `docker compose` v2.
- A machine of its own. The factory's container holds the Docker socket, which is equal to root on that host. See [What the machine is trusted with](#what-the-machine-is-trusted-with).
- An Anthropic API key and a GitHub token, as described in the [quickstart](quickstart.md#before-you-start).
- Disk for repositories, workspaces and transcripts in the working directory. `tiller doctor` warns under 10 GB free there. Docker's own disk (`/var/lib/docker`, or the VM's disk on Colima or Docker Desktop) holds the images, about 3 GB per release, and the dependency volumes. `doctor` warns under 15 GB free there.

## Install

```bash
mkdir tiller && cd tiller
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/install.sh
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/compose.yaml
sh install.sh
```

The two files are all there is to download: the factory and the sandbox come as published images. Keep the directory; the commands below are run in it.

A release also carries `checksums.txt` (SHA-256 of its files), and each image has a build provenance attestation that says which commit and workflow run built it. To check either:

```bash
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/checksums.txt
sha256sum -c --ignore-missing checksums.txt
gh attestation verify oci://ghcr.io/tt-labs/codetiller-factory:latest --repo TT-Labs/codetiller
```

The script takes its settings from the environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TILLER_HOME` | `/var/lib/tiller` | The working directory on the host: a directory of its own, which the script gives to uid 1000 and closes to other users. An absolute path without `.` or `..` parts. Refused: `/`, a system directory (`/etc`, `/usr`, `/var`, `/var/lib`, `/srv`, `/opt`, `/tmp` and the like) and a home directory itself (`/root`, `/home/<user>`, your `$HOME`). A directory inside one is fine, except inside `/etc`, `/dev`, `/proc`, `/sys` and `/var/lib/docker`. On the Docker host the directory must be new, empty, or a working directory of tiller already (it has `tiller.yaml` or `tiller.db`, or the `.env` this script wrote or one that sets a `TILLER_` variable); a symbolic link, or a directory with anything else in it, is refused. |
| `TILLER_PORT` | `4317` | The port on the host. |
| `TILLER_URL` | `http://127.0.0.1:<port>` | The address people open the UI at. |
| `TILLER_BIND` | `127.0.0.1` | The address the port is published on. |
| `TILLER_VERSION` | the release the script came with | The release to install, for example `0.1.0`. |

For example:

```bash
TILLER_HOME=/srv/tiller TILLER_URL=https://tiller.example.com sh install.sh
```

What the script does, in order:

1. Pulls the factory image `ghcr.io/tt-labs/codetiller-factory`.
2. Creates the working directory, owned by uid 1000, with an empty `.env` (mode 600).
3. Writes its settings to `.env` next to itself and starts the factory with `compose.yaml`.
4. Removes the images of releases older than the previous one ([Upgrade](#upgrade)).
5. Runs `tiller setup` inside the container: pulls the sandbox image `ghcr.io/tt-labs/codetiller-base` of the same release (a few gigabytes) and runs `tiller doctor`.

The script exits 0 when all of this worked. On a new installation `doctor` fails on one check, the model key, which is the [next step](#add-the-credentials): that alone does not fail the script. A sandbox image that could not be pulled, or any other failed check, does (exit 1).

On a clean Docker (Colima, 4 CPUs, 8 GB) the script ran for about 11 minutes, nearly all of it pulling the sandbox image; the dashboard answered after the first minute. Adding the credentials and a repository, and taking a small task to a draft pull request, add a few minutes more ([Quickstart](quickstart.md) has the times per step).

It does everything through the Docker daemon and installs nothing else on the machine. Running it again is safe: that is also how you [upgrade](#upgrade).

## Add the credentials

The script created `.env` in the working directory (`/var/lib/tiller/.env` by default) with two empty entries. Fill in the model key, then give the factory its GitHub credential: a GitHub App, or a personal token. Edit the file in place so it stays owned by uid 1000 with mode 600.

```bash
ANTHROPIC_API_KEY=...
```

### With a GitHub App (recommended)

The factory acts as its own bot, sees only the repositories the app is installed on, and holds no long-lived token. [Create the app](configuration-server.md#github-app) on GitHub, then put its key into the working directory and its ID into `.env`:

```bash
install -m 600 -o 1000 -g 1000 app.private-key.pem /var/lib/tiller/github-app.pem
```

```bash
TILLER_GITHUB_APP_ID=123456
TILLER_GITHUB_APP_KEY_FILE=github-app.pem
```

Leave `TILLER_GITHUB_TOKEN` empty: with the app set, it is not used.

### With a personal token

A fine-grained token limited to the repositories the factory works on, with the [permissions](configuration-server.md#secrets) the factory needs. Pull requests and comments then appear under your account.

```bash
TILLER_GITHUB_TOKEN=...
```

### Restart

Restart the factory so it reads `.env`:

```bash
docker compose restart
```

## Check, onboard, open

```bash
docker compose exec tiller tiller doctor
docker compose exec tiller tiller audit
docker compose exec tiller tiller repo add acme/shop
docker compose logs tiller | grep 'tiller ui'
```

- `tiller doctor` must end with `ready`. Every failed check names its fix. For the GitHub App it checks the key, that GitHub accepts it, and that the app is installed with the permissions it needs on every repository: [Doctor: the GitHub App](operations.md#the-github-app).

> [!NOTE]
> Before a release is published, CI installs it this way on a clean ubuntu runner: it takes the release's two files, runs `sh install.sh`, then runs `tiller doctor`, runs `tiller audit` with a placeholder model key (this starts the model gateway, the registry proxy and the three kinds of sandbox) and opens the dashboard. The runner has no secrets, so only the model key and the GitHub credential are reported as missing, and only the audit probe that needs a real key (`model_api`) may fail. The check is `.github/scripts/install-check.sh`. Point it at a Docker host to try a release there first (`DOCKER_CONTEXT=… TILLER_VERSION=… .github/scripts/install-check.sh`).
- `tiller audit` probes the trust boundary from inside the containers. Run it on every new host, because Docker networking differs between hosts. See [Operations](operations.md#audit).
- `tiller repo add` onboards a repository. See [Add a repository](repositories.md).
- The last command prints the link to the UI. The link carries the API token, so treat it like a password.

## Access for a team

The port is published on `127.0.0.1` only. To let a team reach the UI:

1. Put a reverse proxy with TLS in front of the port.
2. Pass the public address as `TILLER_URL` when you run `install.sh`. The server answers only to the `Host` values it knows: the loopback names and the one address it was told.
3. Share the link with the token with the people who should have access.

> [!WARNING]
> **One token for everybody**
>
> By default the API token is the only access control, and everybody who has it can do everything: read transcripts and diffs, queue runs, change settings. Keep the UI on a private network, or let people [sign in through a proxy](operations.md#sign-in-through-a-proxy): actions are then recorded per person, but there are still no roles.

## The working directory

Everything of an installation lives in `TILLER_HOME`:

| Path | Content |
| --- | --- |
| `.env` | The secrets, mode 600. |
| `tiller.db` | The database (SQLite). |
| `artifacts/` | Transcripts, diffs and manifests of runs. |
| `.cache/` | Repositories, task workspaces, the UI token. |
| `tiller.yaml`, `configs/`, `prompts/`, `skills/` | Optional. A file here replaces the one that ships with the image. |

The directory has the same path inside the factory's container and on the host. That is required: workspaces are mounted into sandbox containers by path, and it is the host's Docker daemon that resolves the path. It belongs to uid 1000, the user of the factory and of every sandbox container, so both can write what the other made.

Back up this directory to back up the installation.

## Networks

The factory creates these Docker networks, all `--internal` (no route out):

| Network | Who is on it |
| --- | --- |
| `tiller-run-<id>` | One agent container and the model gateway. Created when a run opens, removed when it closes. |
| `tiller-install-<id>` | One dependency install (or one read of a registry) and the registry proxy. Created for the install, removed after it. |
| `tiller-agents`, `tiller-install` | The gateway and the registry proxy alone; those of every installation on the host. With `TILLER_NETWORKS=shared`, every agent and every install as well. |

A network per run is what keeps the containers of different runs apart: see [No credential, one way out](trust-boundary.md#no-credential-one-way-out).

**How many fit.** Every Docker network takes an address range from the daemon's pools. With Docker's default pools a host has 31 ranges, the default bridge included, for everything that runs on it: other Compose projects count too. The factory needs two, plus one for each agent container and each install that runs at that moment. [`factory.max_concurrent`](configuration-factory.md#factorymax_concurrent) bounds the tasks that run at once, and a task has one agent or one install running for most of its life, so that setting is roughly the number in use.

**Beyond it.** When the daemon has no range left, `docker network create` fails. The factory then removes its own left-over networks (below) and tries once more; if there is still no range, the run or the install that asked for the network fails with `docker has no address range left for another network`. Nothing runs on a shared network instead. Ways out, best first:

1. Give the daemon more ranges. In `/etc/docker/daemon.json`, keep the default bridge where it is and add a range that your site does not use, cut into small networks:

   ```json
   {
     "default-address-pools": [
       { "base": "172.17.0.0/16", "size": 16 },
       { "base": "10.201.0.0/16", "size": 24 }
     ]
   }
   ```

   That is room for 256 more networks of up to 254 containers each. Restart the Docker daemon afterwards (this stops every container on the host unless `live-restore` is on); networks that exist keep their ranges.
2. Remove networks nothing uses. `docker network prune` removes those of other projects that no container is on. It does not remove one of the factory's that was left behind, because the gateway or the registry proxy is still on it: see Left-overs below for those.
3. Lower `factory.max_concurrent`.
4. `TILLER_NETWORKS=shared` in the factory's environment: one network for all agents and one for all installs, as many as you like. Containers of different runs can then reach each other; `tiller audit` reports that as a failed `other_run` probe.

**Left-overs.** A network goes when its run or install ends. One that cannot be removed at that moment, because its container is still on its way out, is tried again whenever the same process opens or closes another. A command that is interrupted (ctrl-c during `tiller audit`, a `kill`) removes the networks it has open as it exits.

What is still left, after a crash or a `kill -9`, is found by its labels: every such network names the process that made it and a time after which nobody needs it. Every `tiller` process that opens a network first removes the ones whose time is over and the ones whose maker, a process on the same host, no longer runs. A worker also removes those of the worker before it when it starts, and looks again once a day. A network that a container other than the gateway or the registry proxy is still on is never touched.

To see them: `docker network ls --filter label=tiller.network`. To remove one by hand while no task runs: `docker network disconnect -f <network> <container>`, then `docker network rm <network>`. The container is the one `docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' <network>` prints: `tiller-gateway-<id>`, or `tiller-registry-<id>` for a `tiller-install-…` network.

## What the machine is trusted with

- The factory's container holds the Docker socket and therefore controls the host. The factory is trusted; nothing it starts gets the socket.
- The factory container itself runs as uid 1000 without capabilities.
- Git talks to GitHub with the factory's token, sent as a header for `github.com` only. Whatever git credentials the machine has are not used.

## Upgrade

Download the script of the new release over the old one and run it, with the same settings as before:

```bash
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/install.sh
curl -fsSLO https://github.com/TT-Labs/codetiller/releases/latest/download/compose.yaml
sh install.sh
```

The script pulls the images of that release and restarts the factory; runs in flight are recorded as failed and can be queued again. The database is migrated when the new factory opens it, after a copy is put next to it. Details and how to go back: [Operations](operations.md#upgrades-and-the-database).

A release may refuse a `tiller.yaml` that an older one took: a misspelled key used to be ignored and is now [an error](configuration.md#tilleryaml). If the factory does not come up after an upgrade, `docker compose logs tiller` names the key; correct it and run `docker compose restart`.

Repositories onboarded without an image of their own move to the sandbox image of the new release with it.

Up to release 0.3.0 all installations on a host shared one model gateway and one registry proxy, `tiller-gateway` and `tiller-registry`. Now each has its own, [named after its working directory](operations.md#stopping-and-crashes). The two old containers stay after the upgrade, because they may belong to another installation. The upgraded factory does not use them, and they do nothing by themselves, but the old gateway still holds the model key in its environment, and both keep an old sandbox image on the disk. Once no installation on the host runs 0.3.0 or older, remove them: `docker rm -f tiller-gateway tiller-registry`. `tiller gateway stop` reminds you while they are there.

Before it pulls the new sandbox image, the script removes the `codetiller-factory` and `codetiller-base` images of older releases, about 3 GB each. It keeps the images of the release before the new one, so going back to it needs no pull, and it keeps any image that a container still uses. Without this, every upgrade would leave its images on Docker's disk until it ran full. `tiller doctor` checks that disk: [Operations](operations.md#disk). Nothing is removed in a [build from source](#build-from-source).

> [!WARNING]
> The images are removed for the whole Docker host, not for one installation. If a second installation of an older release runs on the same host (another `TILLER_HOME`, for example a test instance), upgrading the first one can remove the second one's sandbox image. That happens when no task of the second installation is running, because then no container uses the image. Its next task then waits while the image is pulled again, or fails when it cannot be pulled; `tiller setup` in that installation gets it back. To avoid this, keep all installations on one host at the same release, or upgrade them together.

## Build from source

To run a checkout instead of a release, for example with your own changes:

```bash
git clone https://github.com/TT-Labs/codetiller && cd codetiller
TILLER_BUILD=1 deploy/install.sh
```

This builds the factory image on the host, and `tiller setup` builds the sandbox image `codetiller/base:dev` from `images/base`. The compose commands then need `-f deploy/compose.yaml`.

## Limits

- There are no roles. Access is by the API token, or by [sign-in through a proxy](operations.md#sign-in-through-a-proxy).
- Backups are yours to do, apart from the copy made before a database migration.
- Images are published for x86_64 and arm64. Verified with a regular Docker daemon on x86_64 (every release, in CI) and on an arm64 Linux host; rootless Docker and SELinux-enforcing hosts have not been tried.
- One factory per working directory. Nothing stops a second one from being started on the same directory, and it must not be.
