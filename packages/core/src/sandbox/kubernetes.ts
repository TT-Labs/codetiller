import { readFileSync } from 'node:fs'
import { mkdir, readdir, rm, rmdir } from 'node:fs/promises'
import https from 'node:https'
import { isAbsolute, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { UserError } from '../util/errors.js'
import { openRegular, readFully } from '../util/read.js'
import { type DiskWatch, stoppedLine, watchDisk } from './disk.js'
import type { InstallAccess, InstallGrant, RegistryProxy } from './registry.js'
import {
  type ExecRequest,
  type ExecResult,
  headOf,
  joinEnds,
  MAX_OUTPUT,
  type WorkerSandbox,
} from './sandbox.js'

/** The few calls the sandbox makes to the Kubernetes API: pods of one namespace. */
export interface KubeApi {
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>
}

const ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount'

/** The namespace of the pod this process runs in. */
export const inClusterNamespace = () => readFileSync(`${ACCOUNT}/namespace`, 'utf8').trim()

/**
 * The API as a pod sees it: the cluster's address from the environment, the pod's service
 * account as the credential. The token is read for every call: the kubelet replaces it.
 */
export class InClusterApi implements KubeApi {
  private readonly ca = readFileSync(`${ACCOUNT}/ca.crt`)
  private readonly host = process.env.KUBERNETES_SERVICE_HOST
  private readonly port = Number(process.env.KUBERNETES_SERVICE_PORT ?? 443)

  call(method: string, path: string, body?: unknown) {
    const { host, port, ca } = this
    if (!host) return Promise.reject(new Error('not in a Kubernetes pod (KUBERNETES_SERVICE_HOST)'))
    const token = readFileSync(`${ACCOUNT}/token`, 'utf8').trim()
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = https.request(
        {
          host,
          port,
          path,
          method,
          ca,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(payload ? { 'content-type': 'application/json' } : {}),
          },
          timeout: 30_000,
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8').on('data', (c: string) => {
            text += c
          })
          res.on('end', () => {
            let parsed: unknown = text
            try {
              parsed = JSON.parse(text)
            } catch {}
            resolve({ status: res.statusCode ?? 0, body: parsed })
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`Kubernetes API ${method} ${path}: timed out`)))
      req.on('error', reject)
      req.end(payload)
    })
  }
}

export interface KubernetesSandboxOptions {
  api: KubeApi
  namespace: string
  /** the factory's working dir, where the claim is mounted in the factory's pod */
  home: string
  /** PersistentVolumeClaim holding the working dir: every pod gets parts of it, by sub-path */
  claim: string
  /** installs reach only this proxy */
  registry?: RegistryProxy
  /** the worker of this installation: label of its pods, so the next worker can remove leftovers */
  owner?: string
  /**
   * Labels of the factory's own pod. Sandbox pods are scheduled onto its node: a claim that one
   * node at a time may mount (ReadWriteOnce) is then enough.
   */
  colocate?: Record<string, string>
  /**
   * Per network (`none`, `tiller-agents`, ...; `*` for the rest) what a pod on it checks before
   * it runs anything. `closed`: a URL it must NOT be able to connect to (the cluster's API): a
   * cluster that does not enforce NetworkPolicy, or enforces it a moment after a pod starts,
   * would otherwise give an agent the open network without anyone noticing. `open`: a URL it
   * must be able to connect to (its gateway, its proxy), which may also take a moment.
   */
  networks?: Record<string, { closed?: string; open?: string }>
  /** how often a pod is asked for its state (ms) */
  poll_ms?: number
  /** what the operator should know of the pods a killed worker left */
  log?: (line: string) => void
  /** how long a pod that was told to stop, or an answer about the pods, may take (s); default STOP_S */
  stop_s?: number
  /** bytes of stdout, and of stderr, kept of one pod (default MAX_OUTPUT) */
  maxOutput?: number
  /**
   * how much a pod may hold in the directories of the claim it can write (its writable mounts),
   * and how often that is measured; past it the pod is stopped
   */
  disk?: DiskWatch
  /**
   * the most a pod may write outside its mounts (its container's own filesystem, `/tmp`), as a
   * Kubernetes quantity; past it the kubelet evicts the pod. Default EPHEMERAL_STORAGE.
   */
  ephemeralStorage?: string
  /** how long a pull may take on top of the probe pod's own time (s); default PULL_WAIT_S */
  pullWait_s?: number
  /**
   * `imageId` waits for a pull: called once it has taken some seconds, then every minute, with the
   * seconds it took so far
   */
  onPull?: (image: string, seconds: number) => void
}

/** what a sandbox pod may write to its node's disk outside its mounts, unless configured */
export const EPHEMERAL_STORAGE = '10Gi'

export const SANDBOX_LABEL = { 'app.kubernetes.io/name': 'tiller-sandbox' }
const IO = '/tiller-io'
const VOLUMES = '.volumes'
/** states a pod does not get out of on its own: the image is not there, the spec cannot run */
const STUCK =
  /^(ErrImagePull|ImagePullBackOff|InvalidImageName|ErrImageNeverPull|CreateContainerConfigError|CreateContainerError|RunContainerError)$/
/** how long a pod may sit in such a state, or unscheduled, before it is given up (s) */
const STUCK_S = 60
/**
 * How long the pod that asks for an image may wait for its pull. The sandbox image is some 3.75 GB
 * unpacked, and the first pod on a node waits for all of it.
 */
export const PULL_WAIT_S = 600
/** how long a pod that was told to stop may take: its second of grace, and a node that is busy (s) */
const STOP_S = 60
/** how long a starting worker waits for the pods a killed one left (s) */
const REAP_S = 10
/** what that pod has beside the pull: to be scheduled, checked and run (s) */
const PROBE_S = 120
/** when `onPull` is first told of a pull, and how often after that (s) */
const PULL_NOTE_S = { first: 5, every: 60 }
/** an output directory whose pod is gone is left alone this long: its pod may be being made */
const IO_LEFT_MS = 5 * 60_000

/**
 * Run before anything of the request, in the pod itself: $1 must not be reachable, $2 must be
 * (either may be empty), the rest is the command. Measured on k3s: a new pod has the open
 * network for a second or two before its policy is in place, so the command waits for that.
 * "Not reachable" is believed after two attempts in a row. Output goes to files the factory
 * reads from its own mount of the same claim: exact bytes, stdout and stderr apart.
 */
const WRAP = `closed="$1"; open="$2"; shift 2
fail() { echo "tiller: $1; nothing was run" > ${IO}/stderr; exit 126; }
connects() {
  if command -v curl >/dev/null 2>&1; then
    curl -sk -o /dev/null -m 1 "$1"; c=$?; [ "$c" != 7 ] && [ "$c" != 28 ]
  elif command -v node >/dev/null 2>&1; then
    node -e 'const u=new URL(process.argv[1]);const s=require("net").connect(Number(u.port)||(u.protocol==="https:"?443:80),u.hostname);s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),1000)' "$1"
  else fail "the image has neither curl nor node: the network isolation of this pod cannot be checked"; fi
}
i=0; quiet=0
while [ -n "$closed" ] && [ "$quiet" -lt 2 ]; do
  if connects "$closed"; then quiet=0; sleep 0.5; else quiet=$((quiet+1)); fi
  i=$((i+1)); [ "$i" -ge 40 ] && fail "this pod can reach $closed, which its network policy forbids: the cluster does not enforce NetworkPolicy"
done
i=0
while [ -n "$open" ] && ! connects "$open"; do
  i=$((i+1)); [ "$i" -ge 60 ] && fail "this pod cannot reach $open, which its network policy allows"
  sleep 0.5
done
exec "$@" > ${IO}/stdout 2> ${IO}/stderr`

interface PodStatus {
  phase?: string
  reason?: string
  message?: string
  conditions?: { type: string; status: string; reason?: string; message?: string }[]
  containerStatuses?: {
    imageID?: string
    state?: {
      waiting?: { reason?: string; message?: string }
      terminated?: { exitCode: number; reason?: string }
    }
  }[]
}

/** a pod as the API lists it, as far as `writer` reads it */
interface ListedPod {
  metadata: { name: string }
  spec?: {
    volumes?: { name: string; persistentVolumeClaim?: { claimName?: string } }[]
    containers?: { volumeMounts?: { name: string; subPath?: string; readOnly?: boolean }[] }[]
  }
  status?: PodStatus
}

/** Its container ran and ended (it has one, never started again): not only what the phase says. */
const hasEnded = (status?: PodStatus) => Boolean(status?.containerStatuses?.[0]?.state?.terminated)

/** docker's `4g` / `256m` as a Kubernetes quantity */
const quantity = (memory: string) => {
  const m = /^(\d+)([kmg])b?$/i.exec(memory)
  return m ? `${m[1]}${(m[2] as string).toUpperCase()}i` : memory
}

/**
 * What a pod wrote, read as data. The pod owns the directory: a symlink (to a file of the
 * factory) or a pipe in place of the file is not followed and not waited on.
 */
async function readOutput(path: string, offset: number, max = MAX_OUTPUT): Promise<Buffer> {
  const file = await openRegular(path)
  if ('refused' in file) return Buffer.alloc(0)
  const { fh, size } = file
  try {
    const length = Math.min(size, max) - offset
    if (length <= 0) return Buffer.alloc(0)
    return await readFully(fh, Buffer.alloc(length), offset)
  } finally {
    await fh.close()
  }
}

/**
 * The end of what a pod wrote, after its first `from` bytes: the last `max` bytes of the rest,
 * and how many bytes between the two are left out. Read as `readOutput` reads.
 */
async function readEnd(path: string, from: number, max: number) {
  const none = { tail: Buffer.alloc(0), dropped: 0 }
  const file = await openRegular(path)
  if ('refused' in file) return none
  const { fh, size } = file
  try {
    if (size <= from) return none
    const length = Math.min(size - from, max)
    const tail = await readFully(fh, Buffer.alloc(length), size - length)
    return { tail, dropped: size - from - length }
  } finally {
    await fh.close()
  }
}

/** A whole output file of a pod: its start and its end, with a line for what is left out. */
async function readEnds(path: string, most: number) {
  const head = await readOutput(path, 0, headOf(most))
  const { tail, dropped } = await readEnd(path, head.length, most - headOf(most))
  const decoder = new StringDecoder('utf8')
  return { text: decoder.write(head) + joinEnds(decoder, tail, dropped), dropped }
}

/**
 * Sandbox on Kubernetes: every `exec` is a pod. The factory runs in the cluster with its working
 * dir on a PersistentVolumeClaim; a pod gets the directories of the request as sub-paths of that
 * claim and nothing else of it. No service account token, no capabilities, not root. Which pod
 * may reach what is the cluster's NetworkPolicy, selected by the `tiller-network` label.
 */
export class KubernetesSandbox implements WorkerSandbox {
  private readonly running = new Set<string>()
  private readonly imageIds = new Map<string, string>()
  private readonly imageProblems = new Map<string, { detail: string; fix?: string }>()
  private closed = false
  private readonly pods: string

  constructor(private readonly opts: KubernetesSandboxOptions) {
    this.pods = `/api/v1/namespaces/${opts.namespace}/pods`
  }

  async installAccess(grant?: InstallGrant): Promise<InstallAccess | undefined> {
    return this.opts.registry?.ensure(grant)
  }

  /**
   * A cluster cannot be asked for an image without starting a pod with it: the first question
   * about an image starts one that does nothing, and waits while the node pulls the image. Null =
   * no pod with it came up; `imageProblem` says why.
   */
  async imageId(image: string): Promise<string | null> {
    const known = this.imageIds.get(image)
    if (known) return known
    this.imageProblems.delete(image)
    const wait_s = this.opts.pullWait_s ?? PULL_WAIT_S
    const res = await this.runPod(
      { image, cmd: ['true'], network: 'none', limits: { timeout_s: PROBE_S } },
      wait_s,
    ).catch((e: Error) => ({ stderr: e.message, pulling: false }))
    await this.sweepIo()
    const id = this.imageIds.get(image) ?? null
    if (id === null)
      this.imageProblems.set(
        image,
        res.pulling
          ? {
              detail: `the cluster is still pulling ${image}: its container was not created within ${Math.round((PROBE_S + wait_s) / 60)} minutes`,
              fix: `run it again in a few minutes; if it stays so, kubectl -n ${this.opts.namespace} get events says what the node is doing`,
            }
          : { detail: `no pod with ${image} came up: ${res.stderr.trim() || 'it said nothing'}` },
      )
    return id
  }

  imageProblem(image: string) {
    return this.imageProblems.get(image)
  }

  /** A directory of the working dir as a path inside the claim. */
  private subPath(host: string): string {
    const rel = relative(this.opts.home, host)
    if (!rel || rel.startsWith('..') || isAbsolute(rel))
      throw new Error(
        `${host} is not inside ${this.opts.home}: pods get only parts of the factory's working dir`,
      )
    return rel
  }

  private volumePath(name: string): string {
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) throw new Error(`bad volume name ${name}`)
    return join(VOLUMES, name)
  }

  /**
   * Named volumes are directories of the claim, made by the factory, so they belong to the
   * sandbox user from the start (no root container to hand them over, as docker needs).
   */
  async ownVolumes(volumes: { name: string }[]) {
    for (const v of volumes)
      await mkdir(join(this.opts.home, this.volumePath(v.name)), { recursive: true })
  }

  /** The pod of a request; its first lines are the checks of `KubernetesSandboxOptions.networks`. */
  podFor(req: ExecRequest, name: string, pull_s = 0): Record<string, unknown> {
    const [uid, gid] = (req.user ?? '1000:1000').split(':').map(Number) as [number, number]
    const network = req.network ?? 'default'
    const checks = { ...this.opts.networks?.['*'], ...this.opts.networks?.[network] }
    const l = req.limits
    const home = 'home'
    const mounts = [
      { name: home, mountPath: IO, subPath: this.subPath(this.ioDir(name)) },
      ...(req.mounts ?? []).map((m) => ({
        name: home,
        mountPath: m.container,
        subPath: this.subPath(m.host),
        ...(m.readonly ? { readOnly: true } : {}),
      })),
      ...(req.volumes ?? []).map((v) => ({
        name: home,
        mountPath: v.container,
        subPath: this.volumePath(v.name),
        ...(v.readonly ? { readOnly: true } : {}),
      })),
      ...(req.tmpfs ?? []).map((p, i) => ({ name: `scratch-${i}`, mountPath: p })),
    ]
    return {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        labels: {
          ...SANDBOX_LABEL,
          'tiller-network': network,
          ...(this.opts.owner ? { 'tiller-owner': this.opts.owner } : {}),
        },
      },
      spec: {
        restartPolicy: 'Never',
        // nothing a pod runs may talk to the cluster as anyone
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        // the cluster stops it even when the factory is gone
        activeDeadlineSeconds: l.timeout_s + pull_s + 60,
        terminationGracePeriodSeconds: 2,
        // No DNS: a name is a way to send data out, and a pod reaches the gateway and the
        // registry proxy by address. Lookups fail at once instead of waiting for an answer.
        dnsPolicy: 'None',
        dnsConfig: { nameservers: ['127.0.0.1'] },
        securityContext: {
          runAsUser: uid,
          runAsGroup: gid,
          runAsNonRoot: uid !== 0,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        ...(this.opts.colocate
          ? {
              affinity: {
                podAffinity: {
                  requiredDuringSchedulingIgnoredDuringExecution: [
                    {
                      labelSelector: { matchLabels: this.opts.colocate },
                      topologyKey: 'kubernetes.io/hostname',
                    },
                  ],
                },
              },
            }
          : {}),
        containers: [
          {
            name: 'main',
            image: req.image,
            imagePullPolicy: 'IfNotPresent',
            command: [
              'sh',
              '-c',
              WRAP,
              'tiller',
              checks.closed ?? '',
              checks.open ?? '',
              ...req.cmd,
            ],
            ...(req.workdir ? { workingDir: req.workdir } : {}),
            env: Object.entries(req.env ?? {}).map(([k, value]) => ({ name: k, value })),
            resources: {
              limits: {
                cpu: String(l.cpus ?? 2),
                memory: quantity(l.memory ?? '4g'),
                // the container's own filesystem and logs: the node's disk, which is not the claim
                'ephemeral-storage': this.opts.ephemeralStorage ?? EPHEMERAL_STORAGE,
              },
              // scheduled by what it usually needs, stopped at what it may take at most (without
              // a request of its own a limit would be the request: a node would have to have it free)
              requests: { cpu: '250m', memory: '256Mi', 'ephemeral-storage': '256Mi' },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ['ALL'], ...(req.caps?.length ? { add: req.caps } : {}) },
            },
            volumeMounts: mounts,
          },
        ],
        volumes: [
          { name: home, persistentVolumeClaim: { claimName: this.opts.claim } },
          ...(req.tmpfs ?? []).map((_, i) => ({
            name: `scratch-${i}`,
            emptyDir: { medium: 'Memory' },
          })),
        ],
      },
    }
  }

  private ioDir(name: string) {
    return join(this.opts.home, '.cache', 'io', name)
  }

  /**
   * Output directories of pods that are gone. `runPod` removes its own, but a kubelet that was
   * still pulling when the pod was removed makes the directory (a sub-path of the claim) once
   * more when the pull ends. Such a directory is empty; one with something in it stays.
   */
  private async sweepIo() {
    const dir = join(this.opts.home, '.cache', 'io')
    const old = (await readdir(dir).catch(() => [] as string[])).filter((name) => {
      const made = Number.parseInt(/^tiller-([0-9a-z]+)-[0-9a-z]+$/.exec(name)?.[1] ?? '', 36)
      return Date.now() - made > IO_LEFT_MS && !this.running.has(name)
    })
    if (!old.length) return
    const res = await this.opts.api.call('GET', this.pods).catch(() => null)
    const items = (res?.body as { items?: { metadata: { name: string } }[] } | null)?.items
    // anything but a list: not known which pods there are, so nothing is removed
    if (res?.status !== 200 || !Array.isArray(items)) return
    const there = new Set(items.map((p) => p.metadata.name))
    for (const name of old) if (!there.has(name)) await rmdir(join(dir, name)).catch(() => {})
  }

  /**
   * Ask for the pod to be stopped and removed: whether the cluster took it. With a second of grace:
   * with none it forgets the pod at once, while its processes still run on the node, and nothing
   * can be asked about them any more.
   */
  private async remove(name: string): Promise<boolean> {
    const res = await this.opts.api
      .call('DELETE', `${this.pods}/${name}?gracePeriodSeconds=1`)
      .catch(() => null)
    return res !== null && (res.status < 300 || res.status === 404)
  }

  /**
   * Remove the pod and wait until nothing of it runs: until then it may write into the workspace,
   * where the factory's own git, copies and removals come next. One that does not end in time is an
   * error: going on beside it is what must not happen.
   */
  private async stop(name: string, wait_s = this.opts.stop_s ?? STOP_S) {
    const until = performance.now() + wait_s * 1000
    let asked = false
    for (;;) {
      asked ||= await this.remove(name)
      const res = await this.opts.api.call('GET', `${this.pods}/${name}`).catch(() => null)
      if (res?.status === 404) return
      if (res?.status === 200 && hasEnded((res.body as { status?: PodStatus }).status)) {
        // the end was there before the cluster took the request: the pod itself still has to go
        if (!asked) await this.remove(name)
        return
      }
      if (performance.now() > until)
        throw new UserError(
          `the pod ${name} did not stop within ${wait_s} s: nothing more is done with the files it can write. kubectl -n ${this.opts.namespace} describe pod ${name} says what holds it`,
        )
      await new Promise((r) => setTimeout(r, this.opts.poll_ms ?? 400))
    }
  }

  exec(req: ExecRequest): Promise<ExecResult> {
    return this.runPod(req)
  }

  /**
   * One pod, from its creation to its end. `pull_s`: how long its image may take to be pulled on
   * top of the request's own time. `pulling`: the time ran out before the container was created.
   */
  private async runPod(req: ExecRequest, pull_s = 0): Promise<ExecResult & { pulling?: boolean }> {
    if (this.closed) throw new Error('the factory is shutting down')
    const name = `tiller-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const started = performance.now()
    const io = this.ioDir(name)
    await mkdir(io, { recursive: true })
    await this.ownVolumes(req.volumes ?? [])
    const done = (exitCode: number | null, timedOut: boolean, stdout: string, stderr: string) => ({
      exitCode,
      timedOut,
      stdout,
      stderr,
      duration_s: (performance.now() - started) / 1000,
    })
    // nothing of the pod runs (any more), so there is no end to wait for
    let over = false
    // why the pod was stopped for what it wrote to the claim, when it was
    let stopped: string | undefined
    // its mounts and its output, not its named volumes: those are caches of many runs and grow
    // with them
    const unwatch = watchDisk(
      [...(req.mounts ?? []).filter((m) => !m.readonly).map((m) => m.host), io],
      (why) => {
        stopped = why
      },
      this.opts.disk,
    )
    try {
      const made = await this.opts.api.call('POST', this.pods, this.podFor(req, name, pull_s))
      if (made.status >= 300) {
        over = true
        const why = (made.body as { message?: string } | null)?.message ?? JSON.stringify(made.body)
        // as docker answers a container it cannot start
        return done(125, false, '', `the cluster refused the pod (${made.status}): ${why}`)
      }
      this.running.add(name)
      const decoder = new StringDecoder('utf8')
      let stdout = ''
      let read = 0
      const max = req.maxOutput
      // one byte past the request's limit is enough to know it was passed
      // without one: the start of the output as it comes, its end when the pod is done
      const most = this.opts.maxOutput ?? MAX_OUTPUT
      const readMax = max === undefined ? headOf(most) : Math.min(most, max + 1)
      const pump = async () => {
        const chunk = await readOutput(join(io, 'stdout'), read, readMax)
        if (!chunk.length) return
        read += chunk.length
        if (max !== undefined && read > max) return
        const text = decoder.write(chunk)
        stdout += text
        if (text) req.onStdout?.(text)
      }
      const overflowed = () => max !== undefined && read > max
      // awaited where it is returned: the pod's files are removed (below) only once they are read
      const finish = async (exitCode: number | null, timedOut: boolean, note = '') => {
        await pump()
        // past the limit: what came before it, and the pod is stopped (below, as every pod is)
        if (overflowed()) return { ...done(137, false, stdout, ''), overflow: true }
        const end =
          max === undefined
            ? await readEnd(join(io, 'stdout'), read, most - readMax)
            : { tail: Buffer.alloc(0), dropped: 0 }
        stdout += joinEnds(decoder, end.tail, end.dropped)
        const { text: stderr, dropped } = await readEnds(join(io, 'stderr'), most)
        return {
          ...done(
            exitCode,
            timedOut,
            stdout,
            note ? `${stderr}${stderr ? '\n' : ''}${note}` : stderr,
          ),
          ...(end.dropped || dropped ? { truncated: true } : {}),
        }
      }
      // Scheduled, and its container not created yet: the node pulls the image. The factory may
      // not read events (its Role is pods only), and the pod's status says no more than this; what
      // else a pod waits for there, the claim, the factory's own pod has mounted on that node.
      let creatingSince: number | null = null
      let pulled = 0
      let nextNote = PULL_NOTE_S.first
      const late = () =>
        performance.now() > started + req.limits.timeout_s * 1000 + Math.min(pulled, pull_s * 1000)
      let stuckSince: number | null = null
      for (;;) {
        await new Promise((r) => setTimeout(r, this.opts.poll_ms ?? 400))
        await pump()
        if (overflowed()) return await finish(137, false)
        // the parts of the claim it can write hold more than they may: the pod goes (below)
        if (stopped) return { ...(await finish(137, false, stoppedLine(stopped))), stopped }
        const res = await this.opts.api.call('GET', `${this.pods}/${name}`).catch(() => null)
        // the API not answering for a moment says nothing about the pod
        if (!res || res.status >= 500) {
          if (late()) return await finish(137, true)
          continue
        }
        over = res.status === 404
        if (over) return await finish(137, false, 'the pod is gone (deleted or evicted)')
        const status = (res.body as { status?: PodStatus }).status ?? {}
        const container = status.containerStatuses?.[0]
        if (container?.imageID) this.imageIds.set(req.image, container.imageID)
        const ended = container?.state?.terminated
        over = hasEnded(status)
        if (ended)
          return await finish(
            ended.exitCode,
            false,
            ended.reason === 'OOMKilled' ? 'out of memory' : '',
          )
        if (status.phase === 'Failed' || status.phase === 'Succeeded') {
          const overdue = status.reason === 'DeadlineExceeded'
          return await finish(
            overdue ? 137 : status.phase === 'Succeeded' ? 0 : 1,
            overdue,
            status.message ?? '',
          )
        }
        const waiting = container?.state?.waiting
        if (waiting?.reason === 'ContainerCreating') {
          creatingSince ??= performance.now()
          pulled = performance.now() - creatingSince
          if (pull_s > 0 && pulled > nextNote * 1000) {
            this.opts.onPull?.(req.image, Math.round(pulled / 1000))
            nextNote += PULL_NOTE_S.every
          }
        } else creatingSince = null
        if (late()) {
          if (creatingSince === null) return await finish(137, true)
          const note = `the container was not created in time: the node may still be pulling ${req.image}`
          return { ...(await finish(137, true, note)), pulling: true }
        }
        // a pod that cannot start: no image, no node for it
        const unscheduled = status.conditions?.find(
          (c) => c.type === 'PodScheduled' && c.status === 'False',
        )
        const stuck =
          waiting?.reason && STUCK.test(waiting.reason)
            ? `${waiting.reason}: ${waiting.message ?? req.image}`
            : unscheduled
              ? `no node for the pod: ${unscheduled.message ?? unscheduled.reason ?? ''}`
              : null
        if (!stuck) stuckSince = null
        else {
          stuckSince ??= performance.now()
          if (performance.now() - stuckSince > STUCK_S * 1000)
            return await finish(125, false, stuck)
        }
      }
    } finally {
      unwatch()
      this.running.delete(name)
      // the pod that asks for an image has nothing of a workspace, and a pull may hold up its end
      if (over || pull_s > 0) await this.remove(name)
      else await this.stop(name)
      await rm(io, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Stop every pod this process started (its run waits for the end); nothing new is started after. */
  async killAll(): Promise<number> {
    this.closed = true
    const names = [...this.running]
    await Promise.all(names.map((n) => this.remove(n)))
    return names.length
  }

  /**
   * What the pods themselves say, so it holds for a pod an earlier process started too: one with
   * `dir`, or a part of it, mounted writable from this claim whose container has not ended. As
   * long as the cluster does not answer nothing is known, and after a while that is an error.
   */
  async writer(dir: string): Promise<string | undefined> {
    const path = this.subPath(dir)
    const labels = Object.entries(SANDBOX_LABEL).map(([k, v]) => `${k}=${v}`)
    const query = `${this.pods}?labelSelector=${encodeURIComponent(labels.join(','))}`
    const wait_s = this.opts.stop_s ?? STOP_S
    const until = performance.now() + wait_s * 1000
    for (;;) {
      const res = await this.opts.api.call('GET', query).catch(() => null)
      const items = (res?.body as { items?: ListedPod[] } | null)?.items
      if (res?.status === 200 && Array.isArray(items)) {
        const pod = items.find((p) => !hasEnded(p.status) && this.canWrite(p, path))
        return pod && `the pod ${pod.metadata.name}`
      }
      if (performance.now() > until)
        throw new UserError(
          `the cluster did not say within ${wait_s} s whether a pod still writes into ${path}: nothing is done in it. Try again when its API answers`,
        )
      await new Promise((r) => setTimeout(r, this.opts.poll_ms ?? 400))
    }
  }

  private canWrite(pod: ListedPod, path: string): boolean {
    const claims = new Set(
      (pod.spec?.volumes ?? [])
        .filter((v) => v.persistentVolumeClaim?.claimName === this.opts.claim)
        .map((v) => v.name),
    )
    const holds = (a: string, b: string) => `${b}/`.startsWith(`${a}/`)
    return (pod.spec?.containers ?? []).some((c) =>
      (c.volumeMounts ?? []).some(
        ({ name, readOnly, subPath }) =>
          claims.has(name) &&
          !readOnly &&
          (!subPath || holds(path, subPath) || holds(subPath, path)),
      ),
    )
  }

  /**
   * Remove pods a previous worker of this installation left running (it was killed), and wait a
   * moment for their end. One that does not end (its node is lost) is said and left: the start
   * does not depend on it, and what it can write is refused as long as it is there (`writer`).
   */
  async reap(): Promise<number> {
    if (!this.opts.owner) return 0
    const res = await this.opts.api
      .call(
        'GET',
        `${this.pods}?labelSelector=${encodeURIComponent(`tiller-owner=${this.opts.owner}`)}`,
      )
      .catch(() => null)
    const items = (res?.body as { items?: { metadata: { name: string } }[] } | null)?.items ?? []
    const left: string[] = []
    const wait_s = Math.min(this.opts.stop_s ?? STOP_S, REAP_S)
    await Promise.all(
      items.map(({ metadata: { name } }) => this.stop(name, wait_s).catch(() => left.push(name))),
    )
    if (left.length)
      this.opts.log?.(
        `${left.length} pod(s) of a previous run of the factory did not stop: ${left.sort().join(', ')}. Tasks whose workspace they can write are refused until they are gone`,
      )
    await this.sweepIo()
    return items.length - left.length
  }
}
