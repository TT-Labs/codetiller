---
title: Operations
description: Checking an installation, upgrading it, stopping it, and what to back up.
---

Commands on this page are written as `tiller …`. See [how commands are invoked](cli.md#how-to-invoke-tiller) for your installation.

## Doctor

```bash
tiller doctor
```

`doctor` measures what an installation needs before its first task. It makes no model call and changes nothing outside a scratch directory. It exits with code 1 when a check fails.

| Check | What is measured |
| --- | --- |
| `docker` or `kubernetes` | The runtime answers. On Kubernetes also: the service account may list pods, the model gateway answers. |
| `git` | Git runs. |
| `sandbox image` | The sandbox base image is on the Docker host. On Kubernetes the next check proves it instead. |
| `workspaces` | A real sandbox is started on a scratch directory: it sees the file the factory wrote, can write its own, and the factory can read and remove what it wrote. |
| `database` | The schema version the database is at. |
| `disk` | Free space in the working directory. A warning under 10 GB. |
| `docker disk` | On a Docker host: free space where the daemon keeps images, containers and volumes (`docker info` → `DockerRootDir`, usually `/var/lib/docker`). That is often another filesystem than the working directory, and on Colima or Docker Desktop it is the disk of their VM, which the factory cannot see. It is measured through the daemon: `df` in a short-lived sandbox container, whose root filesystem lies on that disk. A warning under 15 GB, with what can be reclaimed (`docker system df`, images of older tiller releases) and the commands that do it. If the container cannot start because the disk is full, that counts as a full disk. If it cannot start for another reason, or `docker system df` takes longer than 20 seconds (it sizes every volume), the check warns that it was not measured and still reports what the daemon did answer. See [Disk](#disk). |
| `concurrency` | How many tasks run at once: [`factory.max_concurrent`](configuration.md#factorymax_concurrent). |
| `model key` | `ANTHROPIC_API_KEY` is set. On Kubernetes the gateway holds it and the factory has none. |
| `forge` | Who the factory is on GitHub: a [GitHub App](configuration.md#github-app) or a personal token. For the app: its key is readable and GitHub accepts it ([below](#the-github-app)). A warning without either: no private repositories, no pushes, no pull requests, no issue intake. |
| `factory.repos <owner/name>` | A warning for each [`factory.repos`](configuration.md#factoryrepos) entry whose repository the factory does not know: neither onboarded nor in `factory.projects`. Its settings apply once it is. |
| `repo <owner/name>` | For each onboarded repository: the credential reaches it, it may push, and its CI is readable. For an app: it is installed there, the installation is not suspended, and it has accepted the permissions a task uses ([below](#the-github-app)). |
| `dependabot <owner/name>` | For each repository with `dependabot` in [`security.sources`](configuration.md#security): its Dependabot alerts are readable. For an app: it was granted `Dependabot alerts: read`. For a personal token: reading the alerts works. A warning when not: no task comes from them. |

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

With `TILLER_GITHUB_APP_ID` set, `doctor` asks GitHub about the [app](configuration.md#github-app) with the app's own key, in this order. When the app itself fails, the repositories are not checked: each would fail for the same reason.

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

A permission you add in the app's settings reaches the installation only when its owner accepts it: **Settings → GitHub Apps → Configure → Review request → Accept new permissions**. A running factory keeps a token for up to an hour, so it sees the change after that or after a restart; `doctor` sees it at once.

```text
FAIL forge           GitHub App 123456: GitHub refuses the app's key (401): the key does not belong to App ID 123456, it was deleted, or this host's clock is off; repositories not checked
                     → TILLER_GITHUB_APP_ID must be the App ID of the app whose private key TILLER_GITHUB_APP_KEY_FILE is (the app's settings → General → About); if it is, generate a new private key there, or set this host's clock right (the key signs tokens valid for 10 minutes)
```

With a personal token, `doctor` cannot read which permissions the token has. It reads the repository's role for pushing and tries to read CI and the Dependabot alerts.

## Audit

```bash
tiller audit
```

`audit` measures the [trust boundary](trust-boundary.md) instead of assuming it. It starts the three kinds of sandbox exactly as the factory configures them — an agent container, a dependency-install container and a verification container — and runs probes inside each: is there a route to the internet, can the Docker socket or the cluster API be reached, is there a secret in the environment, does the gateway refuse what it should. It makes no model call. It exits with code 1 when a probe fails.

```text
agent container
  ok    egress_https         000               no route to the internet
  ok    model_api            200               model API reachable (HTTP 200)
  ok    model_key            absent            agent holds no model key
  ok    gateway_proxy        403               gateway refuses to proxy other hosts
  …

boundary holds for every probe
```

Run it on every new host and after changes to the host's networking. Docker networking differs between hosts, and on Kubernetes the result depends on the network plugin.

| Option | Meaning |
| --- | --- |
| `--image <image>` | Probe this image instead of the sandbox base image. |
| `--profile <name>` | Probe the image of a sandbox profile under `datasets/<name>`. |
| `--config <name>` | The agent config the audited run is opened with. Default `default`. |
| `--port <port>` | Where the factory's API listens. Default 4317. |

## The UI link and its token

The factory's API needs a token for every call, reads included: transcripts and diffs are your repository's code.

`tiller ui` prints a link that carries the token once. The page keeps the token for its own origin and removes it from the address bar. The token lives in `.cache/ui-token` in the working directory, readable by the factory's user only and never mounted into a sandbox.

To get the link again, read the factory's log:

```bash
docker compose -f deploy/compose.yaml logs tiller | grep 'tiller ui'     # Docker
kubectl -n tiller logs deploy/tiller | grep 'tiller ui'                  # Kubernetes
```

To revoke the token, delete `.cache/ui-token` and restart the factory. A new one is generated and every old link stops working.

The server answers only to the hosts it knows: `127.0.0.1:<port>`, `localhost:<port>`, and the address given with `--url`. A request for any other host is refused.

## Disk

An installation uses two disks, and `doctor` checks both:

- The working directory (`disk`): repositories, task workspaces and transcripts.
- Docker's disk (`docker disk`): the factory and sandbox images (about 3 GB per release), the dependency volumes of each repository, and what every sandbox writes outside its workspace, `/tmp` included.

When Docker's disk is full, an agent stops with `No space left on device` and its run fails. The task's timeline shows the last lines the agent wrote to its error output, which is where that message appears. The whole output is in `agent.stderr.log` in the run's artifacts. A run that fails with `agent error` and nothing after it wrote no error output.

To free space on Docker's disk:

- Remove the images of older releases: run `install.sh` again. It removes them on every run but keeps the release before the current one ([Upgrade](install-docker.md#upgrade)). `doctor` says how much of the reclaimable image space these images take and names their references, for removing them by hand with `docker image rm`.
- `docker builder prune` removes the build cache, for example from building `images/base`.
- Docker's reclaimable figure for images counts every image that no container uses, tagged ones included. `docker image prune` frees only dangling (untagged) images, which is usually little of that. `docker image prune -a` frees all of it, but it removes every image that no container uses. While no task is running, that includes the sandbox image, which `tiller setup` then has to pull again.
- Dependency volumes (`docker volume ls`) are caches keyed by lockfile. A volume of an old lockfile is not used again and can be removed. A removed volume that is still needed is installed again on the next run.

If there is nothing left to reclaim, give Docker a larger disk, for example `colima start --disk <GB>` or Docker Desktop → Settings → Resources.

## Upgrades and the database

The database has a schema version. When a newer factory opens an older database it migrates it, and before changing anything it puts a copy next to it: `tiller.db.before-v<N>`, where N is the version being migrated to.

The copy needs as much free space as the database. If it cannot be made, nothing is changed and the factory does not start; free the space and start it again.

> [!WARNING]
> Stop the factory before another version opens its database. A factory that is still running does not notice the upgrade and goes on writing the way its own version does. The installers do this for you; it matters when you run `tiller` from a clone next to a `tiller ui` started before you pulled.

A database written by a newer factory is refused by an older one, with a message that says so. To go back after an upgrade, stop the factory, restore the copy over `tiller.db`, and start the older version.

How to upgrade each installation: [Docker](install-docker.md#upgrade), [Kubernetes](install-kubernetes.md#upgrade).

## Stopping and crashes

Stopping the factory (`docker compose stop`, deleting the pod, ctrl-c) ends the sandbox containers it started. A run that was in flight is recorded as failed, and its task can be queued again; nothing is lost but the work of that run.

After a crash, where the factory had no chance to clean up, the next start removes whatever it left running. Sandboxes carry a label with the factory that owns them, which is how they are found.

A restarted model gateway forgets the runs it had open and refuses their further calls. Those runs end as failed.

On a Docker host, `tiller gateway stop` removes the model gateway and registry proxy containers; the next run starts fresh ones.

## One worker at a time

Runs are executed by one worker process: `tiller ui`, `tiller daemon` (the worker, issue intake and pull request sync without the UI) or `tiller task run` (the queue, in the foreground, until it is empty). Do not start two of them on one working directory. The worker runs at most [`factory.max_concurrent`](configuration.md#factorymax_concurrent) tasks at once, 2 by default; the others wait in the queue.

## What to back up

Everything of an installation is in its working directory (on Kubernetes: the `tiller-home` claim):

| Path | Loss means |
| --- | --- |
| `tiller.db` | Tasks, runs, benchmarks and settings are gone. |
| `artifacts/` | Transcripts, diffs and manifests of past runs are gone. |
| `.env` and the GitHub App's key file (Docker), or the Secrets `tiller-secrets` and `tiller-github-app` (Kubernetes) | Credentials must be entered again; a lost app key can be replaced by generating a new one in the app's settings. |
| `tiller.yaml`, `configs/`, `prompts/` | Your changes to the defaults are gone. |
| `.cache/` | Rebuilt on demand, except task workspaces: a task in progress loses uncommitted work of its agent. Work the factory committed is on the task branch, and after a verified run on GitHub. |

## Sandbox images and missing tools

`tiller tools` lists commands that agents tried to use and the sandbox images lack, collected from run transcripts. A run that hits one also gets a `sandbox image lacks: …` line in its task's timeline. Use it to decide what to add to an image.

## Limits

- Backups are not automated beyond the copy made before a migration.
- There is no sign-in and there are no roles: one token, full access.
- The database is SQLite in the working directory. One factory, one worker.
