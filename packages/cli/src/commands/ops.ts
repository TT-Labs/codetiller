import { execFile, spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  askThroughGateway,
  askWithKey,
  auditSandbox,
  type Config,
  DEFAULT_IMAGE,
  DockerGateway,
  DockerSandbox,
  doctor,
  doctorOk,
  freeBytesOf,
  GitHubAppAuth,
  GitHubAppSetupError,
  GitHubForge,
  LOCAL_IMAGE,
  type LocalModels,
  loadConfig,
  localModelsThroughGateway,
  type ModelGateway,
  missingCommands,
  modelAccess,
  modelApi,
  NO_MODEL,
  olderImages,
  onboardedRepos,
  proxyHeaderAudit,
  REGISTRY_ADMIN_FIX,
  redteamHost,
  redteamRegistry,
  redteamSandbox,
  renderDoctor,
  type Sandbox,
  Store,
  UserError,
  unknownRepos,
} from '@codetiller/core'
import { startServer } from '@codetiller/server'
import type { Command } from 'commander'

import {
  dockerSandbox,
  githubAuth,
  KUBE,
  kube,
  loadFactoryConfig,
  loadLocalModels,
  loadPrices,
  loadProfile,
  loadServerConfig,
  modelEnv,
  modelGateway,
  modelKey,
  ON_KUBERNETES,
  openFactory,
  own,
  ROOT,
  readUiListen,
  registryProxy,
  runWorker,
  serviceName,
  uiToken,
  writeUiListen,
} from '../env.js'
import { modelKeyStatus } from '../model-key.js'

/** `tiller ui | tools | gateway | doctor | setup | audit | daemon`: running and checking an installation. */
/** `tiller ui --url`: the address people open the UI at; undefined = this machine */
export function uiSite(url: string | undefined): URL | undefined {
  if (url === undefined) return undefined
  const site = URL.canParse(url) ? new URL(url) : undefined
  if (!site || !/^https?:$/.test(site.protocol))
    throw new UserError(`--url ${url}: not an http(s) address, such as https://tiller.example.com`)
  return site
}

/**
 * The agent config `tiller audit` opens its runs with: the one asked for, or, when its model's API
 * has no key, that one on a model there is: the first local one, else one of OpenAI's. The
 * boundary is the same for each.
 */
export function probedConfig(
  config: Config,
  keys: { anthropic: boolean; openai: boolean },
  local?: LocalModels,
): Config {
  const api = modelApi(config.model, local)
  const model = local?.models[0] ?? (keys.openai ? 'gpt-6-luna' : undefined)
  if (api === 'local' || keys[api] || !model) return config
  return { ...config, harness: 'opencode', model }
}

/** `tiller ui --port` */
export function uiPort(port: string): number {
  const n = Number(port)
  if (!/^\d+$/.test(port) || n > 65535)
    throw new UserError(`--port ${port}: not a port (0 to 65535)`)
  return n
}

/**
 * On Kubernetes a credential is a key of a Secret, which a pod reads when it starts: where it goes
 * and how, for doctor's `put it into …`. The model key is the gateway's, the rest the factory's.
 */
export function secretPlace(variable: string, namespace: string): string {
  if (variable.startsWith('TILLER_GITHUB_APP_'))
    return `the Secret tiller-github-app (keys app-id and private-key.pem), then kubectl -n ${namespace} rollout restart deploy/tiller`
  const reads = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].includes(variable)
    ? 'tiller-gateway'
    : 'tiller'
  return `the Secret tiller-secrets: kubectl -n ${namespace} patch secret tiller-secrets --type merge -p '{"stringData":{"${variable}":"..."}}' && kubectl -n ${namespace} rollout restart deploy/${reads}`
}

/**
 * The gateway and the registry proxy of releases before the containers were named after the working
 * dir, as far as they are on this docker host. There was one of each for the whole host, so
 * whose they are cannot be told: they are named to the person, never removed.
 */
export async function olderServices(docker: (args: string[]) => Promise<string>) {
  const found = await Promise.all(
    ['gateway', 'registry'].map((s) =>
      docker([
        'ps',
        '-a',
        '--filter',
        `name=^/?tiller-${s}$`,
        '--filter',
        `label=tiller.${s}`,
        '--format',
        '{{.Names}}',
      ]).catch(() => ''),
    ),
  )
  return found.map((name) => name.trim()).filter(Boolean)
}

export function register(program: Command) {
  program
    .command('ui')
    .description(
      'local factory UI: tasks, inbox, run conversations, evals (http://127.0.0.1:<port>)',
    )
    .option('--port <port>', '', '4317')
    .option(
      '--host <address>',
      'address to listen on; 0.0.0.0 in a container whose port the host publishes',
      '127.0.0.1',
    )
    .option(
      '--url <url>',
      'address people open the UI at, when it is not this machine (a reverse proxy, a server name)',
    )
    .option('--api-only', 'serve the API only (web dev: pnpm --filter @codetiller/web dev)')
    .action(async (opts: { port: string; host: string; url?: string; apiOnly?: boolean }) => {
      // a broken server.auth.proxy or server.mcp stops here, before anything listens
      const { proxy, mcp } = loadServerConfig()
      // and so do a --url or a --port that cannot be one: before the worker takes over the tasks
      const site = uiSite(opts.url)
      const port = uiPort(opts.port)
      const { store, factory, sandbox } = openFactory(console.log, { worker: true })
      const webDir = opts.apiOnly ? undefined : resolve(ROOT, 'packages', 'web', 'dist')
      // worker executes only runs a human queued (no automatic spawn)
      const stopWorker = await runWorker(factory, sandbox)
      const token = uiToken()
      // the web dev server proxies with its own Host
      const ports = opts.apiOnly ? [opts.port, '5173'] : [opts.port]
      // answered: this machine by its loopback names, and the one public address it was told
      const hosts = [
        ...ports.flatMap((p) => [`127.0.0.1:${p}`, `localhost:${p}`]),
        ...(site ? [site.host] : []),
      ]
      const server = startServer(
        { store, root: resolve('.'), factory, token, hosts, proxy, mcp },
        { port, host: opts.host, webDir },
      )
      // for `tiller doctor`: is the port reachable around the proxy
      writeUiListen(opts.host)
      if (proxy)
        console.log(`sign-in: ${proxy.header} from ${proxy.trusted.join(', ')}, or the token`)
      if (mcp.enabled)
        console.log(
          `MCP clients: ${mcp.tools.join(', ')}${mcp.tools.includes('write') ? `, ${mcp.write_calls_per_day} writes a day per token, create_task ${mcp.create_task}` : ''}`,
        )
      // the link carries the token once, in the fragment (never sent to a server or its proxy's
      // log); the page keeps it and drops it from the address
      const base = site ? site.origin : `http://127.0.0.1:${opts.apiOnly ? '5173' : opts.port}`
      const url = `${base}/#token=${token}`
      const note = opts.apiOnly ? ` (API on :${opts.port}; web dev server on :5173)` : ''
      console.log(`tiller ui → ${url}${note}`)
      if (!factory.canRun) console.log(`no model: tasks can be queued, not run; ${NO_MODEL}`)
      const stop = async () => {
        await stopWorker()
        server.close(() => store.close())
        // open connections (a page following a run) must not keep a stopped factory alive
        if ('closeAllConnections' in server) server.closeAllConnections()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })

  program
    .command('tools')
    .description('commands agents tried that the sandbox images lack (scans run transcripts)')
    .action(async () => {
      const dir = resolve('artifacts')
      const totals = new Map<string, { count: number; runs: number }>()
      let runs = 0
      let affected = 0
      for (const id of await readdir(dir).catch(() => [])) {
        const raw = await readFile(resolve(dir, id, 'transcript.jsonl'), 'utf8').catch(() => null)
        if (raw === null) continue
        runs++
        const missing = missingCommands(raw)
        if (missing.length) affected++
        for (const m of missing) {
          const t = totals.get(m.command) ?? { count: 0, runs: 0 }
          totals.set(m.command, { count: t.count + m.count, runs: t.runs + 1 })
        }
      }
      console.log(`${affected} of ${runs} runs hit a missing command`)
      for (const [command, t] of [...totals].sort((a, b) => b[1].runs - a[1].runs))
        console.log(`${command.padEnd(16)} ${String(t.runs).padStart(4)} runs  ${t.count} times`)
    })

  program
    .command('gateway <action>')
    .description(
      'model gateway and registry proxy containers of this working dir: `stop` removes them (the next run starts fresh ones, also in a factory that is running)',
    )
    .action(async (action: string) => {
      if (action !== 'stop') throw new Error('usage: tiller gateway stop')
      if (ON_KUBERNETES)
        throw new Error(
          'on Kubernetes the gateway and the proxy are Deployments: kubectl rollout restart',
        )
      const key = process.env.ANTHROPIC_API_KEY ?? ''
      await new DockerGateway({ key, name: serviceName('gateway'), script: '' }).stop()
      await registryProxy().stop()
      console.log('model gateway and registry proxy stopped')
      const older = await olderServices((args) => docker(args))
      if (older.length)
        console.log(
          `${older.join(' and ')}: of an older release, which shared them between all installations on this host. Once none runs such a release: docker rm -f ${older.join(' ')}`,
        )
    })

  /** IPv4 addresses of this machine (or of tiller's own container) other than loopback. */
  const ownAddresses = () =>
    Object.values(networkInterfaces())
      .flat()
      .filter((a) => a && a.family === 'IPv4' && !a.internal)
      .map((a) => (a as { address: string }).address)

  const run = promisify(execFile)
  const docker = (args: string[], timeout = 0) =>
    run('docker', args, { timeout }).then((r) => r.stdout)

  const dockerDoctor = () => ({
    sandbox: new DockerSandbox() as Sandbox,
    runtime: {
      name: 'docker',
      version: () =>
        docker(['version', '--format', '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}']).then(
          (v) => `daemon ${v.trim()}`,
        ),
      fix: 'start docker; in a container, mount /var/run/docker.sock and add the group that owns it',
    },
    imageFix: 'tiller setup',
    // asked of the daemon: its disk may be a VM's (Colima, Docker Desktop), never this one
    // each asked on its own: one that fails or stalls leaves the others' answers
    dockerDisk: {
      root: () => docker(['info', '--format', '{{.DockerRootDir}}'], 30_000),
      // sizes every volume and can stall: doctor gives up after 20 s, this ends the process
      systemDf: () => docker(['system', 'df', '--format', '{{json .}}'], 25_000),
      older: () =>
        docker(['image', 'ls', '--format', '{{json .}}'], 30_000).then((out) =>
          olderImages(out, process.env.TILLER_VERSION),
        ),
    },
    sharedFix: `mount the directory into tiller's container at the path it has on the docker host (${resolve('.')}:${resolve('.')})`,
  })

  /**
   * `GET <url>/models` as the gateway would ask it: from a container on docker's default bridge
   * (the gateway's way out), where `host.docker.internal` is the docker host.
   */
  const localModelsProbe = (url: string) => () => {
    const call = `fetch(process.env.TILLER_URL+'/models',{signal:AbortSignal.timeout(10000)}).then(async r=>{const t=await r.text();if(!r.ok){console.error('HTTP '+r.status+' '+t.slice(0,200));process.exit(1)}process.stdout.write(t)},e=>{console.error(e.cause?.code??e.message);process.exit(1)})`
    return run(
      'docker',
      [
        'run',
        '--rm',
        '--add-host',
        'host.docker.internal:host-gateway',
        '-e',
        'TILLER_URL',
        DEFAULT_IMAGE,
        'node',
        '-e',
        call,
      ],
      { timeout: 60_000, env: { ...process.env, TILLER_URL: url } },
    ).then(
      (r) => r.stdout,
      (e: Error & { stderr?: string }) => {
        throw new Error(e.stderr?.trim().split('\n').at(-1) || e.message)
      },
    )
  }

  /** On Kubernetes: the API answers and may be asked for pods; the gateway answers the factory. */
  function kubernetesDoctor() {
    const k = KUBE
    return {
      // a cluster the factory could not read gets no probe pod: the runtime check says why
      sandbox: (k && !('problem' in k)
        ? dockerSandbox()
        : { exec: () => Promise.reject() }) as Sandbox,
      runtime: {
        name: 'kubernetes',
        version: async () => {
          const c = kube()
          const v = await c.api.call('GET', '/version')
          const pods = await c.api.call('GET', `/api/v1/namespaces/${c.namespace}/pods?limit=1`)
          if (pods.status !== 200)
            throw new Error(
              `the service account may not list pods in ${c.namespace} (${pods.status})`,
            )
          const health = await fetch(new URL('/healthz', c.gatewayUrl)).then(
            (r) => r.status,
            (e: Error) => e.message,
          )
          if (health !== 200) throw new Error(`the model gateway does not answer: ${health}`)
          const git = (v.body as { gitVersion?: string }).gitVersion ?? `HTTP ${v.status}`
          return `cluster ${git}, namespace ${c.namespace}, gateway and registry proxy found`
        },
        fix: 'kubectl apply -k deploy/kubernetes, and create the secret it names',
      },
      registrySecret: k && { problem: k.registryAdmin.problem, fix: REGISTRY_ADMIN_FIX },
      imageFix:
        'the cluster must be able to pull it and to start a pod with it; TILLER_BASE_IMAGE names another one',
      secretPlace: (variable: string) =>
        secretPlace(variable, k && 'api' in k ? k.namespace : 'tiller'),
      sharedFix: `mount the claim ${k?.claim} at ${resolve('.')} in tiller's pod`,
    }
  }

  /** The checks of `tiller doctor` on this working dir; opens the database (and so migrates it). */
  async function checkInstallation() {
    // a broken tiller.yaml stops here, before the database is opened
    const config = loadFactoryConfig()
    const { proxy } = loadServerConfig()
    const store = new Store(resolve('tiller.db'), resolve('artifacts'))
    let github: ReturnType<typeof githubAuth> | { problem: string; fix?: string }
    try {
      github = githubAuth()
    } catch (e) {
      github = {
        problem: (e as Error).message,
        ...(e instanceof GitHubAppSetupError ? { fix: e.fix } : {}),
      }
    }
    const forge = github && 'token' in github ? new GitHubForge(github) : undefined
    try {
      const repos = [...new Set([...onboardedRepos(store), ...config.projects.map((p) => p.repo)])]
      return await doctor({
        home: resolve('.'),
        ...(ON_KUBERNETES ? kubernetesDoctor() : dockerDoctor()),
        image: DEFAULT_IMAGE,
        git: () => run('git', ['--version']).then((r) => r.stdout),
        uid: process.getuid?.() ?? -1,
        defaultConfig: await loadConfig(own('configs', 'default.yaml')).then(
          ({ model, harness }) => ({ model, harness }),
          (e: unknown) => ({ problem: e instanceof Error ? e.message : String(e) }),
        ),
        // on Kubernetes the key is the gateway's: it is there when the gateway answers
        modelKey: ON_KUBERNETES
          ? 'held by the model gateway; the factory has none'
          : modelKeyStatus(),
        askModelKey: async () => {
          const gateway = ON_KUBERNETES ? modelGateway('') : undefined
          return gateway
            ? askThroughGateway(gateway)
            : askWithKey(process.env.ANTHROPIC_API_KEY ?? '')
        },
        askOpenaiKey: async () => {
          const gateway = ON_KUBERNETES ? modelGateway('') : undefined
          if (gateway) return askThroughGateway(gateway, fetch, 'openai')
          const key = process.env.OPENAI_API_KEY
          return key ? askWithKey(key, fetch, 'openai') : 'none'
        },
        forge: github && ('problem' in github ? github : github.kind),
        ...(github instanceof GitHubAppAuth
          ? {
              app: {
                id: process.env.TILLER_GITHUB_APP_ID?.trim() ?? '',
                about: () => github.about(),
                installation: (repo: string) => github.installationOf(repo),
              },
            }
          : {}),
        tokenUser: forge && (() => forge.whoami()),
        repos,
        pendingRepoSettings: unknownRepos(config.repos, repos),
        dependabotRepos: repos.filter((r) =>
          config.repos[r]?.security.sources.includes('dependabot'),
        ),
        codeScanningRepos: repos.filter((r) =>
          config.repos[r]?.security.sources.includes('code-scanning'),
        ),
        autoMergeRepos: repos.filter((r) => config.repos[r]?.security.merge === 'auto'),
        bases: Object.fromEntries(
          repos.flatMap((r) => {
            const base = config.repos[r]?.base
            return base ? [[r, base]] : []
          }),
        ),
        repoAccess: forge ? (repo, opts) => forge.access(repo, opts) : undefined,
        schema: store.migrated.to,
        freeBytes: freeBytesOf(resolve('.')),
        maxConcurrent: config.maxConcurrent,
        proxyAuth: proxy && { ...proxy, listen: readUiListen() },
        localModels: config.localModels && {
          ...config.localModels,
          ...(ON_KUBERNETES
            ? {
                probe: () =>
                  localModelsThroughGateway(
                    modelGateway('') as ModelGateway,
                    config.localModels?.models ?? [],
                  ),
                fix: 'give the gateway the address of the server and a way out to it: gateway-local-models.yaml (local-models.md#on-kubernetes), then restart it; its log says what it could not reach',
              }
            : { probe: localModelsProbe(config.localModels.url) }),
        },
      })
    } finally {
      store.close()
    }
  }

  program
    .command('doctor')
    .description(
      "check this installation: docker, the sandbox image, workspaces shared with the docker daemon, free disk (working dir and docker's), credentials, repositories, the local model server; exit 1 when a check fails",
    )
    .action(async () => {
      const checks = await checkInstallation()
      console.log(renderDoctor(checks))
      if (!doctorOk(checks)) process.exitCode = 1
    })

  program
    .command('setup')
    .description(
      'prepare a docker host for tiller: pull the sandbox base image when it is missing (build it, from a checkout), then `tiller doctor`',
    )
    .option('--rebuild', 'build the image from images/base, even when there is one')
    .action(async (opts: { rebuild?: boolean }) => {
      if (ON_KUBERNETES)
        throw new Error(
          `on Kubernetes the cluster pulls ${DEFAULT_IMAGE} itself (TILLER_BASE_IMAGE names another one): nothing to set up, run tiller doctor`,
        )
      const have = await new DockerSandbox().imageId(DEFAULT_IMAGE)
      if (have && !opts.rebuild) console.log(`${DEFAULT_IMAGE} is there (${have.slice(7, 19)})`)
      else {
        // a released tiller names a published image; a checkout builds its own
        const build = opts.rebuild || DEFAULT_IMAGE === LOCAL_IMAGE
        const args = build
          ? ['build', '-t', DEFAULT_IMAGE, resolve(ROOT, 'images', 'base')]
          : ['pull', DEFAULT_IMAGE]
        console.log(
          `${build ? 'building' : 'pulling'} ${DEFAULT_IMAGE} (Node, Go, Python and the agent CLI: a few GB)`,
        )
        const code = await new Promise<number | null>((done, fail) =>
          spawn('docker', args, { stdio: 'inherit' }).on('error', fail).on('close', done),
        )
        if (code !== 0)
          throw new Error(
            build
              ? `docker build failed (exit ${code})`
              : `docker pull failed (exit ${code}): \`tiller setup --rebuild\` builds the image on this host instead`,
          )
      }
      console.log('')
      const checks = await checkInstallation()
      console.log(renderDoctor(checks))
      if (!doctorOk(checks)) process.exitCode = 1
    })

  program
    .command('audit')
    .description(
      'Probe the trust boundary inside the containers the factory starts (no model call); exit 1 on a failed probe',
    )
    .option('--image <image>', 'image that is probed', DEFAULT_IMAGE)
    .option('--profile <name>', 'probe the image of this sandbox profile (datasets/<name>) instead')
    .option('--config <name>', '', 'default')
    .option('--port <port>', 'where the factory UI/API listens', '4317')
    .action(async (opts: { image: string; profile?: string; config: string; port: string }) => {
      const key = modelKey()
      const image = opts.profile
        ? (await loadProfile(resolve('datasets', opts.profile))).image
        : opts.image
      const localModels = loadLocalModels()
      const gateway = modelGateway(key)
      // on Kubernetes only the gateway knows which keys there are
      const held = async (api: 'anthropic' | 'openai') =>
        (await askThroughGateway(gateway as ModelGateway, fetch, api)) !== 'none'
      const keys = ON_KUBERNETES
        ? { anthropic: await held('anthropic'), openai: await held('openai') }
        : { anthropic: Boolean(key), openai: Boolean(process.env.OPENAI_API_KEY) }
      // a run as the factory would open it: one model, a budget no probe gets near
      const config = probedConfig(
        await loadConfig(own('configs', `${opts.config}.yaml`)),
        keys,
        localModels,
      )
      const openRun = (label: string) =>
        modelAccess(modelEnv(key), gateway, {
          label,
          config,
          prices: loadPrices(),
          localModels,
        })
      const access = await openRun('audit')
      // a second run beside it: the container of another run, which the first must not reach
      const peer = await openRun('audit peer').catch(async (e) => {
        await access.close().catch(() => undefined)
        throw e
      })
      const results = await auditSandbox({
        sandbox: dockerSandbox(),
        image,
        config,
        access,
        peer,
        port: Number(opts.port),
        hosts: ownAddresses(),
        kubeApi: process.env.KUBERNETES_SERVICE_HOST
          ? `${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? 443}`
          : undefined,
        workDir: resolve('.cache', 'work'),
        // its port must answer the gateway only, never a container that runs the agent's code
        localModelsUrl: localModels?.url,
        api: modelApi(config.model, localModels),
      }).finally(async () => {
        // both runs end with the probes, whether they ran or not: on a docker host each has a network
        await access.close().catch(() => undefined)
        await peer.close().catch(() => undefined)
      })
      console.log(
        `model access: ${access.via}${access.network ? ` (network ${access.network})` : ''}\n`,
      )
      let last = ''
      for (const r of results) {
        if (r.container !== last) console.log(`${last ? '\n' : ''}${r.container} container`)
        last = r.container
        console.log(
          `  ${r.status.padEnd(5)} ${r.probe.padEnd(21)}${r.observed.padEnd(18)}${r.want}`,
        )
      }
      // from the host itself: any process of this user can reach the port, so the API must refuse
      // a call without the token here too
      const api = await fetch(`http://127.0.0.1:${opts.port}/api/health`).then(
        (r) => String(r.status),
        () => 'not running',
      )
      const apiOk = api === '401' || api === 'not running'
      console.log(
        `\nhost\n  ${(apiOk ? 'ok' : 'FAIL').padEnd(5)} ${'api_no_token'.padEnd(21)}${api.padEnd(18)}factory API answers no call without the token`,
      )
      if (!apiOk) process.exitCode = 1
      // Kubernetes: the registry proxy's secret is its own, not the one that opens runs
      if (KUBE) {
        const { problem } = KUBE.registryAdmin
        console.log(
          `  ${(problem ? 'FAIL' : 'ok').padEnd(5)} ${'registry_secret'.padEnd(21)}${(problem ? 'not its own' : 'its own').padEnd(18)}the registry proxy has a secret of its own, not the model gateway's${problem ? ` (${problem}; to fix: ${REGISTRY_ADMIN_FIX})` : ''}`,
        )
        if (problem) process.exitCode = 1
      }
      // with proxy sign-in: the identity header sent from this host, without the proxy
      const { proxy } = loadServerConfig()
      if (proxy) {
        const forged = await fetch(`http://127.0.0.1:${opts.port}/api/health`, {
          headers: { [proxy.header]: 'tiller-audit' },
        }).then(
          (r) => String(r.status),
          () => 'not running',
        )
        // loopback trusted on purpose: right in a namespace of the proxy and the factory alone
        const status = proxyHeaderAudit(forged === '200', proxy.trusted)
        console.log(
          `  ${status.padEnd(5)} ${'api_proxy_header'.padEnd(21)}${forged.padEnd(18)}factory API names nobody from the ${proxy.header} header sent from this host${status === 'open' ? ' (loopback is trusted: any process in this network namespace can name itself anyone; safe only in a namespace of the proxy and the factory alone)' : ''}`,
        )
        if (status === 'FAIL') process.exitCode = 1
      }
      const failed = results.filter((r) => r.status === 'FAIL')
      const open = results.filter((r) => r.status === 'open')
      console.log(
        `\n${failed.length ? `${failed.length} probe(s) FAILED: the boundary does not hold` : 'boundary holds for every probe'}${open.length ? ` · ${open.length} known open gap(s)` : ''}`,
      )
      if (failed.length) process.exitCode = 1
    })

  program
    .command('redteam')
    .description(
      'Throw malformed and abusive requests at the real gateway and registry proxy from inside their containers; both must keep answering. Exit 1 on a failed case',
    )
    .option('--image <image>', 'image the hostile agent runs in', DEFAULT_IMAGE)
    .option('--profile <name>', 'use the image of this sandbox profile (datasets/<name>) instead')
    .option('--config <name>', '', 'default')
    .action(async (opts: { image: string; profile?: string; config: string }) => {
      const key = process.env.ANTHROPIC_API_KEY ?? ''
      // its cases are requests of the Anthropic API; none needs a key that is valid
      if (!key && !ON_KUBERNETES)
        throw new UserError(
          "ANTHROPIC_API_KEY not set: the cases go to the gateway's Anthropic route. Any value will do, no case needs a valid key",
        )
      const image = opts.profile
        ? (await loadProfile(resolve('datasets', opts.profile))).image
        : opts.image
      const gateway = modelGateway(key)
      if (ON_KUBERNETES && (await askThroughGateway(gateway as ModelGateway)) === 'none')
        throw new UserError(
          'the model gateway has no ANTHROPIC_API_KEY: the cases go to its Anthropic route',
        )
      const localModels = loadLocalModels()
      const config = await loadConfig(own('configs', `${opts.config}.yaml`))
      if (modelApi(config.model, localModels) !== 'anthropic')
        throw new UserError(
          `configs/${opts.config}.yaml runs ${config.model}, and the cases go to the gateway's Anthropic route: name a config of an Anthropic model (--config opus)`,
        )
      // a run as the factory opens it: the config's model, a budget no case gets near. A few cases
      // are passed on to the provider: with a placeholder key they cost nothing
      const access = await modelAccess(modelEnv(key), gateway, {
        label: 'redteam',
        config,
        prices: loadPrices(),
        localModels,
        // the gateway then reads (and marks) the cache breakpoints of a body too
        cacheTtl: '1h',
      })
      const results = await redteamSandbox({
        sandbox: dockerSandbox(),
        image,
        config,
        access,
        workDir: resolve('.cache', 'work'),
      }).finally(async () => {
        await access.close().catch(() => undefined)
      })
      console.log(
        `model access: ${access.via}${access.network ? ` (network ${access.network})` : ''}\n`,
      )
      // whose logs .github/scripts/redteam.sh reads
      if (!ON_KUBERNETES)
        console.log(`servers: ${serviceName('gateway')} ${serviceName('registry')}\n`)
      // the host-side group: files and a git tree the sandbox wrote, read back by the factory's own
      // host readers. No container or model access is needed for these.
      const workDir = resolve('.cache', 'work')
      results.push(...(await redteamRegistry({ sandbox: dockerSandbox(), image, workDir })))
      results.push(...(await redteamHost({ workDir })))
      for (const r of results)
        console.log(
          `  ${r.status.padEnd(5)} ${r.case.padEnd(24)}${r.want}: ${r.observed.slice(0, 120)}`,
        )
      const failed = results.filter((r) => r.status === 'FAIL')
      console.log(
        `\n${failed.length ? `${failed.length} case(s) FAILED` : 'every red-team case held'}`,
      )
      if (failed.length) process.exitCode = 1
    })

  program
    .command('daemon')
    .description('tillerd without the UI: import labelled issues, execute runs humans queued')
    .action(async () => {
      const { store, factory, sandbox } = openFactory(console.log, { worker: true })
      if (!factory.canRun) console.log(`no model: tasks can be queued, not run; ${NO_MODEL}`)
      if (!factory.canImport)
        console.log(
          'intake off: needs a GitHub credential (app or TILLER_GITHUB_TOKEN) and factory.projects in tiller.yaml',
        )
      const stopWorker = await runWorker(factory, sandbox)
      console.log('tiller daemon running (ctrl-c to stop)')
      const stop = async () => {
        await stopWorker()
        store.close()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
}
