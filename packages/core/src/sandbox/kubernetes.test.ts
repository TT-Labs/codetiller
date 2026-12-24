import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { tempDir } from '../util/temp-dir.testing.js'
import { type KubeApi, KubernetesSandbox } from './kubernetes.js'

type Pod = {
  metadata: { name: string; labels: Record<string, string> }
  spec: {
    containers: {
      command: string[]
      volumeMounts: { name: string; mountPath: string; subPath?: string; readOnly?: boolean }[]
      securityContext: unknown
      resources: unknown
      env: unknown
    }[]
    [k: string]: unknown
  }
}

/**
 * A cluster of one fake kubelet: `run` is what the pod's container does with its output
 * directory; the answers to GET are the states it goes through, `stopping` those after a DELETE.
 */
function cluster(
  home: string,
  run: (io: string, pod: Pod) => Promise<unknown[]>,
  stopping: unknown[] = [404],
): KubeApi & { calls: string[]; pods: Pod[] } {
  const states = new Map<string, unknown[]>()
  const calls: string[] = []
  const pods: Pod[] = []
  return {
    calls,
    pods,
    async call(method, path, body) {
      calls.push(`${method} ${path.replace(/^\/api\/v1\/namespaces\/ns/, '')}`)
      if (method === 'POST') {
        const pod = body as Pod
        pods.push(pod)
        const io = join(home, pod.spec.containers[0]?.volumeMounts[0]?.subPath as string)
        states.set(pod.metadata.name, await run(io, pod))
        return { status: 201, body: pod }
      }
      const name = path.split('/').pop()?.split('?')[0] as string
      if (method === 'DELETE') {
        states.set(name, [...stopping])
        return { status: 200, body: {} }
      }
      if (path.includes('labelSelector'))
        return { status: 200, body: { items: [{ metadata: { name: 'left-1' } }] } }
      const queue = states.get(name) ?? []
      const status = queue.length > 1 ? queue.shift() : queue[0]
      return status === 404 ? { status: 404, body: {} } : { status: 200, body: { status } }
    },
  }
}

const ended = (exitCode: number, reason?: string) => ({
  phase: exitCode ? 'Failed' : 'Succeeded',
  containerStatuses: [{ imageID: 'sha256:abc', state: { terminated: { exitCode, reason } } }],
})

const setup = async (
  run: (io: string, pod: Pod) => Promise<unknown[]>,
  opts: Partial<ConstructorParameters<typeof KubernetesSandbox>[0]> = {},
  stopping?: unknown[],
) => {
  const home = tempDir('tiller-kube-')
  const api = cluster(home, run, stopping)
  const sandbox = new KubernetesSandbox({
    api,
    namespace: 'ns',
    home,
    claim: 'tiller-home',
    poll_ms: 5,
    ...opts,
  })
  return { home, api, sandbox }
}

it('a request becomes a pod: parts of the claim, no token, not root, no capabilities', async () => {
  const { home, sandbox } = await setup(async () => [ended(0)], {
    owner: 'w1',
    colocate: { 'app.kubernetes.io/name': 'tiller' },
    networks: {
      '*': { closed: 'https://10.43.0.1:443/version' },
      'tiller-agents': { open: 'http://10.43.0.9:8080/healthz' },
    },
  })
  const pod = sandbox.podFor(
    {
      image: 'codetiller/base:dev',
      cmd: ['sh', '-c', 'pnpm test'],
      mounts: [
        { host: join(home, '.cache/work/task-1'), container: '/workspace' },
        { host: join(home, '.cache/work/task-1.prompt'), container: '/prompt.md', readonly: true },
      ],
      volumes: [
        { name: 'tiller-deps-o-r-abc', container: '/workspace/node_modules', readonly: true },
      ],
      tmpfs: ['/workspace/node_modules/.vite'],
      network: 'none',
      env: { CI: 'true' },
      workdir: '/workspace',
      limits: { timeout_s: 900, memory: '4g', cpus: 2 },
    },
    'p1',
  ) as Pod
  expect(pod.metadata.labels).toEqual({
    'app.kubernetes.io/name': 'tiller-sandbox',
    'tiller-network': 'none',
    'tiller-owner': 'w1',
  })
  const c = pod.spec.containers[0] as Pod['spec']['containers'][number]
  expect(c.volumeMounts).toEqual([
    { name: 'home', mountPath: '/tiller-io', subPath: '.cache/io/p1' },
    { name: 'home', mountPath: '/workspace', subPath: '.cache/work/task-1' },
    { name: 'home', mountPath: '/prompt.md', subPath: '.cache/work/task-1.prompt', readOnly: true },
    {
      name: 'home',
      mountPath: '/workspace/node_modules',
      subPath: '.volumes/tiller-deps-o-r-abc',
      readOnly: true,
    },
    { name: 'scratch-0', mountPath: '/workspace/node_modules/.vite' },
  ])
  // our lines first, then what must be closed and open, then the command as it was asked
  expect(c.command.slice(0, 2)).toEqual(['sh', '-c'])
  expect(c.command.slice(3)).toEqual([
    'tiller',
    'https://10.43.0.1:443/version',
    '',
    'sh',
    '-c',
    'pnpm test',
  ])
  // an agent must also get through to its gateway before it starts
  const agent = sandbox.podFor(
    { image: 'i', cmd: ['claude'], network: 'tiller-agents', limits: { timeout_s: 1 } },
    'p2',
  ) as Pod
  expect(agent.spec.containers[0]?.command.slice(4, 6)).toEqual([
    'https://10.43.0.1:443/version',
    'http://10.43.0.9:8080/healthz',
  ])
  expect(c.securityContext).toEqual({
    allowPrivilegeEscalation: false,
    capabilities: { drop: ['ALL'] },
  })
  expect(c.resources).toEqual({
    limits: { cpu: '2', memory: '4Gi', 'ephemeral-storage': '10Gi' },
    requests: { cpu: '250m', memory: '256Mi', 'ephemeral-storage': '256Mi' },
  })
  expect(pod.spec).toMatchObject({
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    activeDeadlineSeconds: 960,
    dnsPolicy: 'None',
    securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
    volumes: [
      { name: 'home', persistentVolumeClaim: { claimName: 'tiller-home' } },
      { name: 'scratch-0', emptyDir: { medium: 'Memory' } },
    ],
  })
  expect(JSON.stringify(pod.spec.affinity)).toContain('"topologyKey":"kubernetes.io/hostname"')
})

it('only the working dir is shared: a path outside it, or a volume name that leaves its directory, is refused', async () => {
  const { home, sandbox } = await setup(async () => [ended(0)])
  const req = { image: 'i', cmd: ['x'], limits: { timeout_s: 1 } }
  for (const host of ['/etc', join(home, '..', 'elsewhere'), home])
    expect(() => sandbox.podFor({ ...req, mounts: [{ host, container: '/x' }] }, 'p')).toThrow(
      'pods get only parts of the factory',
    )
  for (const name of ['../x', 'a/b', '.hidden'])
    expect(() => sandbox.podFor({ ...req, volumes: [{ name, container: '/x' }] }, 'p')).toThrow(
      'bad volume name',
    )
})

it('runs to the end: output from the files the pod wrote, live, exit code from the cluster', async () => {
  const live: string[] = []
  const { home, api, sandbox } = await setup(async (io) => {
    await writeFile(join(io, 'stdout'), '{"n":1}\n{"n":2}\n')
    await writeFile(join(io, 'stderr'), 'warn\n')
    return [{ phase: 'Pending' }, { phase: 'Running', containerStatuses: [{}] }, ended(3)]
  })
  const res = await sandbox.exec({
    image: 'img',
    cmd: ['run'],
    volumes: [{ name: 'deps-1', container: '/deps' }],
    limits: { timeout_s: 30 },
    onStdout: (c) => live.push(c),
  })
  expect(res).toMatchObject({
    exitCode: 3,
    timedOut: false,
    stdout: '{"n":1}\n{"n":2}\n',
    stderr: 'warn\n',
  })
  expect(live.join('')).toBe(res.stdout)
  // known from the pod that ran; asked about another image, the sandbox starts a pod to find out
  const before = api.pods.length
  expect(await sandbox.imageId('img')).toBe('sha256:abc')
  expect(api.pods).toHaveLength(before)
  expect(await sandbox.imageId('other')).toBe('sha256:abc')
  expect(api.pods.at(-1)?.spec.containers[0]?.command.slice(-1)).toEqual(['true'])
  // the volume is a directory of the claim the factory made; the pod and its output are gone
  expect(await readdir(join(home, '.volumes'))).toEqual(['deps-1'])
  expect(await readdir(join(home, '.cache', 'io'))).toEqual([])
  expect(api.calls.at(-1)).toMatch(/^DELETE \/pods\/tiller-.*gracePeriodSeconds=1$/)
})

it('what a pod puts in place of its output is not followed', async () => {
  const { home, sandbox } = await setup(async (io) => {
    // the factory's secrets, as an agent would try to get them into a transcript
    await writeFile(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-secret\n')
    await symlink(join(home, '.env'), join(io, 'stdout'))
    await mkdir(join(io, 'stderr'))
    return [ended(0)]
  })
  const res = await sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } })
  expect(res.stdout).toBe('')
  expect(res.stderr).toBe('')
  expect(res.exitCode).toBe(0)
})

it('a pod over its time is stopped; one that cannot start is given up with the reason', async () => {
  const slow = await setup(async () => [{ phase: 'Running', containerStatuses: [{}] }])
  const res = await slow.sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 0.05 } })
  expect(res).toMatchObject({ exitCode: 137, timedOut: true })
  expect(slow.api.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1)

  const oom = await setup(async () => [ended(137, 'OOMKilled')])
  expect(
    (await oom.sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } })).stderr,
  ).toBe('out of memory')

  const gone = await setup(async () => [404])
  expect(
    await gone.sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } }),
  ).toMatchObject({ exitCode: 137, stderr: 'the pod is gone (deleted or evicted)' })

  const refused = await setup(async () => [])
  refused.api.call = async () => ({
    status: 403,
    body: { message: 'violates PodSecurity "restricted:latest"' },
  })
  expect(
    await refused.sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } }),
  ).toMatchObject({
    exitCode: 125,
    stderr: 'the cluster refused the pod (403): violates PodSecurity "restricted:latest"',
  })
})

it('a stopping worker ends its pods and starts no more; the next one removes leftovers', async () => {
  const { api, sandbox } = await setup(
    async () => [{ phase: 'Running', containerStatuses: [{}] }],
    {
      owner: 'w1',
    },
  )
  const running = sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } })
  await new Promise((r) => setTimeout(r, 30))
  expect(await sandbox.killAll()).toBe(1)
  expect(api.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1)
  await expect(sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 1 } })).rejects.toThrow(
    'shutting down',
  )
  expect((await running).exitCode).toBe(137)

  const next = await setup(async () => [], { owner: 'w1' })
  expect(await next.sandbox.reap()).toBe(1)
  expect(next.api.calls).toEqual([
    'GET /pods?labelSelector=tiller-owner%3Dw1',
    'DELETE /pods/left-1?gracePeriodSeconds=1',
    'GET /pods/left-1',
  ])
})

const running = { phase: 'Running', containerStatuses: [{ state: {} }] }

it('a pod that is stopped is waited for: the result comes when nothing of it runs', async () => {
  for (const [last, timeout_s] of [
    [ended(137), 0.05],
    [404, 0.05],
  ] as const) {
    const { api, sandbox } = await setup(async () => [running], {}, [
      running,
      // what the phase says is not enough: an evicted pod is Failed while it is being stopped
      { ...running, phase: 'Failed', reason: 'Evicted' },
      last,
    ])
    const res = await sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s } })
    expect(res).toMatchObject({ exitCode: 137, timedOut: true })
    const after = api.calls.slice(api.calls.findIndex((c) => c.startsWith('DELETE')))
    expect(after.map((c) => c.split(' ')[0])).toEqual(['DELETE', 'GET', 'GET', 'GET'])
  }
})

it('a pod that failed by its phase alone is waited for as well', async () => {
  const evicted = { ...running, phase: 'Failed', message: 'low on ephemeral-storage' }
  const { api, sandbox } = await setup(async () => [evicted], {}, [evicted, ended(137)])
  const res = await sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 30 } })
  expect(res).toMatchObject({ exitCode: 1, stderr: 'low on ephemeral-storage' })
  expect(api.calls.map((c) => c.split(' ')[0])).toEqual(['POST', 'GET', 'DELETE', 'GET', 'GET'])
})

it('a pod that does not stop fails the run', async () => {
  const stuck = await setup(async () => [running], { stop_s: 0.05 }, [running])
  await expect(
    stuck.sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 0.05 } }),
  ).rejects.toThrow(/^the pod tiller-\S+ did not stop within 0.05 s: nothing more is done/)
  // its output directory is one of the files it can write
  expect(await readdir(join(stuck.home, '.cache', 'io'))).toHaveLength(1)
})

it('a pod a killed worker left that does not stop is said, and does not hold the start up', async () => {
  const lines: string[] = []
  const log = (line: string) => lines.push(line)
  const next = await setup(async () => [], { owner: 'w1', stop_s: 0.05, log }, [running])
  expect(await next.sandbox.reap()).toBe(0)
  expect(lines).toEqual([
    '1 pod(s) of a previous run of the factory did not stop: left-1. Tasks whose workspace they can write are refused until they are gone',
  ])
})

it('who may still write into a workspace is asked of the cluster, for a pod of any process', async () => {
  const { home, api, sandbox } = await setup(async () => [running], { stop_s: 0.05 }, [running])
  const work = (name: string) => join(home, '.cache', 'work', name)
  const run = (name: string, readonly = false) =>
    sandbox
      .exec({
        image: 'i',
        cmd: ['x'],
        mounts: [{ host: work(name), container: '/workspace', readonly }],
        limits: { timeout_s: 0.02 },
      })
      .catch(() => {})
  await run('task-1')
  await run('task-2', true)
  const [writes, reads] = api.pods
  // as the API lists them; the worker that asks started none of them
  const listed = (pod: Pod | undefined, status: unknown) => ({ ...pod, status })
  let items: unknown[] = [listed(writes, running), listed(reads, running)]
  let status = 200
  const queries: string[] = []
  api.call = async (_, path) => {
    queries.push(path)
    return { status, body: { items } }
  }
  const next = new KubernetesSandbox({
    api,
    namespace: 'ns',
    home,
    claim: 'tiller-home',
    poll_ms: 5,
    stop_s: 0.05,
  })
  expect(await next.writer(work('task-1'))).toBe(`the pod ${writes?.metadata.name}`)
  expect(queries).toEqual([
    '/api/v1/namespaces/ns/pods?labelSelector=app.kubernetes.io%2Fname%3Dtiller-sandbox',
  ])
  // mounted read-only, another task's, one whose name starts the same
  for (const other of ['task-2', 'task-3', 'task-10', 'task-1.repo'])
    expect(await next.writer(work(other))).toBeUndefined()
  // not started yet, or failed by its phase alone: it may still run
  for (const s of [{ phase: 'Pending' }, { ...running, phase: 'Failed' }]) {
    items = [listed(writes, s)]
    expect(await next.writer(work('task-1'))).toBeDefined()
  }
  items = [listed(writes, ended(137))]
  expect(await next.writer(work('task-1'))).toBeUndefined()
  // no answer is not "nobody"
  status = 503
  await expect(next.writer(work('task-1'))).rejects.toThrow(
    'the cluster did not say within 0.05 s whether a pod still writes into .cache/work/task-1',
  )
})

it('a request to stop that the cluster did not take is made again', async () => {
  const { api, sandbox } = await setup(async () => [running])
  const call = api.call.bind(api)
  let refused = 0
  api.call = async (method, path, body) => {
    if (method === 'DELETE' && refused++ < 2) {
      if (refused === 1) throw new Error('timed out')
      return { status: 503, body: {} }
    }
    return call(method, path, body)
  }
  await sandbox.exec({ image: 'i', cmd: ['x'], limits: { timeout_s: 0.05 } })
  expect(refused).toBe(3)
  expect(api.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1)
})

it('stdout past maxOutput stops the pod and says so, without waiting for it to end', async () => {
  const { api, sandbox } = await setup(async (io) => {
    await writeFile(join(io, 'stdout'), 'x'.repeat(10_000))
    await writeFile(join(io, 'stderr'), 'not read')
    // it would run on for its whole time
    return [{ phase: 'Running', containerStatuses: [{}] }]
  })
  const res = await sandbox.exec({
    image: 'i',
    cmd: ['x'],
    maxOutput: 4096,
    limits: { timeout_s: 30 },
  })
  expect(res).toMatchObject({ exitCode: 137, timedOut: false, overflow: true })
  expect(res.stdout.length).toBeLessThanOrEqual(4096)
  expect(api.calls.at(-2)).toMatch(/^DELETE \/pods\/tiller-/)

  const small = await setup(async (io) => {
    await writeFile(join(io, 'stdout'), 'ok')
    return [ended(0)]
  })
  const fine = await small.sandbox.exec({
    image: 'i',
    cmd: ['x'],
    maxOutput: 4096,
    limits: { timeout_s: 30 },
  })
  expect(fine).toMatchObject({ exitCode: 0, stdout: 'ok' })
  expect(fine.overflow).toBeUndefined()
})

it('of an output longer than it keeps, a pod leaves its start and its end, and a line says so', async () => {
  const out = `first line\n${'o'.repeat(5000)}\nthe error is here\n`
  const { sandbox } = await setup(
    async (io) => {
      await writeFile(join(io, 'stdout'), out)
      await writeFile(join(io, 'stderr'), out.replaceAll('oo', 'ee'))
      return [ended(1)]
    },
    { maxOutput: 400 },
  )
  const live: string[] = []
  const res = await sandbox.exec({
    image: 'img',
    cmd: ['run'],
    limits: { timeout_s: 30 },
    onStdout: (c) => live.push(c),
  })
  const left = out.length - 400
  expect(res.truncated).toBe(true)
  expect(res.stdout).toBe(
    `${out.slice(0, 300)}\n[tiller: ${left} bytes of output left out here]\n${out.slice(-100)}`,
  )
  expect(res.stderr.startsWith('first line\neee')).toBe(true)
  expect(res.stderr).toContain(`[tiller: ${left} bytes of output left out here]`)
  expect(res.stderr.endsWith('e\nthe error is here\n')).toBe(true)
  expect(live.join('')).toBe(out.slice(0, 300))
  // an output that fits is whole, and is not marked
  const { sandbox: roomy } = await setup(
    async (io) => {
      await writeFile(join(io, 'stdout'), out.slice(0, 350))
      return [ended(0)]
    },
    { maxOutput: 400 },
  )
  const whole = await roomy.exec({ image: 'img', cmd: ['run'], limits: { timeout_s: 30 } })
  expect(whole.stdout).toBe(out.slice(0, 350))
  expect(whole.truncated).toBeUndefined()
})

const creating = {
  phase: 'Pending',
  conditions: [{ type: 'PodScheduled', status: 'True' }],
  containerStatuses: [{ state: { waiting: { reason: 'ContainerCreating' } } }],
}

it('asking for an image waits while the node pulls it, and says so when it takes too long', async () => {
  // the pull takes a while: many polls of a container that is being created, then it ran
  const states = [...Array.from({ length: 20 }, () => creating), ended(0)]
  const slow = await setup(async () => [...states])
  expect(await slow.sandbox.imageId('img')).toBe('sha256:abc')
  expect(slow.sandbox.imageProblem('img')).toBeUndefined()
  // the cluster's own deadline leaves room for the pull as well
  expect(slow.api.pods[0]?.spec.activeDeadlineSeconds).toBe(120 + 600 + 60)

  // a request's own time does not grow by a pull: only the question about the image waits for one
  const run = await setup(async () => [creating])
  const late = await run.sandbox.exec({ image: 'img', cmd: ['x'], limits: { timeout_s: 0.05 } })
  expect(late).toMatchObject({ exitCode: 137, timedOut: true })
  expect(late.stderr).toBe(
    'the container was not created in time: the node may still be pulling img',
  )
})

it('a pull that outlasts the wait is said as one, not as an image the cluster cannot get', async () => {
  const { sandbox } = await setup(async () => [creating])
  // the probe has 120 s and the wait of the pull: the clock runs 5 s with every look at it
  const real = performance.now.bind(performance)
  let looks = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + looks++ * 5_000)
  const pulls: number[] = []
  Object.assign((sandbox as unknown as { opts: object }).opts, {
    onPull: (_: string, s: number) => pulls.push(s),
  })
  expect(await sandbox.imageId('img')).toBeNull()
  clock.mockRestore()
  expect(sandbox.imageProblem('img')).toEqual({
    detail: 'the cluster is still pulling img: its container was not created within 12 minutes',
    fix: 'run it again in a few minutes; if it stays so, kubectl -n ns get events says what the node is doing',
  })
  expect(pulls.length).toBeGreaterThan(1)

  // refused by the cluster: its own words
  const refused = await setup(async () => [])
  refused.api.call = async () => ({ status: 403, body: { message: 'violates PodSecurity' } })
  expect(await refused.sandbox.imageId('img')).toBeNull()
  expect(refused.sandbox.imageProblem('img')).toEqual({
    detail: 'no pod with img came up: the cluster refused the pod (403): violates PodSecurity',
  })
})

it('output directories a kubelet made again after their pod was removed are swept, no others', async () => {
  const { home, api, sandbox } = await setup(async () => [ended(0)])
  const io = join(home, '.cache', 'io')
  const old = (Date.now() - 3_600_000).toString(36)
  const dirs = {
    left: `tiller-${old}-aaaaaa`,
    alive: `tiller-${old}-bbbbbb`,
    full: `tiller-${old}-cccccc`,
    fresh: `tiller-${Date.now().toString(36)}-dddddd`,
    other: 'something-else',
  }
  for (const d of Object.values(dirs)) await mkdir(join(io, d), { recursive: true })
  await writeFile(join(io, dirs.full, 'stdout'), 'kept')
  const call = api.call.bind(api)
  let status = 500
  api.call = async (method, path, body) =>
    method === 'GET' && path.endsWith('/pods')
      ? { status, body: { items: [{ metadata: { name: dirs.alive } }] } }
      : call(method, path, body)
  // which pods there are is not known: nothing goes
  await sandbox.imageId('one')
  expect((await readdir(io)).sort()).toEqual(Object.values(dirs).sort())
  status = 200
  await sandbox.imageId('two')
  const { left: _, ...stay } = dirs
  expect((await readdir(io)).sort()).toEqual(Object.values(stay).sort())
})
