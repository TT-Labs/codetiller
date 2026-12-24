import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { type DiskWatch, stoppedLine, watchDisk } from './disk.js'
import { reapOwnNetworks } from './network.js'
import type { InstallAccess, InstallGrant, RegistryProxy } from './registry.js'
import type { VolumeHost } from './run-volumes.js'

export interface Mount {
  host: string
  container: string
  readonly?: boolean
}

/**
 * What one container may leave in the factory's memory as its output, stdout and stderr each: a
 * container that writes without end must not end the factory. Of a longer output the start and
 * the end are kept (`headOf`, the rest of it from the end) with a line between them that says
 * how much was left out: an error is at the end, and what led to it at the start.
 */
export const MAX_OUTPUT = 64 * 1024 * 1024
/** of the most that is kept of an output, the part kept from its start */
export const headOf = (max: number) => Math.floor((max * 3) / 4)
/** the line in place of what was left out of an output */
export const leftOut = (bytes: number) => `\n[tiller: ${bytes} bytes of output left out here]\n`

/** The end of a stream of chunks: the last `max` bytes of it, and how many came before them. */
export class Tail {
  private chunks: Buffer[] = []
  private bytes = 0
  /** bytes that came and are no longer kept */
  dropped = 0
  constructor(private readonly max: number) {}

  push(chunk: Buffer) {
    this.chunks.push(chunk)
    this.bytes += chunk.length
    // whole chunks that are no longer among the last `max` bytes
    for (;;) {
      const first = this.chunks[0] as Buffer
      if (this.bytes - first.length < this.max) break
      this.chunks.shift()
      this.bytes -= first.length
      this.dropped += first.length
    }
  }

  /** the last `max` bytes */
  end(): Buffer {
    const all = Buffer.concat(this.chunks)
    const over = Math.max(0, all.length - this.max)
    this.dropped += over
    this.chunks = []
    this.bytes = 0
    return all.subarray(over)
  }
}

/**
 * An output from its start (decoded so far by `decoder`) and its end: joined as they are when
 * nothing was left out between them, else with the line that says how much was.
 */
export function joinEnds(decoder: StringDecoder, tail: Buffer, dropped: number): string {
  if (!dropped) return decoder.write(tail) + decoder.end()
  return decoder.end() + leftOut(dropped) + tail.toString('utf8')
}

export interface ExecLimits {
  cpus?: number
  memory?: string
  pids?: number
  timeout_s: number
}

export interface ExecRequest {
  image: string
  cmd: string[]
  mounts?: Mount[]
  volumes?: { name: string; container: string; readonly?: boolean }[]
  user?: string // default 1000:1000 (non-root)
  /** `none`, or a named docker network (agents: the internal network of the model gateway); default: bridge */
  network?: string
  /** capabilities to keep; every other one is dropped (default: none) */
  caps?: string[]
  tmpfs?: string[] // writable scratch dirs (e.g. tool caches inside read-only volumes)
  env?: Record<string, string>
  workdir?: string
  limits: ExecLimits
  /**
   * the most stdout may be, in bytes: past it the sandbox stops reading, stops the container and
   * says so (`overflow`). Absent = the sandbox keeps MAX_OUTPUT bytes, the start and the end
   * (`truncated`); the container runs on.
   */
  maxOutput?: number
  onStdout?: (chunk: string) => void
}

export interface ExecResult {
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  duration_s: number
  /** stdout went past `maxOutput`: the container was stopped, `stdout` is what came before */
  overflow?: boolean
  /**
   * stdout or stderr was longer than the sandbox keeps (MAX_OUTPUT): its middle is left out, and
   * a line in its place says so. `onStdout` got the start only.
   */
  truncated?: boolean
  /**
   * the sandbox stopped the container itself, and why: the directories it can write hold more than
   * they may (`watchDisk`). `stderr` ends with the same reason.
   */
  stopped?: string
}

/** One interface; Docker now, E2B/Daytona/k8s later. */
export interface Sandbox {
  exec(req: ExecRequest): Promise<ExecResult>
  /** content id of an image (run manifest: which image exactly); null when unknown */
  imageId?(image: string): Promise<string | null>
  /**
   * Why `imageId` last answered null for the image, and what to do about it, where the backend
   * knows more than that the image is not there (a cluster still pulling it)
   */
  imageProblem?(image: string): { detail: string; fix?: string } | undefined
  /**
   * How a dependency install reaches the package registries: a closed network and the registry
   * proxy's address. Absent (or undefined) = the install runs on the open network.
   */
  installAccess?(grant?: InstallGrant): Promise<InstallAccess | undefined>
  /**
   * Make new named volumes writable by the sandbox user. Absent = they start as root's and a
   * root container hands them over (docker); a backend that creates them itself does it here.
   */
  ownVolumes?(volumes: { name: string }[]): Promise<void>
  /**
   * What may still write into the directory `dir` of the host, in words (`the pod x`); undefined =
   * nothing. Absent = a container has ended when its `exec` has (docker).
   */
  writer?(dir: string): Promise<string | undefined>
}

/** A sandbox whose containers a worker can end when it stops, and clean up after a crash. */
export interface WorkerSandbox extends Sandbox {
  /** stop everything this process started; nothing new is started after */
  killAll(): Promise<number>
  /** remove what a previous worker of the same installation left running */
  reap(): Promise<number>
  /** docker: remove left-over networks of runs and installs (`reapOwnNetworks`); absent = none */
  reapNetworks?(): Promise<number>
}

const OWNER_LABEL = 'tiller.owner'

export class DockerSandbox implements WorkerSandbox, VolumeHost {
  /** names of the containers this process started and that have not ended */
  private readonly running = new Set<string>()
  /** after `killAll`: nothing new is started */
  private closed = false

  /**
   * `registry`: installs reach only this proxy; without it they get docker's default network.
   * `owner`: the worker of one installation. Its containers carry the name as a label, so the
   * next worker of that installation can remove what a killed one left running (`reap`).
   * `maxOutput`: bytes of stdout, and of stderr, kept of one container (default MAX_OUTPUT).
   * `disk`: how much a container may hold in the directories of the host it can write (its
   * writable mounts), and how often that is measured; past it the container is stopped.
   */
  constructor(
    private readonly opts: {
      registry?: RegistryProxy
      owner?: string
      maxOutput?: number
      disk?: DiskWatch
    } = {},
  ) {}

  private docker(args: string[]): Promise<string> {
    return new Promise((resolve) => {
      const child = spawn('docker', args)
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        out += c
      })
      child.on('error', () => resolve(''))
      child.on('close', () => resolve(out))
    })
  }

  /** as `docker`, for a caller that must know whether the command worked */
  private dockerOrThrow(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args)
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        out += c
      })
      child.on('error', reject)
      child.on('close', (code) =>
        code === 0 ? resolve(out) : reject(new Error(`docker ${args[0]} ${args[1]}: exit ${code}`)),
      )
    })
  }

  /**
   * Stop every container this process started. A factory that is shutting down calls it: a
   * container outlives the `docker run` that started it, and an agent nobody waits for would go
   * on spending and writing into a workspace the next run is given.
   */
  async killAll(): Promise<number> {
    this.closed = true
    const names = [...this.running]
    if (names.length) await this.docker(['kill', ...names])
    return names.length
  }

  /** Remove containers a previous worker of this installation left running (it was killed). */
  async reap(): Promise<number> {
    if (!this.opts.owner) return 0
    const ids = (
      await this.docker(['ps', '-q', '--filter', `label=${OWNER_LABEL}=${this.opts.owner}`])
    )
      .split('\n')
      .filter(Boolean)
    if (ids.length) await this.docker(['kill', ...ids])
    // the networks its runs and installs were on, and those of anyone whose time is over
    await reapOwnNetworks((args) => this.dockerOrThrow(args), this.opts.owner)
    return ids.length
  }

  /**
   * Remove the networks of runs and installs that nobody needs any more: their time is over, or
   * the process that made them is gone. A worker does it now and then while it runs.
   */
  reapNetworks(): Promise<number> {
    return reapOwnNetworks((args) => this.dockerOrThrow(args), undefined)
  }

  // --- named volumes, for cleaning up (`run-volumes.ts`) ---

  /** a docker command's stdout, and whether it ended well */
  private dockerDid(args: string[]): Promise<{ ok: boolean; out: string }> {
    return new Promise((resolve) => {
      const child = spawn('docker', args)
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        out += c
      })
      child.on('error', () => resolve({ ok: false, out: '' }))
      child.on('close', (code) => resolve({ ok: code === 0, out }))
    })
  }

  async volumes(prefix: string): Promise<string[]> {
    // docker's name filter matches anywhere in the name
    const { out } = await this.dockerDid(['volume', 'ls', '-q', '--filter', `name=${prefix}`])
    return out.split('\n').filter((n) => n.startsWith(prefix))
  }

  /** any container, running or not, has it mounted; true also when docker does not answer */
  async volumeInUse(name: string): Promise<boolean> {
    const { ok, out } = await this.dockerDid(['ps', '-aq', '--filter', `volume=${name}`])
    return !ok || out.trim() !== ''
  }

  /** docker itself refuses while a container has it */
  async removeVolume(name: string): Promise<boolean> {
    return (await this.dockerDid(['volume', 'rm', name])).ok
  }

  // --- end of named volumes ---

  async installAccess(grant?: InstallGrant): Promise<InstallAccess | undefined> {
    return this.opts.registry?.ensure(grant)
  }

  buildArgs(req: ExecRequest, name: string): string[] {
    const l = req.limits
    const args = ['run', '--rm', '--name', name, '--user', req.user ?? '1000:1000']
    if (this.opts.owner) args.push('--label', `${OWNER_LABEL}=${this.opts.owner}`)
    args.push('--cpus', String(l.cpus ?? 2), '--memory', l.memory ?? '4g')
    args.push('--pids-limit', String(l.pids ?? 512))
    // nothing here needs a capability or a setuid binary: drop them all, forbid regaining any
    args.push('--cap-drop', 'ALL', '--security-opt', 'no-new-privileges')
    for (const c of req.caps ?? []) args.push('--cap-add', c)
    for (const m of req.mounts ?? []) {
      args.push('-v', `${m.host}:${m.container}${m.readonly ? ':ro' : ''}`)
    }
    for (const v of req.volumes ?? []) {
      args.push('-v', `${v.name}:${v.container}${v.readonly ? ':ro' : ''}`)
    }
    if (req.network) args.push('--network', req.network)
    for (const p of req.tmpfs ?? []) args.push('--tmpfs', `${p}:uid=1000,gid=1000,exec`)
    // pass env by name only so secrets don't appear in argv
    for (const k of Object.keys(req.env ?? {})) args.push('-e', k)
    if (req.workdir) args.push('-w', req.workdir)
    return [...args, req.image, ...req.cmd]
  }

  imageId(image: string): Promise<string | null> {
    return new Promise((resolve) => {
      const child = spawn('docker', ['image', 'inspect', '--format', '{{.Id}}', image])
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        out += c
      })
      child.on('error', () => resolve(null))
      child.on('close', (code) => resolve(code === 0 && out.trim() ? out.trim() : null))
    })
  }

  exec(req: ExecRequest): Promise<ExecResult> {
    if (this.closed) return Promise.reject(new Error('the factory is shutting down'))
    const name = `codetiller-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const started = performance.now()
    return new Promise((resolve, reject) => {
      const child = spawn('docker', this.buildArgs(req, name), {
        env: { ...process.env, ...req.env },
      })
      this.running.add(name)
      const decoder = new StringDecoder('utf8')
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let overflow = false
      // why the container was stopped for what it wrote to the host's disk, when it was
      let stopped: string | undefined
      const unwatch = watchDisk(
        (req.mounts ?? []).filter((m) => !m.readonly).map((m) => m.host),
        (why) => {
          stopped = why
          spawn('docker', ['kill', name])
        },
        this.opts.disk,
        // what it wrote to its own filesystem: docker's disk, asked of docker
        async () => {
          const { ok, out } = await this.dockerDid(['inspect', '--size', '-f', '{{.SizeRw}}', name])
          return ok && /^\d+$/.test(out.trim()) ? Number(out.trim()) : undefined
        },
      )
      // of stdout: all that came, and what is kept from its start
      let total = 0
      let bytes = 0
      let errBytes = 0
      const max = this.opts.maxOutput ?? MAX_OUTPUT
      const keep = headOf(max)
      const outTail = new Tail(max - keep)
      const errTail = new Tail(max - keep)
      const errDecoder = new StringDecoder('utf8')
      const timer = setTimeout(() => {
        timedOut = true
        spawn('docker', ['kill', name])
      }, req.limits.timeout_s * 1000)
      child.stdout.on('data', (c: Buffer) => {
        if (overflow) return
        total += c.length
        if (req.maxOutput !== undefined && total > req.maxOutput) {
          // nothing more is kept: the container is stopped, and the client that reads it
          overflow = true
          spawn('docker', ['kill', name])
          child.kill('SIGKILL')
          return
        }
        // Past the start that is kept the pipe is still read (the container must not block on
        // it): the end of it is kept, the middle dropped.
        const room = Math.max(0, keep - bytes)
        if (c.length > room) outTail.push(c.subarray(room))
        if (room === 0) return
        const kept = c.length > room ? c.subarray(0, room) : c
        bytes += kept.length
        const text = decoder.write(kept)
        stdout += text
        if (text) req.onStdout?.(text)
      })
      child.stderr.on('data', (c: Buffer) => {
        const room = Math.max(0, keep - errBytes)
        if (c.length > room) errTail.push(c.subarray(room))
        if (room === 0) return
        const kept = c.length > room ? c.subarray(0, room) : c
        errBytes += kept.length
        stderr += errDecoder.write(kept)
      })
      child.on('error', (e) => {
        this.running.delete(name)
        clearTimeout(timer)
        unwatch()
        reject(e)
      })
      child.on('close', (exitCode) => {
        this.running.delete(name)
        clearTimeout(timer)
        unwatch()
        if (!overflow) stdout += joinEnds(decoder, outTail.end(), outTail.dropped)
        stderr += joinEnds(errDecoder, errTail.end(), errTail.dropped)
        if (stopped)
          stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}${stoppedLine(stopped)}\n`
        const truncated = (!overflow && outTail.dropped > 0) || errTail.dropped > 0
        resolve({
          exitCode: overflow || stopped ? 137 : exitCode,
          timedOut,
          stdout,
          stderr,
          duration_s: (performance.now() - started) / 1000,
          ...(overflow ? { overflow } : {}),
          ...(truncated ? { truncated } : {}),
          ...(stopped ? { stopped } : {}),
        })
      })
    })
  }
}
