---
title: Install on Kubernetes
description: The same factory in one namespace of a cluster, with a pod in place of every sandbox container.
---

On Kubernetes the factory runs as a Deployment and creates a pod for every agent run, dependency install and test run. Everything lives in one namespace, `tiller`, and is installed from the manifests that come with every release as `kubernetes.tar.gz`.

If you know the Docker installation, the [mapping table](#what-runs-in-the-namespace) below translates each piece.

## Requirements

- A cluster whose network plugin **enforces NetworkPolicy**. Calico, Cilium and k3s do. Plain flannel does not, and the factory will refuse to run sandboxes there: see [Network isolation](#network-isolation).
- A cluster that can pull from `ghcr.io`, or a registry of your own that holds a copy of the two images.
- A storage class that can provide a `ReadWriteOnce` volume. The manifests ask for 50 Gi.
- `kubectl` with rights to create a namespace, a Role and NetworkPolicies.
- An Anthropic API key, and a [GitHub App](configuration.md#github-app) with its private key or a GitHub token, as described in the [quickstart](quickstart.md#before-you-start).

## 1. Get the manifests

```bash
curl -fsSL https://github.com/TT-Labs/codetiller/releases/latest/download/kubernetes.tar.gz | tar xz
```

This unpacks the manifests of the latest [release](https://github.com/TT-Labs/codetiller/releases) into a directory `kubernetes`. They already name that release's image; there is no version to fill in. For a given release, take its archive instead: `https://github.com/TT-Labs/codetiller/releases/download/vX.Y.Z/kubernetes.tar.gz`.

## 2. Check the images and the address

Two images are published with every release, for x86_64 and arm64:

| Image | What it is |
| --- | --- |
| `ghcr.io/tt-labs/codetiller-factory` | The factory itself. It also runs the model gateway and the registry proxy. |
| `ghcr.io/tt-labs/codetiller-base` | The sandbox image every agent run and test run uses. |

`kubernetes/kustomization.yaml` → `images` → `newTag` is the release the archive came from; leave it. The factory uses the sandbox image with the same tag; nothing else names it.

If the cluster cannot pull from `ghcr.io`, copy both images to your registry (or build them from the repository at the release's tag: `images/factory/Dockerfile` from the repository root, `images/base`). Then set `newName` in `kustomization.yaml` to your factory image, and the environment variable `TILLER_BASE_IMAGE` in `kubernetes/tiller.yaml` to your sandbox image.

In `tiller.yaml`, the `--url` argument is the address people will open the UI at. Leave `http://127.0.0.1:4317` if you will use a port-forward; set your ingress address otherwise. The server answers only to the address it was told.

## 3. Create the namespace and the secrets

```bash
kubectl apply -f kubernetes/namespace.yaml
kubectl -n tiller create secret generic tiller-secrets \
  --from-literal=ANTHROPIC_API_KEY=... \
  --from-literal=TILLER_GATEWAY_ADMIN_TOKEN="$(openssl rand -hex 32)"
```

`TILLER_GATEWAY_ADMIN_TOKEN` is a secret shared by the factory, the model gateway and the registry proxy. It must be at least 32 characters; the command above generates one.

Then the factory's GitHub credential: a GitHub App, or a personal token.

### With a GitHub App (recommended)

[Create the app](configuration.md#github-app) on GitHub and install it on the repositories. Put its App ID and private key into the Secret `tiller-github-app`:

```bash
kubectl -n tiller create secret generic tiller-github-app \
  --from-literal=app-id=123456 \
  --from-file=private-key.pem=app.private-key.pem
```

The manifests read `TILLER_GITHUB_APP_ID` from it and mount the key at `/etc/tiller/github-app/private-key.pem`, readable only by the factory's user (`TILLER_GITHUB_APP_KEY_FILE` points there). The gateway, the registry proxy and the sandbox pods never get it.

### With a personal token

Add the token to `tiller-secrets` (or pass `--from-literal=TILLER_GITHUB_TOKEN=...` when you create it above):

```bash
kubectl -n tiller patch secret tiller-secrets --type merge \
  -p '{"stringData":{"TILLER_GITHUB_TOKEN":"..."}}'
```

When both are there, the app is used.

## 4. Apply and check

```bash
kubectl apply -k kubernetes
kubectl -n tiller get pods                      # tiller, tiller-gateway, tiller-registry
kubectl -n tiller exec deploy/tiller -- tiller doctor
kubectl -n tiller exec deploy/tiller -- tiller audit
```

`tiller doctor` must end with `ready`. Its workspace check starts a real sandbox pod, so it also proves that the image can be pulled, that the volume is shared, and that the network policies are in force. With a GitHub App it checks that the pod reads the key, that GitHub accepts it, and that the app is installed with the permissions it needs on every repository; each failure says what to do: [Doctor: the GitHub App](operations.md#the-github-app). After you change a Secret, restart the factory (`kubectl -n tiller rollout restart deploy/tiller`): it reads them when it starts. `tiller audit` then probes the trust boundary from inside the pods.

## 5. Onboard a repository and open the UI

```bash
kubectl -n tiller exec deploy/tiller -- tiller repo add acme/shop
kubectl -n tiller logs deploy/tiller | grep 'tiller ui'      # the link with the API token
kubectl -n tiller port-forward svc/tiller 4317:4317
```

With the port-forward running, open the printed link. Keep the local port at 4317: the server refuses requests for a host it was not told about, and a different local port is a different host.

For a team, put an ingress with TLS in front of the `tiller` Service and set `--url` to its address.

## What runs in the namespace

| Piece | Kubernetes object | Docker equivalent |
| --- | --- | --- |
| The factory (CLI, API, UI, worker) | Deployment `tiller`, one replica | the `tiller` container |
| Its working directory | PersistentVolumeClaim `tiller-home` | `TILLER_HOME` on the host |
| Model gateway, registry proxy | Deployments and Services `tiller-gateway`, `tiller-registry` | the two containers the factory starts |
| Every agent run, install, test run | a Pod the factory creates and removes | `docker run --rm` |
| Workspace, dependency volumes | sub-paths of the claim, mounted into the pod | bind mounts, named volumes |
| Who may reach what | NetworkPolicy by pod label (`tiller-network`) | Docker networks without a route out |
| Secrets | Secrets `tiller-secrets` and `tiller-github-app` | `.env` and the app's key file |

To watch it work, queue a run and list the pods as they come and go:

```bash
kubectl -n tiller get pods -w
```

## How it is locked down

### The factory's reach into the cluster

The factory's service account has a Role with `create`, `get`, `list` and `delete` on pods of its own namespace, and nothing else. The namespace enforces the `restricted` Pod Security Standard, so the cluster refuses a privileged pod whoever asks for it.

Sandbox pods get no service account token, no capabilities and no service links, and run as uid 1000 with the runtime's default seccomp profile.

### The model key

The model key is the gateway's alone. The factory's pod does not have it. The factory opens and closes runs on the gateway over the network with the shared secret; an agent pod has the gateway's address and no secret. The same secret is how the factory tells the registry proxy which [Go modules](trust-boundary.md#go-modules-are-served-by-list) an install may read; an install pod has the proxy's address and no secret.

### Network isolation

Isolation is done by the cluster's NetworkPolicy, selected by pod label: a sandbox pod may reach nothing, an agent pod only the gateway, an install pod only the registry proxy. The gateway and the registry proxy take connections from those pods and from the factory's pod only.

The factory does not take this on trust. Measured on k3s, a new pod has the open network for a second or two before its policy is in place. So every sandbox pod first checks that it cannot connect to the cluster's API, twice in a row, and that its one allowed route works. Only then does it run its command. A pod that can still reach the API after 20 seconds runs nothing and says why. A cluster that does not enforce policies at all is caught the same way.

### Output

What a pod prints is written to files on the claim and read by the factory, never followed through a symlink. It is not taken from the cluster's logs. That gives the factory the exact bytes, with stdout and stderr apart.

## Storage

Sandbox pods mount parts of the factory's claim. They are therefore scheduled onto the node the factory runs on, and a `ReadWriteOnce` claim is enough. The consequence: all runs share one node. Size that node for the number of runs you want in parallel.

## Upgrade

Download the archive of the new release as in [step 1](#1-get-the-manifests) (it overwrites the files in `kubernetes`, so keep your edits elsewhere first), carry over what you changed in your copy (`--url`, `newName`, `TILLER_BASE_IMAGE`, if you set them; for a copied sandbox image use the new release's tag), and apply again. Repositories onboarded without an image of their own move to the new sandbox image. The database is migrated when the new factory opens it: see [Operations](operations.md#upgrades-and-the-database).

The gateway and the registry proxy are Deployments of the factory image; restart them with `kubectl -n tiller rollout restart deploy/tiller-gateway deploy/tiller-registry`. The factory and the registry proxy must be of the same release, with `registry.yaml` and `network.yaml` of that release applied: the factory grants each Go install its modules at the proxy, and a proxy that takes no grant (no `TILLER_ADMIN_TOKEN`, or a policy that keeps the factory out) fails those installs with `registry proxy did not take the grant of Go modules`.

Nothing removes the images of the old release from the nodes: the kubelet does that. Its image garbage collection deletes unused images, least recently used first, once a node's image filesystem is more than `imageGCHighThresholdPercent` full (85 % by default). It stops when usage is below `imageGCLowThresholdPercent` (80 %). The old images are about 3 GB per release. On nodes with small disks, lower these thresholds in the kubelet configuration, or let the node pressure eviction of your provider handle it. A sandbox pod that runs out of space while the kubelet catches up fails with `No space left on device`. The task's timeline shows that line: see [Operations](operations.md#disk). `tiller doctor` does not check node disks; `kubectl describe node` shows `DiskPressure`.

## Limits

- Runs on several nodes are not built. Spreading them needs `ReadWriteMany` storage.
- There is no limit on the number of processes per pod. Docker has `--pids-limit`; here it is missing.
- Each pod costs about two seconds more than a Docker container, mostly the network check.
- Verified on a single-node k3s cluster. Other network plugins and managed clusters (EKS, GKE, AKS) have not been tried.
- There is no Helm chart and no ingress manifest, and no images in a public registry.
- `tiller setup` and `tiller gateway stop` are for Docker hosts and refuse to run here.
- The benchmark commands (`tiller benchmark` and the rest of [Evals](evals.md)) were not run on Kubernetes.
