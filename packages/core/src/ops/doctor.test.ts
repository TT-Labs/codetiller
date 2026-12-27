import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ExecRequest, ExecResult, Sandbox } from '../sandbox/sandbox.js'
import { tempDir } from '../util/temp-dir.testing.js'
import {
  type AppProbe,
  type DockerDaemonDisk,
  type DoctorInput,
  doctor,
  doctorOk,
  olderImages,
  parseDockerSize,
  parseSystemDf,
  type RepoAccess,
  renderDoctor,
} from './doctor.js'

const done = (stdout: string): ExecResult => ({
  exitCode: 0,
  timedOut: false,
  stdout,
  stderr: '',
  duration_s: 0,
})

/** A docker host: `sees` = does the daemon have the factory's directory at the same path. */
const host = (opts: { sees?: boolean; writes?: boolean; freeKb?: number } = {}): Sandbox => ({
  imageId: async () => 'sha256:0123456789abcdef',
  exec: async (req: ExecRequest) => {
    // the docker disk check: `df -Pk /` in a container, 20 GB free of 40
    if (req.cmd[0] === 'df')
      return done(
        `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 41943040 20971520 ${(opts.freeKb ?? 20 * 1024 ** 2).toString()} 50% /\n`,
      )
    const dir = req.mounts?.[0]?.host as string
    const nonce = req.cmd.at(-1) as string
    if (opts.sees === false) return done('seen=\nwritten=yes\n')
    const seen = await readFile(join(dir, 'from-factory'), 'utf8')
    if (opts.writes === false) return done(`seen=${seen}\nwritten=no\n`)
    await mkdir(join(dir, 'made'))
    await writeFile(join(dir, 'made', 'from-container'), nonce)
    return done(`seen=${seen}\nwritten=yes\n`)
  },
})

const input = async (over: Partial<DoctorInput> = {}): Promise<DoctorInput> => ({
  home: tempDir('tiller-doctor-'),
  sandbox: host(),
  image: 'codetiller/base:dev',
  runtime: {
    name: 'docker',
    version: async () => 'daemon 29.5.2 linux/arm64\n',
    fix: 'start docker',
  },
  imageFix: 'tiller setup',
  sharedFix: 'mount it at the path it has on the docker host',
  git: async () => 'git version 2.47.0\n',
  uid: 1000,
  modelKey: true,
  forge: 'token',
  repos: ['o/r'],
  repoAccess: async () => ({ push: true, ci: true }),
  schema: 1,
  freeBytes: async () => 50 * 1024 ** 3,
  maxConcurrent: 2,
  ...over,
})

const by = (checks: Awaited<ReturnType<typeof doctor>>) =>
  Object.fromEntries(checks.map((c) => [c.name, c.status]))

it('an installation with everything in place is ready', async () => {
  const checks = await doctor(await input())
  expect(by(checks)).toEqual({
    docker: 'ok',
    git: 'ok',
    'sandbox image': 'ok',
    workspaces: 'ok',
    database: 'ok',
    disk: 'ok',
    concurrency: 'ok',
    'model key': 'ok',
    forge: 'ok',
    'repo o/r': 'ok',
  })
  expect(checks.find((c) => c.name === 'concurrency')?.detail).toBe(
    'at most 2 tasks at once (factory.max_concurrent)',
  )
  expect(doctorOk(checks)).toBe(true)
  expect(renderDoctor(checks).split('\n').at(-1)).toBe('ready')
})

it('a factory in a container that mounts its directory elsewhere is told so', async () => {
  const checks = await doctor(await input({ sandbox: host({ sees: false }) }))
  const ws = checks.find((c) => c.name === 'workspaces')
  expect(ws?.status).toBe('FAIL')
  expect(ws?.detail).toContain('a container does not see')
  expect(ws?.fix).toBe('mount it at the path it has on the docker host')
  expect(doctorOk(checks)).toBe(false)
})

it('a factory that is not the sandbox user is told that containers cannot write', async () => {
  const checks = await doctor(await input({ sandbox: host({ writes: false }), uid: 1001 }))
  const ws = checks.find((c) => c.name === 'workspaces')
  expect(ws?.status).toBe('FAIL')
  expect(ws?.detail).toBe(
    'containers run as uid 1000 and cannot write into a workspace tiller (uid 1001) made',
  )
})

it('without docker nothing behind it is probed; a missing image names the command', async () => {
  const down = await doctor(
    await input({
      runtime: {
        name: 'docker',
        version: async () => {
          throw new Error('Cannot connect to the Docker daemon at unix:///var/run/docker.sock')
        },
        fix: 'start docker',
      },
    }),
  )
  expect(by(down).docker).toBe('FAIL')
  expect(by(down)['sandbox image']).toBeUndefined()
  expect(by(down).workspaces).toBeUndefined()

  const bare = await doctor(await input({ sandbox: { ...host(), imageId: async () => null } }))
  expect(bare.find((c) => c.name === 'sandbox image')?.fix).toBe('tiller setup')
  expect(by(bare).workspaces).toBeUndefined()
})

it('missing credentials and thin permissions: what works without them, what does not', async () => {
  const checks = await doctor(
    await input({
      modelKey: false,
      repos: ['o/r', 'o/gone', 'o/readonly'],
      repoAccess: async (repo) => {
        if (repo === 'o/gone') throw new Error('GitHub GET /repos/o/gone: 404 Not Found')
        if (repo === 'o/readonly') return { push: false, ci: true }
        return { push: true, ci: '403' }
      },
      freeBytes: async () => 2 * 1024 ** 3,
    }),
  )
  expect(by(checks)).toMatchObject({
    'model key': 'FAIL',
    disk: 'warn',
    'repo o/r': 'warn',
    'repo o/gone': 'FAIL',
    'repo o/readonly': 'FAIL',
  })
  const text = renderDoctor(checks)
  expect(text).toContain('CI is not readable (403)')
  expect(text.split('\n').at(-1)).toBe('3 checks failed')

  const none = await doctor(await input({ forge: undefined }))
  expect(by(none).forge).toBe('warn')
  const broken = await doctor(await input({ forge: { problem: 'no key file' } }))
  expect(by(broken).forge).toBe('FAIL')
  expect(by(await doctor(await input({ forge: 'app' }))).forge).toBe('ok')
  // nothing to ask the forge with
  expect(by(none)['repo o/r']).toBeUndefined()
  expect(renderDoctor(none).split('\n').at(-1)).toBe('ready (1 warning)')
})

it('where an image cannot be asked for up front (Kubernetes), the probe pod says what is wrong', async () => {
  const cluster = {
    runtime: { name: 'kubernetes', version: async () => 'cluster v1.35', fix: 'kubectl apply' },
    imageFix: undefined,
  }
  const fine = await doctor(await input(cluster))
  expect(by(fine)).toMatchObject({ kubernetes: 'ok', workspaces: 'ok' })
  expect(by(fine)['sandbox image']).toBeUndefined()

  const open = await doctor(
    await input({
      ...cluster,
      sandbox: {
        exec: async () => ({
          ...done(''),
          exitCode: 126,
          stderr:
            'tiller: this pod can reach http://10.43.0.9:8080/healthz, which its network policy forbids: the cluster does not enforce NetworkPolicy; nothing was run',
        }),
      },
    }),
  )
  const ws = open.find((c) => c.name === 'workspaces')
  expect(ws?.status).toBe('FAIL')
  expect(ws?.detail).toContain('the cluster does not enforce NetworkPolicy')
})

it('warns about tiller.yaml factory.repos entries for repositories the factory does not know', async () => {
  const checks = await doctor(await input({ pendingRepoSettings: ['o/typo'] }))
  const c = checks.find((x) => x.name === 'factory.repos o/typo')
  expect(c).toMatchObject({
    status: 'warn',
    fix: expect.stringContaining('tiller repo add o/typo'),
  })
  expect(c?.detail).toMatch(/o\/typo: not a repository of the factory yet/)
  // a warning: the factory works
  expect(doctorOk(checks)).toBe(true)
  expect((await doctor(await input())).some((x) => x.name.startsWith('factory.repos'))).toBe(false)
})

it('checks that the alerts of a repository with dependabot in its sources are readable', async () => {
  const asked: string[] = []
  const checks = await doctor(
    await input({
      forge: 'app',
      repos: ['o/r', 'o/alerts', 'o/blind'],
      dependabotRepos: ['o/alerts', 'o/blind'],
      repoAccess: async (repo, opts) => {
        if (opts.dependabot) asked.push(repo)
        return {
          push: true,
          ci: true,
          ...(opts.dependabot
            ? { dependabot: repo === 'o/blind' ? 'the app has no Dependabot alerts: read' : true }
            : {}),
        }
      },
    }),
  )
  expect(asked).toEqual(['o/alerts', 'o/blind'])
  expect(by(checks)).toMatchObject({ 'dependabot o/alerts': 'ok', 'dependabot o/blind': 'warn' })
  expect(by(checks)['dependabot o/r']).toBeUndefined()
  const blind = checks.find((c) => c.name === 'dependabot o/blind')
  expect(blind?.detail).toContain('(the app has no Dependabot alerts: read)')
  expect(blind?.fix).toMatch(/give the app Dependabot alerts: read/)
})

it('checks that the alerts of a repository with code-scanning in its sources are readable', async () => {
  const asked: string[] = []
  const checks = await doctor(
    await input({
      forge: 'token',
      repos: ['o/r', 'o/scanned', 'o/blind'],
      codeScanningRepos: ['o/scanned', 'o/blind'],
      repoAccess: async (repo, opts) => {
        if (opts.codeScanning) asked.push(repo)
        return {
          push: true,
          ci: true,
          ...(opts.codeScanning ? { codeScanning: repo === 'o/blind' ? '403' : true } : {}),
        }
      },
    }),
  )
  expect(asked).toEqual(['o/scanned', 'o/blind'])
  expect(by(checks)).toMatchObject({
    'code-scanning o/scanned': 'ok',
    'code-scanning o/blind': 'warn',
  })
  expect(by(checks)['code-scanning o/r']).toBeUndefined()
  const blind = checks.find((c) => c.name === 'code-scanning o/blind')
  expect(blind?.detail).toContain('security.sources has code-scanning')
  expect(blind?.detail).toContain('(403)')
  expect(blind?.fix).toMatch(/Code scanning alerts: read/)
})

/** what a Colima daemon answered after upgrades from 0.1.2 to 0.1.17 */
const SYSTEM_DF = [
  '{"Active":"2","Reclaimable":"31.85GB (89%)","Size":"35.6GB","TotalCount":"34","Type":"Images"}',
  '{"Active":"1","Reclaimable":"0B (0%)","Size":"12.3kB","TotalCount":"3","Type":"Containers"}',
  '{"Active":"2","Reclaimable":"1.2GB (30%)","Size":"4GB","TotalCount":"6","Type":"Local Volumes"}',
  '{"Active":"0","Reclaimable":"512.4MB","Size":"512.4MB","TotalCount":"9","Type":"Build Cache"}',
].join('\n')
const image = (tag: string, repo = 'ghcr.io/tt-labs/codetiller-base', size = '2.3GB') =>
  JSON.stringify({ Repository: repo, Tag: tag, Size: size, ID: 'x' })
const IMAGES = [
  ...['0.1.2', '0.1.9', '0.1.16', '0.1.17', 'latest'].map((t) => image(t)),
  ...['0.1.15', '0.1.16', '0.1.17'].map((t) =>
    image(t, 'ghcr.io/tt-labs/codetiller-factory', '712MB'),
  ),
  image('3.12', 'python', '1GB'),
].join('\n')

it('reads what the docker daemon says about its disk', () => {
  expect(parseDockerSize('31.85GB (89%)')).toBe(31.85e9)
  expect(parseDockerSize('12.3kB')).toBe(12300)
  expect(parseDockerSize('0B')).toBe(0)
  expect(parseDockerSize('N/A')).toBeNaN()
  expect(parseSystemDf(SYSTEM_DF)).toEqual([
    { type: 'Images', bytes: 31.85e9 },
    { type: 'Local Volumes', bytes: 1.2e9 },
    { type: 'Build Cache', bytes: 512.4e6 },
  ])
  // the release and the one before it stay; tags that are no release, other images too
  expect(olderImages(IMAGES, '0.1.17')).toEqual([
    { ref: 'ghcr.io/tt-labs/codetiller-base:0.1.2', bytes: 2.3e9 },
    { ref: 'ghcr.io/tt-labs/codetiller-base:0.1.9', bytes: 2.3e9 },
    { ref: 'ghcr.io/tt-labs/codetiller-factory:0.1.15', bytes: 712e6 },
  ])
  // after a rollback to 0.1.16 the newer release stays
  expect(olderImages(IMAGES, '0.1.16').map((i) => i.ref)).toEqual([
    'ghcr.io/tt-labs/codetiller-base:0.1.2',
  ])
  // a checkout (no release version) has none
  expect(olderImages(IMAGES, undefined)).toEqual([])
})

/** a daemon that answers each question as given; `stall` = `docker system df` never does */
const daemonOf = (
  over: { systemDf?: string; older?: { ref: string; bytes: number }[]; stall?: boolean } = {},
): DockerDaemonDisk => ({
  root: async () => '/var/lib/docker\n',
  systemDf: () =>
    over.stall ? new Promise<string>(() => {}) : Promise.resolve(over.systemDf ?? SYSTEM_DF),
  older: async () => over.older ?? olderImages(IMAGES, '0.1.17'),
})

/** a docker host whose `df` container does not get to run */
const failingDf = (fail: Partial<ExecResult> | Error): Sandbox => ({
  ...host(),
  exec: async (req) => {
    if (req.cmd[0] !== 'df') return host().exec(req)
    if (fail instanceof Error) throw fail
    return { ...done(''), exitCode: 125, ...fail }
  },
})

const OLDER_FIX =
  'run deploy/install.sh again: it removes the 3 images of older tiller releases (4.9 GB), keeping the release before this one (or docker image rm ghcr.io/tt-labs/codetiller-base:0.1.2 ghcr.io/tt-labs/codetiller-base:0.1.9 ghcr.io/tt-labs/codetiller-factory:0.1.15)'
const FULL_FIX = `free space: ${OLDER_FIX}; docker builder prune; docker image prune -a frees the rest, but removes every image no container uses: the sandbox image too while no task runs (tiller setup pulls it again)`
const RECLAIMABLE =
  'reclaimable: images 29.7 GB, of which 3 images of older tiller releases (4.9 GB), local volumes 1.1 GB, build cache 0.5 GB'

it("checks the free space of docker's disk, not of the working dir, and says what to reclaim", async () => {
  const fine = await doctor(await input({ dockerDisk: daemonOf() }))
  expect(fine.find((c) => c.name === 'docker disk')).toEqual({
    name: 'docker disk',
    status: 'ok',
    detail: "20.0 GB free in /var/lib/docker (docker's images, containers and volumes)",
  })

  // the working dir has room, docker's disk does not
  const full = await doctor(
    await input({ dockerDisk: daemonOf(), sandbox: host({ freeKb: 1.5 * 1024 ** 2 }) }),
  )
  expect(by(full)).toMatchObject({ disk: 'ok', 'docker disk': 'warn' })
  const c = full.find((x) => x.name === 'docker disk')
  expect(c?.detail).toBe(
    `1.5 GB free in /var/lib/docker (docker's images, containers and volumes): under 15 GB, agents fail when it runs out; ${RECLAIMABLE}`,
  )
  // docker's "Images" counts every unused tagged image: the old releases go with install.sh,
  // the rest only with `prune -a`, which is said to take the sandbox image too
  expect(c?.fix).toBe(FULL_FIX)
  // a warning: tasks can still run
  expect(doctorOk(full)).toBe(true)

  // all that is unused are the old releases: no broad option
  const onlyOld = await doctor(
    await input({
      dockerDisk: daemonOf({
        systemDf: '{"Type":"Images","Reclaimable":"3GB (50%)"}',
        older: [{ ref: 'ghcr.io/tt-labs/codetiller-base:0.1.2', bytes: 3e9 }],
      }),
      sandbox: host({ freeKb: 1024 ** 2 }),
    }),
  )
  expect(onlyOld.find((x) => x.name === 'docker disk')?.fix).toBe(
    'free space: run deploy/install.sh again: it removes the 1 image of older tiller releases (2.8 GB), keeping the release before this one (or docker image rm ghcr.io/tt-labs/codetiller-base:0.1.2)',
  )

  // nothing to reclaim: a bigger disk
  const bare = await doctor(
    await input({
      dockerDisk: daemonOf({ systemDf: '', older: [] }),
      sandbox: host({ freeKb: 1024 ** 2 }),
    }),
  )
  expect(bare.find((x) => x.name === 'docker disk')?.fix).toMatch(/a larger disk/)

  // no daemon, no image: not asked
  const noImage = await doctor(
    await input({ dockerDisk: daemonOf(), sandbox: { ...host(), imageId: async () => null } }),
  )
  expect(by(noImage)['docker disk']).toBeUndefined()
})

it('a docker disk too full to start the measuring container is low, with what the daemon knows', async () => {
  const enospc =
    'docker: Error response from daemon: failed to mount /var/lib/docker/overlay2/3f9a/merged: write /var/lib/docker/overlay2/3f9a/link: no space left on device.'
  // on stderr of a container that did not start, or in what the sandbox threw: the line that says it
  const cases: [Sandbox, string][] = [
    [failingDf({ stderr: `${enospc}\nRun 'docker run --help' for more information\n` }), enospc],
    [failingDf(new Error(`docker run failed: ${enospc}`)), `docker run failed: ${enospc}`],
  ]
  for (const [sandbox, line] of cases) {
    const checks = await doctor(await input({ dockerDisk: daemonOf(), sandbox }))
    expect(checks.find((x) => x.name === 'docker disk')).toEqual({
      name: 'docker disk',
      status: 'warn',
      detail: `no space left in /var/lib/docker (docker's images, containers and volumes): a container could not start (${line}); ${RECLAIMABLE}`,
      fix: FULL_FIX,
    })
  }

  // another failure: not measured, and what can be reclaimed is still said
  const other = await doctor(
    await input({
      dockerDisk: daemonOf(),
      sandbox: failingDf({ stderr: 'docker: Error response from daemon: pull access denied\n' }),
    }),
  )
  expect(other.find((x) => x.name === 'docker disk')).toEqual({
    name: 'docker disk',
    status: 'warn',
    detail: `free space in /var/lib/docker (docker's images, containers and volumes) not measured: docker: Error response from daemon: pull access denied; ${RECLAIMABLE}`,
    fix: FULL_FIX,
  })
})

it('a docker system df that stalls is given up on; the free space is still measured', async () => {
  const stalled = await doctor(
    await input({ dockerDisk: daemonOf({ stall: true }), systemDfTimeoutMs: 50 }),
  )
  expect(stalled.find((x) => x.name === 'docker disk')).toEqual({
    name: 'docker disk',
    status: 'warn',
    detail:
      "20.0 GB free in /var/lib/docker (docker's images, containers and volumes): reclaimable space not measured: docker system df did not answer within 0.05 s",
    fix: 'run docker system df on the docker host to see what can be reclaimed',
  })

  // short of space as well: what is known of the old releases still says what to do
  const short = await doctor(
    await input({
      dockerDisk: daemonOf({ stall: true }),
      systemDfTimeoutMs: 50,
      sandbox: host({ freeKb: 1024 ** 2 }),
    }),
  )
  expect(short.find((x) => x.name === 'docker disk')).toEqual({
    name: 'docker disk',
    status: 'warn',
    detail:
      "1.0 GB free in /var/lib/docker (docker's images, containers and volumes): under 15 GB, agents fail when it runs out; reclaimable space not measured: docker system df did not answer within 0.05 s; reclaimable: 3 images of older tiller releases (4.9 GB)",
    fix: `free space: ${OLDER_FIX}`,
  })
})

/** a GitHub App as GitHub answers about it: installed on `o/r` with every permission */
const ALL = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'read',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
  metadata: 'read',
}
const appProbe = (over: Partial<AppProbe> = {}): AppProbe => ({
  id: '123',
  about: async () => ({ slug: 'acme-tiller', owner: 'acme', organization: true }),
  installation: async (repo) =>
    repo === 'o/r' ? { id: 9, permissions: ALL, suspended: false } : null,
  ...over,
})
const failing = (status?: number) => async () => {
  throw Object.assign(new Error(`GitHub App GET /app: ${status ?? 'fetch failed'}`), { status })
}

it('a GitHub App: key accepted, installed on every repository, with what a task needs', async () => {
  const checks = await doctor(await input({ forge: 'app', app: appProbe() }))
  expect(by(checks)).toMatchObject({ forge: 'ok', 'repo o/r': 'ok' })
  expect(checks.find((c) => c.name === 'forge')?.detail).toBe(
    'GitHub App acme-tiller (App ID 123 of acme): key accepted, a token per repository',
  )
  expect(checks.find((c) => c.name === 'repo o/r')?.detail).toContain('every permission')
})

it('every failure the app can have says what to do next', async () => {
  const run = async (app: AppProbe, repos = ['o/r']) =>
    doctor(await input({ forge: 'app', app, repos, dependabotRepos: repos }))
  const results = [
    // GitHub refuses the JWT, knows no such app, does not answer, rate limits, errs
    ...(await Promise.all(
      [401, 404, 403, 502, undefined].map((s) => run(appProbe({ about: failing(s) }))),
    )),
    // not installed, suspended, without what a task needs, without what CI needs
    await run(appProbe(), ['o/r', 'o/elsewhere']),
    await run(
      appProbe({ installation: async () => ({ id: 9, permissions: ALL, suspended: true }) }),
    ),
    await run(
      appProbe({
        installation: async () => ({
          id: 9,
          permissions: { ...ALL, contents: 'read' },
          suspended: false,
        }),
      }),
    ),
    await run(
      appProbe({
        installation: async () => ({
          id: 9,
          permissions: { contents: 'write', pull_requests: 'write' },
          suspended: false,
        }),
      }),
    ),
    await run(appProbe({ installation: failing(500) })),
    // the key file: what the reader said
    await doctor(
      await input({ forge: { problem: 'key.pem does not exist', fix: 'put the .pem there' } }),
    ),
  ]
  const bad = results.flat().filter((c) => c.status !== 'ok')
  expect(bad.length).toBeGreaterThan(10)
  for (const c of bad) expect(c.fix, `${c.name}: ${c.detail}`).toMatch(/\w{3}/)

  const [unauthorized, , , , offline] = results
  expect(unauthorized?.find((c) => c.name === 'forge')).toMatchObject({
    status: 'FAIL',
    detail: expect.stringContaining('repositories not checked'),
    fix: expect.stringContaining('TILLER_GITHUB_APP_ID must be the App ID'),
  })
  // repositories are not asked with an app GitHub refuses
  expect(by(unauthorized ?? [])['repo o/r']).toBeUndefined()
  expect(offline?.find((c) => c.name === 'forge')?.fix).toContain('https://api.github.com')
})

it('names where to install the app and which permissions it lacks', async () => {
  const checks = await doctor(
    await input({
      forge: 'app',
      repos: ['o/r', 'o/elsewhere', 'o/thin', 'o/half'],
      app: appProbe({
        installation: async (repo) =>
          repo === 'o/elsewhere'
            ? null
            : {
                id: 9,
                permissions:
                  repo === 'o/thin'
                    ? { contents: 'read', metadata: 'read' }
                    : repo === 'o/half'
                      ? { ...ALL, issues: undefined as unknown as string, actions: 'none' }
                      : ALL,
                suspended: false,
              },
      }),
    }),
  )
  const c = (name: string) => checks.find((x) => x.name === name)
  expect(c('repo o/elsewhere')).toMatchObject({
    status: 'FAIL',
    fix: expect.stringContaining('https://github.com/apps/acme-tiller/installations/new'),
  })
  expect(c('repo o/thin')).toMatchObject({
    status: 'FAIL',
    detail: expect.stringContaining('the app lacks Contents: write, Pull requests: write'),
    fix: expect.stringContaining(
      'https://github.com/organizations/acme/settings/apps/acme-tiller/permissions',
    ),
  })
  expect(c('repo o/half')).toMatchObject({
    status: 'warn',
    detail: expect.stringContaining('the app lacks Issues: read, Actions: read'),
    fix: expect.stringContaining('Accept new permissions'),
  })
  expect(c('repo o/r')?.status).toBe('ok')
})

it('proxy sign-in: who reaches the port from a trusted address without the proxy is warned about', async () => {
  const check = async (listen: string | null, trusted: string[]) =>
    (
      await doctor(await input({ proxyAuth: { header: 'X-Forwarded-User', trusted, listen } }))
    ).find((c) => c.name === 'proxy sign-in')
  expect(await check('127.0.0.1', ['127.0.0.1'])).toMatchObject({
    status: 'ok',
    detail: expect.stringMatching(/^X-Forwarded-User from 127\.0\.0\.1; .*network namespace/),
  })
  expect(await check('10.0.0.2', ['10.0.0.5'])).toMatchObject({ status: 'ok' })
  expect(await check('10.0.0.2', ['10.0.0.0/8'])).toMatchObject({
    status: 'warn',
    fix: expect.stringMatching(/through the proxy only/),
  })
  expect(await check(null, ['127.0.0.1'])).toMatchObject({
    status: 'warn',
    fix: 'start tiller ui, then run tiller doctor again',
  })
  // off: no check at all
  expect(by(await doctor(await input()))['proxy sign-in']).toBeUndefined()
})

it('fails a repository whose base branch is not on the forge, and asks only where there is a base', async () => {
  const asked: [string, string | undefined][] = []
  const checks = await doctor(
    await input({
      repos: ['o/r', 'o/next', 'o/gone'],
      bases: { 'o/next': 'next', 'o/gone': 'nope' },
      repoAccess: async (repo, opts) => {
        asked.push([repo, opts.base])
        return {
          push: true,
          ci: true,
          ...(opts.base ? { base: repo === 'o/gone' ? 'missing' : true } : {}),
        }
      },
    }),
  )
  expect(asked).toEqual([
    ['o/r', undefined],
    ['o/next', 'next'],
    ['o/gone', 'nope'],
  ])
  expect(by(checks)).toMatchObject({ 'base o/next': 'ok', 'base o/gone': 'FAIL' })
  expect(by(checks)['base o/r']).toBeUndefined()
  const gone = checks.find((c) => c.name === 'base o/gone')
  expect(gone?.detail).toBe(
    'tiller.yaml factory.repos.o/gone.base is nope, and the repository has no branch nope: no task can start from it, no pull request can target it',
  )
  expect(gone?.fix).toMatch(/create the branch nope in o\/gone, or correct or remove/)
  expect(doctorOk(checks)).toBe(false)
})

it('security.merge: auto: checks allow_auto_merge, squash merges, required checks on the base branch and that the credential may enable it', async () => {
  const asked: [string, boolean | undefined][] = []
  const gates: Record<string, NonNullable<RepoAccess['autoMerge']>> = {
    'o/ok': { branch: 'main', allowed: true, squash: true, required: ['ci', 'build'], may: true },
    'o/bare': {
      branch: 'next',
      allowed: 'the repository does not allow auto-merge (allow_auto_merge is off)',
      squash: 'the repository does not allow squash merges (allow_squash_merge is off)',
      required: 'neither the branch protection nor the rulesets of next require a status check',
      may: 'the token may not push to the repository',
    },
  }
  const checks = await doctor(
    await input({
      repos: ['o/r', 'o/ok', 'o/bare'],
      autoMergeRepos: ['o/ok', 'o/bare'],
      repoAccess: async (repo, opts) => {
        asked.push([repo, opts.autoMerge])
        return {
          push: true,
          ci: true,
          ...(opts.autoMerge ? { autoMerge: gates[repo] } : {}),
        }
      },
    }),
  )
  expect(asked).toEqual([
    ['o/r', undefined],
    ['o/ok', true],
    ['o/bare', true],
  ])
  expect(by(checks)).toMatchObject({ 'auto-merge o/ok': 'ok', 'auto-merge o/bare': 'warn' })
  expect(by(checks)['auto-merge o/r']).toBeUndefined()
  expect(checks.find((c) => c.name === 'auto-merge o/ok')?.detail).toBe(
    'allowed; main requires ci, build',
  )
  const bare = checks.find((c) => c.name === 'auto-merge o/bare')
  // what is missing, each of it
  expect(bare?.detail).toBe(
    'security.merge is auto, and the repository does not allow auto-merge (allow_auto_merge is off); the repository does not allow squash merges (allow_squash_merge is off); neither the branch protection nor the rulesets of next require a status check; the token may not push to the repository: its pull requests stay with a human',
  )
  expect(bare?.fix).toContain('Allow auto-merge in o/bare')
  expect(bare?.fix).toContain('Allow squash merging in o/bare')
  expect(bare?.fix).toContain('require at least one status check on next')
  expect(bare?.fix).toContain('Contents: write and Pull requests: write')
})

it('local models: the server answers where the gateway asks it, and serves the listed models', async () => {
  const url = 'http://host.docker.internal:11434/v1'
  const models = ['qwen3-coder:30b']
  const list = (...ids: string[]) =>
    JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) })
  const check = async (probe: () => Promise<string>, fix?: string) => {
    const checks = await doctor(await input({ localModels: { url, models, probe, fix } }))
    return checks.find((c) => c.name === 'local models')
  }
  // off without the setting
  expect((await doctor(await input())).some((c) => c.name === 'local models')).toBe(false)
  expect(await check(async () => list('qwen3-coder:30b', 'llama3:8b'))).toMatchObject({
    status: 'ok',
    detail: `${url} serves 2 models; qwen3-coder:30b among them`,
  })
  expect(await check(async () => list('llama3:8b'))).toMatchObject({
    status: 'warn',
    detail: `${url} serves 1 model, not qwen3-coder:30b: a run on it fails`,
    fix: 'load it on the server (ollama pull qwen3-coder:30b), or remove it from factory.local_models.models',
  })
  const down = await check(() => Promise.reject(new Error('ECONNREFUSED')))
  expect(down).toMatchObject({ status: 'FAIL' })
  expect(down?.detail).toBe(
    `${url}/models does not answer from the gateway's network: ECONNREFUSED`,
  )
  expect(down?.fix).toContain('no agent does, then run tiller audit')
  expect(down?.fix).not.toContain('0.0.0.0')
  expect(await check(async () => '<html>ollama is running</html>')).toMatchObject({
    status: 'FAIL',
    detail: `${url}/models answers, and not with an OpenAI-compatible model list`,
  })
  // no model listed: the server is not asked, and nothing runs on it
  const none = await doctor(
    await input({ localModels: { url, models: [], probe: () => Promise.reject(new Error('x')) } }),
  )
  expect(none.find((c) => c.name === 'local models')).toMatchObject({ status: 'warn' })
  // Kubernetes: another thing to do about it
  const refused = () => Promise.reject(new Error('not configured'))
  expect(await check(refused, 'apply the file')).toMatchObject({ fix: 'apply the file' })
})

it('on Kubernetes, a registry proxy without a secret of its own is a warning with the command that adds it', async () => {
  const fix = 'kubectl -n tiller patch secret tiller-secrets …'
  const check = async (problem?: string) =>
    (await doctor(await input({ registrySecret: { problem, fix } }))).find(
      (c) => c.name === 'registry secret',
    )
  expect(await check()).toMatchObject({ status: 'ok' })
  const missing = await check('TILLER_REGISTRY_ADMIN_TOKEN is not set: …')
  expect(missing).toMatchObject({
    status: 'warn',
    detail: 'TILLER_REGISTRY_ADMIN_TOKEN is not set: …',
    fix,
  })
  // not a cluster: not asked
  expect((await doctor(await input())).some((c) => c.name === 'registry secret')).toBe(false)
})

/** GitHub's 401 as the client's error carries it: a JSON body over several lines */
const BAD_CREDENTIALS = `{\n  "message": "Bad credentials",\n  "documentation_url": "https://docs.github.com/rest",\n  "status": "401"\n}`

it('a personal token: whose it is, and a FAIL when GitHub refuses it, with no repository asked', async () => {
  const asks = (tokenUser: () => Promise<string>, over: Partial<DoctorInput> = {}) =>
    input({ tokenUser, ...over }).then(doctor)
  const says = (status?: number, body = '') =>
    asks(async () => {
      throw Object.assign(new Error(`GitHub GET /user: ${status} ${body}`), { status })
    })
  const forge = (checks: Awaited<ReturnType<typeof doctor>>) =>
    checks.find((c) => c.name === 'forge')

  expect(forge(await asks(async () => 'octocat'))).toEqual({
    name: 'forge',
    status: 'ok',
    detail: 'personal token of octocat (TILLER_GITHUB_TOKEN)',
  })
  const dead = await says(401, BAD_CREDENTIALS)
  expect(forge(dead)).toMatchObject({
    status: 'FAIL',
    detail:
      'GitHub refuses the personal token (401): TILLER_GITHUB_TOKEN is invalid, expired or revoked; repositories not checked',
    fix: expect.stringMatching(/make a new token on GitHub .* put it into \/.*\/\.env$/),
  })
  expect(by(dead)['repo o/r']).toBeUndefined()
  // a token that may not ask who it is (no person's) can still reach the repositories
  const app = await says(403, '{\n  "message": "Resource not accessible by integration"\n}')
  expect(by(app)).toMatchObject({ forge: 'warn', 'repo o/r': 'ok' })
  expect(forge(app)?.detail).toContain('403 Resource not accessible by integration')
  // GitHub out of reach
  expect(forge(await says(undefined))).toMatchObject({
    status: 'FAIL',
    detail: expect.stringContaining('api.github.com does not answer'),
  })
})

it("a repository's line says what GitHub said, and tells a refused token from one without access", async () => {
  const line = async (status: number, body: string) =>
    (
      await doctor(
        await input({
          repoAccess: async () => {
            throw Object.assign(new Error(`GitHub GET /repos/o/r: ${status} ${body}`), { status })
          },
        }),
      )
    ).find((c) => c.name === 'repo o/r')
  expect(await line(404, '{\n  "message": "Not Found",\n  "status": "404"\n}')).toMatchObject({
    detail: 'the token does not reach it: GitHub GET /repos/o/r: 404 Not Found',
    fix: expect.stringContaining('Repository access'),
  })
  expect(await line(401, BAD_CREDENTIALS)).toMatchObject({
    detail: expect.stringContaining('invalid, expired or revoked'),
    fix: expect.stringContaining('make a new token'),
  })
})

it('an OpenAI key is asked about where there is one', async () => {
  const check = async (askOpenaiKey?: DoctorInput['askOpenaiKey'], over = {}) =>
    (await doctor(await input({ ...(askOpenaiKey ? { askOpenaiKey } : {}), ...over }))).find(
      (c) => c.name === 'openai key',
    )
  expect(await check()).toBeUndefined()
  expect(await check(async () => 'none')).toBeUndefined()
  expect(await check(async () => 'accepted')).toMatchObject({ status: 'ok' })
  expect(await check(async () => 'refused')).toMatchObject({
    status: 'FAIL',
    detail: expect.stringContaining('OPENAI_API_KEY'),
  })
  expect(await check(() => Promise.reject(new Error('ENOTFOUND')))).toMatchObject({
    status: 'warn',
    detail: expect.stringContaining('ENOTFOUND'),
  })
  // the default config on a model whose API has no key
  const checks = await doctor(
    await input({
      askOpenaiKey: async () => 'none',
      defaultConfig: { model: 'gpt-6.2-sol', harness: 'opencode' },
    }),
  )
  expect(checks.find((c) => c.name === 'default config')).toMatchObject({ status: 'warn' })
})

it('the model key is asked about, not only looked for', async () => {
  const check = async (over: Partial<DoctorInput>) =>
    (await doctor(await input(over))).find((c) => c.name === 'model key')
  expect(await check({ askModelKey: async () => 'accepted' })).toEqual({
    name: 'model key',
    status: 'ok',
    detail: 'ANTHROPIC_API_KEY is set; the model API accepts it',
  })
  const held = 'held by the model gateway; the factory has none'
  const dead = { modelKey: held, askModelKey: async () => 'refused' as const }
  expect(await check(dead)).toMatchObject({
    status: 'FAIL',
    detail: `the model API refuses the key (401): it is invalid, expired or revoked; every run fails (${held})`,
  })
  // the key is refused, and tasks on local models run all the same
  const probe = async () => '{"data":[{"id":"m"}]}'
  expect(
    await check({ ...dead, localModels: { url: 'http://h/v1', models: ['m'], probe } }),
  ).toMatchObject({ status: 'warn' })
  for (const askModelKey of [
    async () => ({ unknown: 'the model API does not answer: ENOTFOUND' }),
    async () => Promise.reject(new Error('the model API does not answer: ENOTFOUND')),
  ])
    expect(await check({ askModelKey })).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('ENOTFOUND'),
    })
  // no key is needed where there are local models, whoever knows that there is none
  const localModels = { url: 'http://h/v1', models: ['m'], probe }
  for (const over of [
    { modelKey: false },
    { modelKey: held, askModelKey: async () => 'none' as const },
  ]) {
    expect(await check({ ...over, localModels })).toEqual({
      name: 'model key',
      status: 'ok',
      detail: 'ANTHROPIC_API_KEY is not set: tasks run on local models only',
    })
    expect(await check(over)).toMatchObject({ status: 'FAIL' })
    // a list that is empty runs nothing
    expect(await check({ ...over, localModels: { ...localModels, models: [] } })).toMatchObject({
      status: 'FAIL',
    })
  }
  // nor where there is an OpenAI key
  expect(
    await check({ modelKey: false, askOpenaiKey: async () => 'accepted' as const }),
  ).toMatchObject({
    status: 'ok',
    detail: 'ANTHROPIC_API_KEY is not set: tasks run on OpenAI models only',
  })
  // no key: nothing to ask with
  expect(await check({ modelKey: false, askModelKey: async () => 'accepted' })).toMatchObject({
    status: 'FAIL',
    detail: expect.stringContaining('is not set'),
  })
})

it('without a key, a default agent config on a hosted model is a warning', async () => {
  const localModels = {
    url: 'http://h/v1',
    models: ['m'],
    probe: async () => '{"data":[{"id":"m"}]}',
  }
  const check = async (over: Partial<DoctorInput>) =>
    (await doctor(await input({ localModels, ...over }))).find((c) => c.name === 'default config')
  const hosted = {
    defaultConfig: { model: 'claude-sonnet-5-5', harness: 'claude-code' as const },
  }
  expect(await check({ ...hosted, modelKey: false })).toMatchObject({
    status: 'warn',
    detail: expect.stringContaining('claude-sonnet-5-5'),
    fix: expect.stringContaining('configs/default.yaml'),
  })
  // on Kubernetes the gateway says that there is no key
  expect(await check({ ...hosted, askModelKey: async () => 'none' })).toMatchObject({
    status: 'warn',
  })
  expect(await check({ ...hosted, modelKey: true })).toBeUndefined()
  const own = (harness: 'opencode' | 'claude-code') => ({ defaultConfig: { model: 'm', harness } })
  expect(await check({ ...own('opencode'), modelKey: false })).toBeUndefined()
  // a local model on a harness that cannot reach it, with or without a key
  for (const modelKey of [true, false])
    expect(await check({ ...own('claude-code'), modelKey })).toMatchObject({
      status: 'FAIL',
      fix: 'set harness: opencode in configs/default.yaml',
    })
  // no model at all is the model key's to say
  expect(await check({ ...hosted, modelKey: false, localModels: undefined })).toBeUndefined()
  expect(await check({ defaultConfig: { problem: 'bad yaml' } })).toMatchObject({ status: 'FAIL' })
})

it('on Kubernetes: the short id of a pulled image, why an image is not there, where credentials go', async () => {
  const digest = '0123456789abcdef'.repeat(4)
  for (const id of [
    `sha256:${digest}`,
    `ghcr.io/tt-labs/codetiller-base@sha256:${digest}`,
    `docker-pullable://ghcr.io/tt-labs/codetiller-base@sha256:${digest}`,
  ]) {
    const checks = await doctor(await input({ sandbox: { ...host(), imageId: async () => id } }))
    expect(checks.find((c) => c.name === 'sandbox image')?.detail).toBe(
      'codetiller/base:dev (0123456789ab)',
    )
  }

  const pulling = { detail: 'the cluster is still pulling it', fix: 'run it again' }
  const checks = await doctor(
    await input({
      sandbox: { ...host(), imageId: async () => null, imageProblem: () => pulling },
      forge: undefined,
      modelKey: false,
      secretPlace: (v) => `the Secret (${v})`,
    }),
  )
  expect(checks.find((c) => c.name === 'sandbox image')).toEqual({
    name: 'sandbox image',
    status: 'FAIL',
    ...pulling,
  })
  expect(checks.find((c) => c.name === 'forge')?.fix).toBe(
    'set up a GitHub App or put TILLER_GITHUB_TOKEN into the Secret (TILLER_GITHUB_TOKEN)',
  )
  expect(checks.find((c) => c.name === 'model key')?.fix).toBe(
    'put it into the Secret (ANTHROPIC_API_KEY), or set factory.local_models in tiller.yaml',
  )
})
