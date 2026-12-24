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
- An Anthropic API key, and a [GitHub App](configuration-server.md#github-app) with its private key or a GitHub token, as described in the [quickstart](quickstart.md#before-you-start).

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

In `tiller.yaml`, the `--url` argument is the address people will open the UI at. Leave `http://127.0.0.1:4317` if you will use a port-forward; set your ingress address otherwise. The server answers only to that address and to `127.0.0.1` and `localhost` on port 4317.

## 3. Create the namespace and the secrets

```bash
kubectl apply -f kubernetes/namespace.yaml
kubectl -n tiller create secret generic tiller-secrets \
  --from-literal=ANTHROPIC_API_KEY=... \
  --from-literal=TILLER_GATEWAY_ADMIN_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=TILLER_REGISTRY_ADMIN_TOKEN="$(openssl rand -hex 32)"
```

`TILLER_GATEWAY_ADMIN_TOKEN` is a secret the factory shares with the model gateway: with it the factory opens and closes runs. `TILLER_REGISTRY_ADMIN_TOKEN` is a second one, which the factory shares with the registry proxy: with it the factory tells the proxy which Go modules an install may read. They are two secrets on purpose. The registry proxy never gets the gateway's. Each must be at least 32 characters; the command above generates them.

Then the factory's GitHub credential: a GitHub App, or a personal token.

### With a GitHub App (recommended)

[Create the app](configuration-server.md#github-app) on GitHub and install it on the repositories. Put its App ID and private key into the Secret `tiller-github-app`:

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

**The first `tiller doctor` waits for the sandbox image.** The first sandbox pod on a node pulls it, about 3.75 GB unpacked: some minutes on a fast connection, ten or more on a slow one. `doctor` waits up to 12 minutes for that and says so every minute. If the pull takes longer it fails on `sandbox image` with `the cluster is still pulling …`: nothing is wrong yet, run it again a few minutes later. `kubectl -n tiller get events` shows what the node is doing. (`doctor` cannot show that itself: the factory's service account may not read events.) An image that cannot be pulled at all is reported with the cluster's own reason, such as `ErrImagePull`.

`tiller doctor` must end with `ready`. It starts real sandbox pods, so it also proves that the image can be pulled, that the volume is shared, and that the network policies are in force. It asks the model API, through the gateway, whether it accepts the model key. With a personal token it asks GitHub whose it is, and fails on `forge` when GitHub refuses it. With a GitHub App it checks that the pod reads the key, that GitHub accepts it, and that the app is installed with the permissions it needs on every repository; each failure says what to do: [Doctor: the GitHub App](operations.md#the-github-app). After you change a Secret, restart what reads it, because a pod reads a Secret when it starts: the factory (`kubectl -n tiller rollout restart deploy/tiller`), and for the model key the gateway (`deploy/tiller-gateway`). `tiller audit` then probes the trust boundary from inside the pods.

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

The right to create pods in a namespace is also the right to mount what that namespace holds. The factory never asks for such a pod, but whoever had its service account token could: a pod that mounts `tiller-secrets` would read the model key, which the factory itself does not have. Role-based access control cannot say "pods, but not with Secrets". An admission policy can, and the archive has one that is not applied with the rest, because it is cluster-wide and needs a cluster admin:

```bash
kubectl apply -f kubernetes/admission.yaml
```

It needs Kubernetes 1.30 or later (`ValidatingAdmissionPolicy`). It judges the pod as it is after the cluster's mutating webhooks changed it, so do not apply it where a webhook adds to pods of this namespace: sidecar injection (a service mesh) adds a container, volumes and often an init container, and every sandbox pod would then be refused (`tiller doctor` fails on `sandbox image` with the policy's message). Exclude the namespace from injection, which sandbox pods need anyway: they have no network for a sidecar to use. With it, the only pod the factory's service account can create is a sandbox pod as the factory builds one: labelled `app.kubernetes.io/name: tiller-sandbox` (so the network policies apply to it), without a service account token, with no volume but the claim and scratch space, and with no environment variable taken from a Secret or a ConfigMap. The policy names the namespace `tiller` and the service account `tiller`; change both in the file if you changed them. Check it after applying. `tiller doctor` must still start its sandbox pod. And this request, a sandbox pod in every respect except that it mounts `tiller-secrets`, made as the factory's service account, must be refused by the policy (`--dry-run=server` creates nothing either way):

```bash
kubectl -n tiller run probe --image=busybox --restart=Never --dry-run=server \
  --as=system:serviceaccount:tiller:tiller \
  --labels=app.kubernetes.io/name=tiller-sandbox \
  --overrides='{"spec":{"automountServiceAccountToken":false,
    "securityContext":{"runAsNonRoot":true,"runAsUser":1000,"seccompProfile":{"type":"RuntimeDefault"}},
    "containers":[{"name":"probe","image":"busybox","command":["true"],
      "securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
      "volumeMounts":[{"name":"s","mountPath":"/s"}]}],
    "volumes":[{"name":"s","secret":{"secretName":"tiller-secrets"}}]}}'
```

The answer names the policy: `ValidatingAdmissionPolicy 'tiller-sandbox-pods' … denied request: a sandbox pod mounts the working directory's claim and scratch space only`. If it prints `pod/probe created (server dry run)`, the policy is not in force.

Without the policy the Secrets of the namespace are within reach of that token: see [Known open](trust-boundary.md#known-open). Sandbox pods are not moved to a namespace of their own, because a pod mounts parts of the factory's claim and a claim cannot be mounted from another namespace.

### The model key

The model key is the gateway's alone. The factory's pod does not have it. The factory opens and closes runs on the gateway over the network with the secret the two share (`TILLER_GATEWAY_ADMIN_TOKEN`); an agent pod has the gateway's address and no secret. The gateway takes run administration only with that secret, from whatever address the call comes: a call from the pod's own loopback without it is refused too.

A second secret (`TILLER_REGISTRY_ADMIN_TOKEN`) is how the factory tells the registry proxy which [Go modules](trust-boundary.md#go-modules-are-served-by-list) an install may read; an install pod has the proxy's address and no secret. The registry proxy's pod is not given the gateway's secret: it reads what the public registries answer and is reachable by install code, and somebody who took it over must not be able to open runs. `tiller doctor` (`registry secret`) and `tiller audit` (`registry_secret`) report a registry secret that is missing or is the gateway's.

### Network isolation

Isolation is done by the cluster's NetworkPolicy. A first policy (`default-deny`) closes every pod of the namespace in both directions, whatever its labels; the others open what each kind of pod needs:

| Pod | In | Out |
| --- | --- | --- |
| A sandbox pod | nothing | nothing |
| An agent's pod (`tiller-network: tiller-agents`) | nothing | the gateway, port 8080 |
| An install's pod (`tiller-network: tiller-install`) | nothing | the registry proxy, port 8081 |
| The gateway | agents' pods and the factory, port 8080 | DNS; port 443 outside the private ranges (the model API) |
| The registry proxy | installs' pods and the factory, port 8081 | DNS; port 443 outside the private ranges (the registries) |
| The factory | no pod | everything, or with `factory-egress.yaml` only what it needs (below) |
| Any other pod in the namespace | nothing | nothing |

A sandbox pod lets nothing in, so the pod of one run cannot reach a port the pod of another run opens.

The factory lets no pod in. `kubectl port-forward` still works, because it does not arrive as a connection from a pod, and so do the kubelet's probes: they come from the node, and the policies rely on the network plugin not applying a pod's policy to traffic from its own node. Calico, Cilium, the AWS VPC CNI and k3s do not by default. On a plugin that does, the three Deployments never become ready: admit the node's address to their ports. An ingress controller does need to be let in: add a policy that admits its pods to port 4317, as in [Other proxies, and Kubernetes](operations.md#other-proxies-and-kubernetes). So does anything else that connects to the `tiller` Service from outside the pod, such as a `LoadBalancer` or `NodePort` in front of it: admit its source addresses with an `ipBlock`. Policies add up, so yours and the shipped ones apply together.

The gateway and the registry proxy find the model API and the registries by DNS, and their policies let them ask one place: pods labelled `k8s-app: kube-dns` in `kube-system`, on port 53. That is CoreDNS or kube-dns as most clusters run it. Two set-ups do not match, and there the gateway cannot resolve the model API (its log says `upstream error: EAI_AGAIN` or `ENOTFOUND`, and every run fails):

- **NodeLocal DNSCache**: pods ask `169.254.20.10` on the node. Add to the `egress` of the policies `gateway` and `registry`: `- to: [{ ipBlock: { cidr: 169.254.20.10/32 } }]` with ports 53 UDP and TCP.
- **OpenShift**: DNS pods are in `openshift-dns`, labelled `dns.operator.openshift.io/daemonset-dns: default`, on port 5353. Add a rule with that `namespaceSelector` (`kubernetes.io/metadata.name: openshift-dns`), that `podSelector`, and ports 5353 UDP and TCP.

Keep such additions in a policy of your own, so that the next release's `network.yaml` does not remove them.

**The factory's way out** is the policy `factory-egress`, which ships in two files. `factory-egress-open.yaml` lets it connect to anything, and is what `kubectl apply -k` applies. The factory cannot work without the cluster's API server, and that address differs from cluster to cluster: it is a node or provider address, usually in a private range, so a policy that guessed it wrong would stop every task. `factory-egress.yaml` is the closed one: the gateway and the registry proxy (ports 8080 and 8081), DNS, port 443 outside the private ranges (GitHub), and your API server. To use it:

1. Ask the cluster for the API server's address and port as a pod reaches it: `kubectl get endpoints kubernetes -o jsonpath='{range .subsets[*]}{.addresses[*].ip}{" "}{.ports[*].port}{"\n"}{end}'`.
2. In `factory-egress.yaml`, replace `API_SERVER_ADDRESS` with it (one `ipBlock` for each address) and `6443` with the port if it differs. The file says what to change on Cilium, which does not match the API server with `ipBlock`, and for a GitHub Enterprise or a proxy on a private address.
3. In `kustomization.yaml`, name `factory-egress.yaml` in place of `factory-egress-open.yaml`, and apply. Both files define the same policy, so one replaces the other. Carry both edits over on every upgrade.
4. Run `tiller doctor`: it fails on `kubernetes` when the API server is out of the factory's reach, and on `forge` when GitHub is. Then run a task.

With the placeholder still in it the cluster refuses the file and the policy that was there stays. Neither `tiller doctor` nor `tiller audit` can tell you which of the two is in force: the factory's service account may read pods and nothing else, and it is not given more for this. `kubectl -n tiller get networkpolicy factory-egress -o yaml` shows it.

The factory does not take this on trust. Measured on k3s, a new pod has the open network for a second or two before its policy is in place. So every sandbox pod first checks that it cannot connect to the cluster's API, twice in a row, and that its one allowed route works. Only then does it run its command. A pod that can still reach the API after 20 seconds runs nothing and says why. A cluster that does not enforce policies at all is caught the same way.

### Output

What a pod prints is written to files on the claim and read by the factory, never followed through a symlink. It is not taken from the cluster's logs. That gives the factory the exact bytes, with stdout and stderr apart.

## Storage

Sandbox pods mount parts of the factory's claim. They are therefore scheduled onto the node the factory runs on, and a `ReadWriteOnce` claim is enough. The consequence: all runs share one node. Size that node for the number of runs you want in parallel.

What a pod may write:

- **To the claim** (its workspace, and what it prints): the factory measures it while the pod runs and stops the pod past [`factory.workspace_gb`](configuration-factory.md#factoryworkspace_gb), 10 GB by default. The claim's size (`storage.yaml`, 50 GiB) is the bound for everything on it together, the dependency volumes and package caches included; where the storage class enforces the size, a full claim fails writes with `No space left on device`, for the factory's database too.
- **To the node's disk** (the container's own filesystem, `/tmp`): every sandbox pod has an `ephemeral-storage` limit of 10 GiB and a request of 256 MiB. A pod that writes more is evicted by the kubelet, and its run fails with the kubelet's message. Change the limit with [`factory.container_gb`](configuration-factory.md#factorycontainer_gb) in `tiller.yaml`, or with `TILLER_EPHEMERAL_STORAGE` on the factory's container, which wins.

### When a pod is stopped

A pod that is stopped early (its time ran out, it wrote too much) may write until its last process has ended. The factory deletes it and waits, up to 60 seconds, until the cluster says that its container has ended or that the pod is gone. Only then does it read or change the workspace. A pod that does not end in that time fails the run with `the pod … did not stop within 60 s`; `kubectl -n tiller describe pod <name>` says what holds it.

Before each use of a task's workspace (a run, an update of the branch, a verification) the factory asks the cluster whether a sandbox pod that mounts it writable still has a container that has not ended. While there is one, the task is refused with `the pod … may still write into the task's workspace`; try again when the pod is gone. Other tasks are not affected. Onboarding does the same with its own checkout: it ends with that line, records nothing, and can be run again.

A starting factory removes the pods a killed one left and waits up to 10 seconds for them. It starts all the same when one does not stop, and its log names the pod. After the loss of a node a pod can stay `Terminating` until the node is back or is removed from the cluster. Once you are sure that the node is down, `kubectl -n tiller delete pod <name> --force --grace-period=0` makes the cluster forget the pod.

## Upgrade

Download the archive of the new release as in [step 1](#1-get-the-manifests) (it overwrites the files in `kubernetes`, so keep your edits elsewhere first), carry over what you changed in your copy (`--url`, `newName`, `TILLER_BASE_IMAGE`, if you set them; for a copied sandbox image use the new release's tag), and apply again. Repositories onboarded without an image of their own move to the new sandbox image. The database is migrated when the new factory opens it: see [Operations](operations.md#upgrades-and-the-database).

The gateway and the registry proxy run the factory image, so applying a new release replaces their pods too. Where the image reference did not change (a tag of your own that you reuse), restart them: `kubectl -n tiller rollout restart deploy/tiller-gateway deploy/tiller-registry`. The factory and the registry proxy must be of the same release, with `registry.yaml` and `network.yaml` of that release applied: the factory grants each Go install its modules at the proxy, and a proxy that takes no grant (no `TILLER_REGISTRY_ADMIN_TOKEN` in `tiller-secrets`, or a policy that keeps the factory out) fails those installs with `registry proxy did not take the grant of Go modules`.

Then run `tiller doctor` and `tiller audit` again.

### Steps by release

Some releases need a step of their own, once. They add up: do those of every release after the one you come from, oldest first, not only those of the release you install.

#### 0.2.0

Coming from a release before 0.2.0:

1. **Give the registry proxy its own secret**, before you apply. The Secret `tiller-secrets` of an earlier release has no `TILLER_REGISTRY_ADMIN_TOKEN`, and the registry proxy is no longer given the gateway's secret. Add the key:

   ```bash
   kubectl -n tiller patch secret tiller-secrets --type merge \
     -p "{\"stringData\":{\"TILLER_REGISTRY_ADMIN_TOKEN\":\"$(openssl rand -hex 32)\"}}"
   ```

   Then apply, and restart what reads it: `kubectl -n tiller rollout restart deploy/tiller-registry deploy/tiller`. Without the key everything starts and runs except installs of repositories with Go modules, which fail with `registry proxy: no admin secret`; the factory logs a warning when it starts, and `tiller doctor` shows it as `registry secret`.
2. **Let in what people reach the UI through**: an ingress controller, or a `LoadBalancer` or `NodePort` in front of the `tiller` Service. The namespace is now closed by default and the factory's pod lets nothing in. Before you apply, add a policy that admits it to port 4317: for an ingress controller its pods, as in [Other proxies, and Kubernetes](operations.md#other-proxies-and-kubernetes); for a `LoadBalancer` or `NodePort` its source addresses, with an `ipBlock` ([Network isolation](#network-isolation)). A port-forward needs nothing.
3. **Apply `admission.yaml`** as a cluster admin, if the cluster is 1.30 or later: see [The factory's reach into the cluster](#the-factorys-reach-into-the-cluster).

#### 0.3.0

Nothing to change in the manifests. The database moves to schema version 20 when the new factory first opens it, and a copy of it as it was is kept next to it: `tiller.db.before-v20`, on the `tiller-home` claim.

> [!WARNING]
> A 0.2.0 factory refuses the upgraded database. The copy is the only way back to 0.2.0: keep it until you are sure you stay. What the factory did after the upgrade is not in it. See [Upgrades and the database](operations.md#upgrades-and-the-database).

#### 0.4.0

Nothing to change in the manifests. Read [Upgrading to 0.4.0](operations.md#upgrading-to-040) first: some checks are to be made while the older version still runs. The database moves to schema version 22, with the copy `tiller.db.before-v22` on the `tiller-home` claim. After applying, restart the gateway and the registry proxy as above.

#### 0.5.0

The model gateway and the registry proxy run `gateway.ts` and `registry.ts` in place of the `.mjs` files. Nothing to do when you apply the manifests of the release. A patch or a copy of yours that sets their `command` (for `TILLER_MAX_BODY_MB`, for example) has to name the new files: with the old ones the pods do not start.

The gateway's manifest has a new `emptyDir` volume and `TILLER_STATE_DIR`, where it writes down what its runs spend. With a manifest that lacks them the gateway works as before and forgets its runs when its container restarts.

### Images of the old release

Nothing removes the images of the old release from the nodes: the kubelet does that. Its image garbage collection deletes unused images, least recently used first, once a node's image filesystem is more than `imageGCHighThresholdPercent` full (85 % by default). It stops when usage is below `imageGCLowThresholdPercent` (80 %). The old images are about 3 GB per release. On nodes with small disks, lower these thresholds in the kubelet configuration, or let the node pressure eviction of your provider handle it. A sandbox pod that runs out of space while the kubelet catches up fails with `No space left on device`. The task's timeline shows that line: see [Operations](operations.md#disk). `tiller doctor` does not check node disks; `kubectl describe node` shows `DiskPressure`.

## Limits

- Runs on several nodes are not built. Spreading them needs `ReadWriteMany` storage.
- There is no limit on the number of processes per pod. Docker has `--pids-limit`; here it is missing.
- Each pod costs about two seconds more than a Docker container, mostly the network check.
- Verified on a single-node k3s cluster. Other network plugins and managed clusters (EKS, GKE, AKS) have not been tried.
- There is no Helm chart and no ingress manifest.
- `tiller setup` and `tiller gateway stop` are for Docker hosts and refuse to run here.
- The benchmark commands (`tiller benchmark` and the rest of [Evals](evals.md)) were not run on Kubernetes.
