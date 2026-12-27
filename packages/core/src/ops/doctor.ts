import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Harness } from '../config/config.js'
import type { AppAbout, AppInstallation } from '../factory/github-auth.js'
import { pendingRepoWarning } from '../factory/security.js'
import { RELEASE_REPOS } from '../sandbox/image.js'
import { type ModelApi, modelApi, modelRefusal } from '../sandbox/model-api.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { type KeyAnswer, plain } from './model-key.js'
import { listenExposure, type ProxyAuth } from './proxy-auth.js'

/**
 * `tiller doctor`: what an installation needs before its first task, each measured, none assumed.
 * No billed model call (the model key is checked by listing the models), no change outside a
 * scratch directory of the working dir.
 */
export interface DoctorCheck {
  name: string
  /** `warn` = the factory works without it, with less; `FAIL` = tasks cannot run */
  status: 'ok' | 'warn' | 'FAIL'
  detail: string
  /** what to do about it */
  fix?: string
}

export interface RepoAccess {
  /** the role the forge reports for the token allows pushing branches */
  push: boolean
  /** the repository's CI is readable; a string = why not */
  ci: true | string
  /**
   * its Dependabot alerts are readable; a string = why not; absent = not asked (the repository
   * takes no work from them)
   */
  dependabot?: true | string
  /** the same for its code scanning alerts (`security.sources: [code-scanning]`) */
  codeScanning?: true | string
  /**
   * the branch tiller.yaml `factory.repos.<repo>.base` names is on the forge; a string = why not
   * (`missing` = no such branch); absent = not asked (no `base`)
   */
  base?: true | string
  /**
   * with `security.merge: auto`: what auto-merge needs on GitHub (the repository allows it and
   * squash merges, the base branch requires status checks, the credential may enable it: for an
   * app its own Contents and Pull requests write); absent = not asked
   */
  autoMerge?: {
    branch: string
    allowed: true | string
    squash: true | string
    required: string[] | string
    may: true | string
  }
}

export interface DoctorInput {
  /** the working dir: database, artifacts, `.cache/` with repositories and workspaces */
  home: string
  sandbox: Sandbox
  /** the image a repository without one of its own runs in */
  image: string
  /** what runs the sandboxes (docker, kubernetes): `version` rejects when it does not answer */
  runtime: { name: string; version: () => Promise<string>; fix: string }
  /** how to get the sandbox image when it is missing; absent = it cannot be asked for up front */
  imageFix?: string
  /** what to do when a container does not see the working dir where the factory has it */
  sharedFix: string
  /** version of git on this machine; rejects when there is none */
  git: () => Promise<string>
  /** uid the factory runs as */
  uid: number
  /** is the model key set (a text = where it is, when not with the factory); never the value */
  modelKey: boolean | string
  /**
   * the agent config a task runs with unless it names one (configs/default.yaml): its model, or why
   * it cannot be read; absent = not checked
   */
  defaultConfig?: { model: string; harness: Harness } | { problem: string }
  /** asks the model API whether it takes the key; absent = not asked */
  askModelKey?: () => Promise<KeyAnswer>
  /** asks OpenAI whether it takes the factory's OPENAI_API_KEY; absent = there is none */
  askOpenaiKey?: () => Promise<KeyAnswer>
  /**
   * where a variable that holds a credential is set, as `put it into …` goes on; default the
   * `.env` of the working dir
   */
  secretPlace?: (variable: string) => string
  /**
   * who the factory is on GitHub: a GitHub App, a personal token, none, or why it cannot be read
   * (`fix`: what to do about it, when the reader knows)
   */
  forge?: 'app' | 'token' | { problem: string; fix?: string }
  /** with `forge: 'app'`: what GitHub says about the app and its installations */
  app?: AppProbe
  /**
   * with `forge: 'token'`: the account GitHub says the token belongs to; rejects when GitHub does
   * not answer or refuses it (an error with `status`)
   */
  tokenUser?: () => Promise<string>
  /** onboarded repositories, and what the forge token may do in one */
  repos: string[]
  /** of those, the ones with `security.sources: [dependabot]`: their alerts must be readable */
  dependabotRepos?: string[]
  /** of those, the ones with `security.sources: [code-scanning]`: their alerts must be readable */
  codeScanningRepos?: string[]
  /** of those, the ones with tiller.yaml `factory.repos.<repo>.base`, and that branch */
  bases?: Record<string, string>
  /** of those, the ones with `security.merge: auto`: what auto-merge needs must be there */
  autoMergeRepos?: string[]
  repoAccess?: (
    repo: string,
    opts: { dependabot: boolean; codeScanning?: boolean; base?: string; autoMerge?: boolean },
  ) => Promise<RepoAccess>
  /** tiller.yaml `factory.repos` entries for repositories the factory does not know yet */
  pendingRepoSettings?: string[]
  /** schema version of the database */
  schema: number
  /** free bytes on the filesystem of the working dir */
  freeBytes?: () => Promise<number>
  /** how many tasks run at once (tiller.yaml `factory.max_concurrent`) */
  maxConcurrent?: number
  /**
   * sign-in through a proxy (tiller.yaml `server.auth.proxy`), with the address `tiller ui`
   * listens on (null = it has not run here yet: its default, 127.0.0.1); absent = off
   */
  proxyAuth?: ProxyAuth & { listen: string | null }
  /**
   * where the docker daemon keeps images and containers, asked of the daemon (the factory does
   * not see that path; on Colima or Docker Desktop it is in a VM); absent = not a docker host
   */
  dockerDisk?: DockerDaemonDisk
  /** how long `docker system df` may take (it sizes every volume); default 20 s */
  systemDfTimeoutMs?: number
  /**
   * tiller.yaml `factory.local_models`, with `probe`: the body of `GET <url>/models` as asked
   * from the network the model gateway reaches it from (rejects when it does not answer);
   * absent = off. `fix`: what to do when it does not answer, where that is not a docker host's.
   */
  localModels?: { url: string; models: string[]; probe: () => Promise<string>; fix?: string }
  /**
   * Kubernetes: the factory's secret for the registry proxy as it was found (`problem`: missing,
   * or the model gateway's own), and what to do about it; absent = not a cluster
   */
  registrySecret?: { problem?: string; fix: string }
}

/**
 * The local model server answers where the gateway asks it, and serves the models tiller.yaml
 * lists as local. `GET <url>/models` of an OpenAI-compatible server: `{ data: [{ id }] }`.
 */
export async function localModelsCheck(
  l: NonNullable<DoctorInput['localModels']>,
): Promise<DoctorCheck> {
  const name = 'local models'
  if (!l.models.length)
    return {
      name,
      status: 'warn',
      detail: `factory.local_models.models is empty: nothing runs on ${l.url}`,
      fix: 'list the models tasks may run on in factory.local_models.models, or remove the section',
    }
  let body: string
  try {
    body = await l.probe()
  } catch (e) {
    return {
      name,
      status: 'FAIL',
      detail: `${l.url}/models does not answer from the gateway's network: ${message(e)}`,
      fix:
        l.fix ??
        'start the model server on an address the gateway reaches and no agent does, then run tiller audit (local-models.md#keep-the-server-out-of-the-agents-reach); or correct factory.local_models.url in tiller.yaml',
    }
  }
  let ids: string[] | undefined
  try {
    const data = (JSON.parse(body) as { data?: unknown }).data
    if (Array.isArray(data)) ids = data.map((m) => String((m as { id?: unknown } | null)?.id ?? ''))
  } catch {}
  if (!ids)
    return {
      name,
      status: 'FAIL',
      detail: `${l.url}/models answers, and not with an OpenAI-compatible model list`,
      fix: 'factory.local_models.url is the base of the OpenAI-compatible API, e.g. http://host.docker.internal:11434/v1 for Ollama',
    }
  const served = `${l.url} serves ${ids.length} model${ids.length === 1 ? '' : 's'}`
  const missing = l.models.filter((m) => !ids.includes(m))
  if (missing.length)
    return {
      name,
      status: 'warn',
      detail: `${served}, not ${missing.join(', ')}: a run on ${missing.length === 1 ? 'it' : 'them'} fails`,
      fix: `load ${missing.length === 1 ? 'it' : 'them'} on the server (ollama pull ${missing[0]}), or remove ${missing.length === 1 ? 'it' : 'them'} from factory.local_models.models`,
    }
  return {
    name,
    status: 'ok',
    detail: `${served}${l.models.length ? `; ${l.models.join(', ')} among them` : ''}`,
  }
}

/**
 * The header naming the person is believed from `trusted` addresses only. What matters is who can
 * reach the factory's port from such an address without passing the proxy.
 */
export function proxyAuthCheck(p: ProxyAuth & { listen: string | null }): DoctorCheck {
  const { status, detail } = listenExposure(p.listen, p.trusted)
  return {
    name: 'proxy sign-in',
    status,
    detail: `${p.header} from ${p.trusted.join(', ')}; ${detail}`,
    ...(status === 'warn'
      ? {
          fix:
            p.listen === null
              ? 'start tiller ui, then run tiller doctor again'
              : "the factory's port must be reachable through the proxy only: trust the proxy's own address rather than a range, listen where only the proxy reaches (--host), or let a network policy admit the proxy alone (operations.md#sign-in-through-a-proxy)",
        }
      : {}),
  }
}

/** A GitHub App as `tiller doctor` asks GitHub about it, with the app's own JWT. */
export interface AppProbe {
  /** TILLER_GITHUB_APP_ID */
  id: string
  /** GET /app; rejects when GitHub does not answer or refuses the JWT (an error with `status`) */
  about: () => Promise<AppAbout>
  /** the installation covering a repository; null = not installed there */
  installation: (repo: string) => Promise<AppInstallation | null>
}

/**
 * What an app's installation must have accepted, by GitHub's name of the permission: `need` =
 * tasks cannot run without it, `want` = the factory works with less.
 */
const APP_PERMISSIONS: {
  key: string
  label: string
  level: 'read' | 'write'
  need: boolean
  without: string
}[] = [
  {
    key: 'contents',
    label: 'Contents: write',
    level: 'write',
    need: true,
    without: 'no clone of a private repository, no task branch',
  },
  {
    key: 'pull_requests',
    label: 'Pull requests: write',
    level: 'write',
    need: true,
    without: 'no pull request, no answer to its comments',
  },
  { key: 'issues', label: 'Issues: read', level: 'read', need: false, without: 'no issue intake' },
  {
    key: 'checks',
    label: 'Checks: read',
    level: 'read',
    need: false,
    without: 'check runs (GitHub Actions) of its pull requests unseen',
  },
  {
    key: 'statuses',
    label: 'Commit statuses: read',
    level: 'read',
    need: false,
    without: 'commit statuses of its pull requests unseen',
  },
  {
    key: 'actions',
    label: 'Actions: read',
    level: 'read',
    need: false,
    without: 'no logs of failing CI jobs',
  },
]

const grants = (have: string | undefined, level: 'read' | 'write') =>
  have === 'write' || have === 'admin' || (level === 'read' && have === 'read')

const appSettings = (app?: AppAbout) =>
  `the app's settings (${
    app?.owner
      ? `https://github.com/${app.organization ? `organizations/${app.owner}/` : ''}settings/apps/${app.slug}/permissions`
      : 'Settings → Developer settings → GitHub Apps → the app → Permissions & events'
  }: Repository permissions)`

const ACCEPT =
  'then accept them on the installation (Settings → GitHub Apps → Configure on the account it is installed on → Review request → Accept new permissions); a factory that runs picks them up within an hour, at once after a restart'

/** `give the app …`: in its settings, then on the installation */
const grantFix = (labels: string[], app?: AppAbout) =>
  `give the app ${labels.join(', ')} in ${appSettings(app)}, ${ACCEPT}`

/** What a call the app made with its JWT failing means, and what to do next. */
function appFailure(e: unknown, id: string): { detail: string; fix: string } {
  const status = (e as { status?: unknown })?.status
  const why = message(e)
  if (status === 401)
    return {
      detail: `GitHub refuses the app's key (401): the key does not belong to App ID ${id}, it was deleted, or this host's clock is off`,
      fix: `TILLER_GITHUB_APP_ID must be the App ID of the app whose private key TILLER_GITHUB_APP_KEY_FILE is (the app's settings → General → About); if it is, generate a new private key there, or set this host's clock right (the key signs tokens valid for 10 minutes)`,
    }
  if (status === 404)
    return {
      detail: `GitHub knows no app with ID ${id}`,
      fix: "set TILLER_GITHUB_APP_ID to the App ID in the app's settings (General → About)",
    }
  if (status === 403 || status === 429)
    return {
      detail: `GitHub refuses the app's calls (${status}): ${why}`,
      fix: 'if the message says rate limit, wait for the hour to turn and run tiller doctor again; otherwise the app may be blocked by its owner: open its settings on GitHub',
    }
  return githubDown(e)
}

/** GitHub answered with an error of its own, or not at all: whatever the credential is. */
function githubDown(e: unknown): { detail: string; fix: string } {
  const status = (e as { status?: unknown })?.status
  const why = message(e)
  if (typeof status === 'number')
    return {
      detail: `GitHub answered ${status}: ${why}`,
      fix: 'run tiller doctor again in a few minutes; when it persists, see https://www.githubstatus.com',
    }
  // fetch says `fetch failed`; why is in its cause (ENOTFOUND, ECONNREFUSED, a certificate)
  const cause = (e as { cause?: unknown })?.cause
  return {
    detail: `api.github.com does not answer: ${why}${cause ? ` (${message(cause)})` : ''}`,
    fix: "let tiller reach https://api.github.com: the host's DNS, firewall or proxy (HTTPS_PROXY), on Kubernetes the egress of tiller's pod",
  }
}

/**
 * One repository through the app's eyes: installed, not suspended, with the permissions a task
 * needs. Returns the check when it fails (the repository's access is then not asked), and the
 * permissions the factory could use and lacks otherwise.
 */
async function appRepoCheck(
  app: AppProbe,
  about: AppAbout | undefined,
  repo: string,
): Promise<{ failed: DoctorCheck } | { lacking: typeof APP_PERMISSIONS }> {
  const name = `repo ${repo}`
  const slug = about?.slug
  let inst: AppInstallation | null
  try {
    inst = await app.installation(repo)
  } catch (e) {
    const f = appFailure(e, app.id)
    return {
      failed: {
        name,
        status: 'FAIL',
        detail: `the app's installation on it cannot be read: ${f.detail}`,
        fix: f.fix,
      },
    }
  }
  if (!inst)
    return {
      failed: {
        name,
        status: 'FAIL',
        detail: `the app${slug ? ` ${slug}` : ''} is not installed on it (or the repository does not exist)`,
        fix: `install the app on ${repo}${slug ? `: https://github.com/apps/${slug}/installations/new` : " (the app's public page → Install)"}; where it is installed on selected repositories of ${repo.split('/')[0]}, add ${repo} under Configure → Repository access`,
      },
    }
  if (inst.suspended)
    return {
      failed: {
        name,
        status: 'FAIL',
        detail: `the app's installation ${inst.id} that covers it is suspended: GitHub gives it no token`,
        fix: `unsuspend it: Settings → GitHub Apps → Configure on ${repo.split('/')[0]} → Unsuspend`,
      },
    }
  const missing = APP_PERMISSIONS.filter((p) => !grants(inst.permissions[p.key], p.level))
  const needed = missing.filter((p) => p.need)
  if (needed.length)
    return {
      failed: {
        name,
        status: 'FAIL',
        detail: `the app lacks ${needed.map((p) => p.label).join(', ')}: ${needed.map((p) => p.without).join('; ')}`,
        fix: grantFix(
          needed.map((p) => p.label),
          about,
        ),
      },
    }
  return { lacking: missing }
}

/**
 * The questions the docker daemon is asked about its own disk, each on its own: one that fails
 * or stalls takes nothing away from what the others answer.
 */
export interface DockerDaemonDisk {
  /** `docker info` DockerRootDir */
  root: () => Promise<string>
  /** `docker system df --format '{{json .}}'` */
  systemDf: () => Promise<string>
  /** codetiller images of releases older than the one before this one (`olderImages`) */
  older: () => Promise<DockerDisk['olderImages']>
}

/** What the docker daemon says about its own disk. */
export interface DockerDisk {
  /** `docker system df`: what `docker ... prune` could take back, by kind, largest first */
  reclaimable: { type: string; bytes: number }[]
  /** codetiller images of releases older than the one before this one, and their sizes */
  olderImages: { ref: string; bytes: number }[]
}

/** uid of the user every sandbox container runs as (`node` in the base image) */
export const SANDBOX_UID = 1000
const GB = 1024 ** 3
const MIN_FREE_GB = 10
/**
 * Below this, docker's disk is short: a release's images are ~3 GB, a task's dependency volume
 * and container write layer a few more, and an agent that hits ENOSPC fails as `agent error`.
 */
export const MIN_DOCKER_FREE_GB = 15

/** GitHub's answer as our errors carry it: the call, the status, and a JSON body of several lines */
const GITHUB_ANSWER = /^(GitHub[^\n{]*: \d{3}) \{[\s\S]*?"message"\s*:\s*"((?:[^"\\]|\\.)*)"/

/** an error in one line: what GitHub said, else its last line, where git and docker say why */
const message = (e: unknown) => {
  const text = (e instanceof Error ? e.message : String(e)).trim()
  const answer = GITHUB_ANSWER.exec(text)
  if (answer) return `${answer[1]} ${answer[2]}`.slice(0, 300)
  return text.split('\n').pop()?.slice(0, 300) ?? ''
}

/**
 * The first 12 digits of an image's digest, as docker shows an id: `sha256:<hex>` on a docker
 * host, `<registry>/<name>@sha256:<hex>` on a cluster, with `docker-pullable://` before it under
 * the docker runtime.
 */
export const shortImageId = (id: string) => /sha256:([0-9a-f]{1,12})/.exec(id)?.[1] ?? id

/**
 * A workspace is a directory of the factory, mounted into containers by its path. That holds
 * only when the docker daemon sees the same directory under the same path (not so when the
 * factory runs in a container that mounts it elsewhere) and when the container's user may write
 * what the factory made, and the factory may remove what the container wrote.
 */
async function workspaceCheck(input: DoctorInput): Promise<DoctorCheck> {
  const name = 'workspaces'
  const work = join(input.home, '.cache', 'work')
  let dir: string
  try {
    await mkdir(work, { recursive: true })
    dir = await mkdtemp(join(work, 'doctor-'))
  } catch (e) {
    return {
      name,
      status: 'FAIL',
      detail: `${input.home} is not writable: ${message(e)}`,
      fix: `give ${input.home} to uid ${input.uid}, the user tiller runs as`,
    }
  }
  const nonce = randomBytes(8).toString('hex')
  try {
    await writeFile(join(dir, 'from-factory'), nonce)
    const res = await input.sandbox.exec({
      image: input.image,
      cmd: [
        'sh',
        '-c',
        'printf "seen=%s\\n" "$(cat /probe/from-factory 2>/dev/null)"; mkdir /probe/made 2>/dev/null && printf %s "$1" > /probe/made/from-container && echo written=yes || echo written=no',
        'probe',
        nonce,
      ],
      mounts: [{ host: dir, container: '/probe' }],
      network: 'none',
      limits: { timeout_s: 60 },
    })
    const out = res.stdout
    if (res.exitCode === null || !out.includes('seen='))
      return {
        name,
        status: 'FAIL',
        detail: `a container could not be started on ${dir}: ${message(res.stderr) || `exit ${res.exitCode}`}`,
      }
    if (!out.includes(`seen=${nonce}`))
      return {
        name,
        status: 'FAIL',
        detail: `a container does not see ${input.home} as tiller sees it: a workspace mounted into it would be empty`,
        fix: input.sharedFix,
      }
    if (!out.includes('written=yes'))
      return {
        name,
        status: 'FAIL',
        detail: `containers run as uid ${SANDBOX_UID} and cannot write into a workspace tiller (uid ${input.uid}) made`,
        fix: `run tiller as uid ${SANDBOX_UID} and give it ${input.home} (chown -R ${SANDBOX_UID}:${SANDBOX_UID})`,
      }
    const back = await readFile(join(dir, 'made', 'from-container'), 'utf8').catch(() => '')
    if (back !== nonce)
      return {
        name,
        status: 'FAIL',
        detail: 'tiller cannot read what a container wrote into a workspace',
        fix: `run tiller as uid ${SANDBOX_UID}`,
      }
    try {
      await rm(join(dir, 'made'), { recursive: true })
    } catch (e) {
      return {
        name,
        status: 'FAIL',
        detail: `tiller cannot remove what a container wrote into a workspace: ${message(e)}`,
        fix: `run tiller as uid ${SANDBOX_UID}`,
      }
    }
    return {
      name,
      status: 'ok',
      detail: `${input.home}: the same files for tiller and a container, written by both`,
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`

const SYSTEM_DF_TIMEOUT_MS = 20_000

/** `p`, or a rejection naming `what` once `ms` have passed */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** a container that cannot start on a full disk says so; that is a measurement too */
const NO_SPACE = /no space left on device/i

type Free = { free: number } | { full: string } | { problem: string }

/**
 * Free bytes of docker's disk: a container's root filesystem is an overlay on it, so `df /` in
 * one reports that disk, wherever the daemon runs (a Colima or Docker Desktop VM included).
 */
async function dockerFree(input: DoctorInput): Promise<Free> {
  let why: string
  try {
    const res = await input.sandbox.exec({
      image: input.image,
      cmd: ['df', '-Pk', '/'],
      network: 'none',
      limits: { timeout_s: 60 },
    })
    const measured = res.exitCode === 0 ? parseDf(res.stdout) : null
    if (measured) return { free: measured.free }
    why = res.stderr.trim() || `df: exit ${res.exitCode}`
  } catch (e) {
    why = e instanceof Error ? e.message : String(e)
  }
  const line = why.split('\n').find((l) => NO_SPACE.test(l))
  return line ? { full: line.trim().slice(0, 300) } : { problem: message(why) }
}

/**
 * Free space where docker keeps images and containers, and what could be taken back. What the
 * daemon knows is reported even when the measurement fails: on a full disk the measuring
 * container may not start, and that is when the reclaimable sizes matter.
 */
async function dockerDiskCheck(input: DoctorInput, daemon: DockerDaemonDisk): Promise<DoctorCheck> {
  const name = 'docker disk'
  const timeout = input.systemDfTimeoutMs ?? SYSTEM_DF_TIMEOUT_MS
  const [root, df, olderImages, free] = await Promise.all([
    daemon.root().then(
      (r) => r.trim() || "docker's root dir",
      () => "docker's root dir",
    ),
    within(daemon.systemDf(), timeout, 'docker system df').then(
      (out) => ({ reclaimable: parseSystemDf(out) }),
      (e: unknown) => ({ problem: message(e) }),
    ),
    daemon.older().catch(() => [] as DockerDisk['olderImages']),
    dockerFree(input),
  ])
  const where = `${root} (docker's images, containers and volumes)`
  const low = 'full' in free || ('free' in free && free.free < MIN_DOCKER_FREE_GB * GB)
  const measured = 'free' in free
  const reclaim = 'reclaimable' in df ? df.reclaimable.filter((r) => r.bytes >= 0.1 * GB) : []
  const older = olderImages.reduce((n, i) => n + i.bytes, 0)
  const olderText = `${olderImages.length} image${olderImages.length === 1 ? '' : 's'} of older tiller releases (${gb(older)})`
  // docker's "Images" counts every image no container uses: the older releases are part of it
  const parts = reclaim.map((r) =>
    r.type === 'Images' && olderImages.length
      ? `images ${gb(r.bytes)}, of which ${olderText}`
      : `${r.type.toLowerCase()} ${gb(r.bytes)}`,
  )
  if (olderImages.length && !reclaim.some((r) => r.type === 'Images')) parts.unshift(olderText)

  const head =
    'free' in free
      ? `${gb(free.free)} free in ${where}`
      : 'full' in free
        ? `no space left in ${where}: a container could not start (${free.full})`
        : `free space in ${where} not measured: ${free.problem}`
  const notes = [
    ...('free' in free && low
      ? [`under ${MIN_DOCKER_FREE_GB} GB, agents fail when it runs out`]
      : []),
    ...('problem' in df ? [`reclaimable space not measured: ${df.problem}`] : []),
    // what can be taken back matters when the disk is short or its free space is unknown
    ...((low || !measured) && parts.length ? [`reclaimable: ${parts.join(', ')}`] : []),
  ]
  const detail = `${head}${notes.length ? `${'free' in free ? ': ' : '; '}${notes.join('; ')}` : ''}`
  if (!low && measured && !('problem' in df)) return { name, status: 'ok', detail }

  const unusedImages = reclaim.find((r) => r.type === 'Images')
  const fixes = [
    ...(olderImages.length
      ? [
          `run deploy/install.sh again: it removes the ${olderText}, keeping the release before this one (or docker image rm ${olderImages.map((i) => i.ref).join(' ')})`,
        ]
      : []),
    ...(reclaim.some((r) => r.type === 'Build Cache') ? ['docker builder prune'] : []),
    ...(reclaim.some((r) => r.type === 'Containers') ? ['docker container prune'] : []),
    // the broad option last, with what it costs
    ...(unusedImages && unusedImages.bytes > older + 0.1 * GB
      ? [
          'docker image prune -a frees the rest, but removes every image no container uses: the sandbox image too while no task runs (tiller setup pulls it again)',
        ]
      : []),
  ]
  const fix =
    (low || !measured) && fixes.length
      ? `free space: ${fixes.join('; ')}`
      : low && !('problem' in df)
        ? `nothing of docker's to reclaim: give the docker host (its VM on Colima or Docker Desktop) a larger disk`
        : 'problem' in df
          ? 'run docker system df on the docker host to see what can be reclaimed'
          : undefined
  return { name, status: 'warn', detail, ...(fix ? { fix } : {}) }
}

/** `df -Pk` output: free and total bytes of the one filesystem asked for; null when unreadable */
export function parseDf(out: string): { free: number; total: number } | null {
  const line = out.trim().split('\n').at(-1)?.trim().split(/\s+/) ?? []
  const total = Number(line[1])
  const free = Number(line[3])
  if (line.length < 6 || !Number.isFinite(total) || !Number.isFinite(free)) return null
  return { free: free * 1024, total: total * 1024 }
}

const UNITS: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }

/** a size as docker prints it (`2.3GB`, `512.4MB`, `0B`, `1.2kB (40%)`); NaN when it is none */
export function parseDockerSize(text: string): number {
  const m = /^\s*([\d.]+)\s*([kKMGT]?B)/.exec(text)
  return m ? Number(m[1]) * (UNITS[(m[2] ?? '').toUpperCase()] ?? Number.NaN) : Number.NaN
}

/** `docker system df --format '{{json .}}'`: reclaimable bytes by kind, largest first */
export function parseSystemDf(out: string): DockerDisk['reclaimable'] {
  return out
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => JSON.parse(l) as { Type?: string; Reclaimable?: string })
    .map((r) => ({ type: r.Type ?? '?', bytes: parseDockerSize(r.Reclaimable ?? '') }))
    .filter((r) => Number.isFinite(r.bytes) && r.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
}

const release = (tag: string) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
const before = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0]
    if (x !== y) return x < y
  }
  return false
}

/**
 * `docker image ls --format '{{json .}}'`: the codetiller images of releases older than the one
 * before `version`. The current release and the one before it (a rollback needs no pull) stay,
 * as do newer ones and tags that are not a release; deploy/install.sh removes the same ones.
 */
export function olderImages(
  out: string,
  version: string | undefined,
  repos: readonly string[] = RELEASE_REPOS,
): DockerDisk['olderImages'] {
  const current = version ? release(version) : null
  if (!current) return []
  const images = out
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => JSON.parse(l) as { Repository?: string; Tag?: string; Size?: string })
    .flatMap((i) => {
      const v = release(i.Tag ?? '')
      return v && repos.includes(i.Repository ?? '')
        ? [
            {
              repo: i.Repository as string,
              tag: i.Tag as string,
              v,
              bytes: parseDockerSize(i.Size ?? ''),
            },
          ]
        : []
    })
  return repos.flatMap((repo) => {
    const mine = images.filter((i) => i.repo === repo && before(i.v, current))
    const kept = mine.reduce<(typeof mine)[number] | undefined>(
      (best, i) => (!best || before(best.v, i.v) ? i : best),
      undefined,
    )
    return mine
      .filter((i) => i !== kept)
      .sort((a, b) => (before(a.v, b.v) ? -1 : 1))
      .map((i) => ({ ref: `${repo}:${i.tag}`, bytes: Number.isFinite(i.bytes) ? i.bytes : 0 }))
  })
}

export async function doctor(input: DoctorInput): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const add = (c: DoctorCheck) => checks.push(c)
  const place = input.secretPlace ?? (() => join(input.home, '.env'))

  const daemon = await input.runtime.version().then(
    (v) => ({ ok: true, text: v.trim() }),
    (e) => ({ ok: false, text: message(e) }),
  )
  add(
    daemon.ok
      ? { name: input.runtime.name, status: 'ok', detail: daemon.text }
      : {
          name: input.runtime.name,
          status: 'FAIL',
          detail: `${input.runtime.name} does not answer: ${daemon.text}`,
          fix: input.runtime.fix,
        },
  )

  add(
    await input.git().then(
      (v): DoctorCheck => ({ name: 'git', status: 'ok', detail: v.trim() }),
      (e): DoctorCheck => ({
        name: 'git',
        status: 'FAIL',
        detail: `git does not run: ${message(e)}`,
        fix: 'install git',
      }),
    ),
  )

  // where the image can be asked for, a missing one is said plainly; elsewhere the probe pod says it
  const image = daemon.ok && input.imageFix ? await input.sandbox.imageId?.(input.image) : undefined
  const missing = image === null ? input.sandbox.imageProblem?.(input.image) : undefined
  if (daemon.ok && input.imageFix)
    add(
      image
        ? { name: 'sandbox image', status: 'ok', detail: `${input.image} (${shortImageId(image)})` }
        : {
            name: 'sandbox image',
            status: 'FAIL',
            detail: missing?.detail ?? `${input.image} is not on this ${input.runtime.name} host`,
            fix: missing?.fix ?? input.imageFix,
          },
    )
  if (daemon.ok && (image || !input.imageFix)) add(await workspaceCheck(input))
  if (daemon.ok && image && input.dockerDisk) add(await dockerDiskCheck(input, input.dockerDisk))

  add({ name: 'database', status: 'ok', detail: `schema version ${input.schema}` })

  if (input.freeBytes) {
    const free = await input.freeBytes().catch(() => null)
    if (free !== null)
      add({
        name: 'disk',
        status: free < MIN_FREE_GB * GB ? 'warn' : 'ok',
        detail: `${(free / GB).toFixed(1)} GB free in ${input.home}${free < MIN_FREE_GB * GB ? `: repositories, workspaces and transcripts live here (under ${MIN_FREE_GB} GB)` : ''}`,
      })
  }

  if (input.maxConcurrent !== undefined)
    add({
      name: 'concurrency',
      status: 'ok',
      detail: `at most ${input.maxConcurrent} task${input.maxConcurrent === 1 ? '' : 's'} at once (factory.max_concurrent)`,
    })

  if (input.proxyAuth) add(proxyAuthCheck(input.proxyAuth))

  const key = await modelKeyChecks(input, place)
  for (const c of key.checks) add(c)
  const standard = defaultConfigCheck(input, key.served)
  if (standard) add(standard)
  if (input.localModels) add(await localModelsCheck(input.localModels))
  if (input.registrySecret)
    add(
      input.registrySecret.problem
        ? {
            name: 'registry secret',
            status: 'warn',
            detail: input.registrySecret.problem,
            fix: input.registrySecret.fix,
          }
        : {
            name: 'registry secret',
            status: 'ok',
            detail: "the registry proxy has a secret of its own, not the model gateway's",
          },
    )
  const forge = input.forge
  // the app as GitHub knows it: its slug names the pages to install and configure it on
  let about: AppAbout | undefined
  // GitHub takes the credential: without that every repository would fail for the same reason
  let forgeUp = true
  async function appCheck(app: AppProbe | undefined): Promise<DoctorCheck> {
    const name = 'forge'
    if (!app)
      return {
        name,
        status: 'ok',
        detail: 'GitHub App (TILLER_GITHUB_APP_ID): a token per repository',
      }
    try {
      about = await app.about()
      return {
        name,
        status: 'ok',
        detail: `GitHub App ${about.slug} (App ID ${app.id}${about.owner ? ` of ${about.owner}` : ''}): key accepted, a token per repository`,
      }
    } catch (e) {
      forgeUp = false
      const f = appFailure(e, app.id)
      return {
        name,
        status: 'FAIL',
        detail: `GitHub App ${app.id}: ${f.detail}${input.repos.length ? '; repositories not checked' : ''}`,
        fix: f.fix,
      }
    }
  }
  async function tokenCheck(whoami: DoctorInput['tokenUser']): Promise<DoctorCheck> {
    const name = 'forge'
    if (!whoami) return { name, status: 'ok', detail: 'personal token (TILLER_GITHUB_TOKEN)' }
    try {
      const login = await whoami()
      return { name, status: 'ok', detail: `personal token of ${login} (TILLER_GITHUB_TOKEN)` }
    } catch (e) {
      const status = (e as { status?: unknown })?.status
      // a token that is no person's (an installation token) may not ask who it is, and still works
      if (status === 403 || status === 429)
        return {
          name,
          status: 'warn',
          detail: `personal token (TILLER_GITHUB_TOKEN); GitHub does not say whose it is: ${message(e)}`,
          fix: 'if the message says rate limit, wait for the hour to turn and run tiller doctor again; otherwise the lines of the repositories say whether the token works',
        }
      forgeUp = false
      const f = status === 401 ? tokenRefused(place) : githubDown(e)
      return {
        name,
        status: 'FAIL',
        detail: `${f.detail}${input.repos.length ? '; repositories not checked' : ''}`,
        fix: f.fix,
      }
    }
  }
  add(
    forge === 'app'
      ? await appCheck(input.app)
      : forge === 'token'
        ? await tokenCheck(input.tokenUser)
        : forge
          ? {
              name: 'forge',
              status: 'FAIL',
              detail: forge.problem,
              fix:
                forge.fix ??
                `check TILLER_GITHUB_APP_ID and TILLER_GITHUB_APP_KEY_FILE in ${place('TILLER_GITHUB_APP_ID')}`,
            }
          : {
              name: 'forge',
              status: 'warn',
              detail:
                'no GitHub credential: no private repositories, no pushes, no pull requests, no issue intake',
              fix: `set up a GitHub App or put TILLER_GITHUB_TOKEN into ${place('TILLER_GITHUB_TOKEN')}`,
            },
  )
  for (const repo of input.pendingRepoSettings ?? [])
    add({
      name: `factory.repos ${repo}`,
      status: 'warn',
      detail: pendingRepoWarning(repo),
      fix: `tiller repo add ${repo}, or remove the entry from tiller.yaml if it is a typo`,
    })
  if ((forge === 'app' || forge === 'token') && input.repoAccess && forgeUp)
    for (const repo of input.repos) {
      const name = `repo ${repo}`
      const dependabot = input.dependabotRepos?.includes(repo) ?? false
      const codeScanning = input.codeScanningRepos?.includes(repo) ?? false
      // an app: installed there, with what a task needs, before anything is asked with its token
      const viaApp =
        forge === 'app' && input.app ? await appRepoCheck(input.app, about, repo) : undefined
      if (viaApp && 'failed' in viaApp) {
        add(viaApp.failed)
        continue
      }
      const lacking = viaApp?.lacking ?? []
      const base = input.bases?.[repo]
      const autoMerge = input.autoMergeRepos?.includes(repo) ?? false
      const asked = {
        dependabot,
        ...(codeScanning ? { codeScanning } : {}),
        ...(base ? { base } : {}),
        ...(autoMerge ? { autoMerge } : {}),
      }
      const access = await input.repoAccess(repo, asked).catch((e: unknown) => {
        if (forge === 'token' && (e as { status?: unknown })?.status === 401) {
          add({ name, status: 'FAIL', ...tokenRefused(place) })
          return undefined
        }
        add({
          name,
          status: 'FAIL',
          detail: `the ${forge === 'app' ? "app's token" : 'token'} does not reach it: ${message(e)}`,
          fix:
            forge === 'app'
              ? `install the app on this repository${about ? ` (https://github.com/apps/${about.slug}/installations/new)` : ''}; if it is installed, run tiller doctor again: a token can fail for a moment after the installation changed`
              : 'add the repository to what the token may access (a fine-grained token: its Repository access; a classic token: the repo scope and, for an organization, SSO authorization), or check that owner/name is spelled right',
        })
        return undefined
      })
      if (!access) continue
      add(
        !access.push
          ? {
              name,
              status: 'FAIL',
              detail: 'readable, and the credential may not push: no branch, no pull request',
              fix:
                forge === 'app'
                  ? 'give the app Contents: write and Pull requests: write'
                  : 'give the token Contents: write and Pull requests: write on this repository',
            }
          : lacking.length
            ? {
                name,
                status: 'warn',
                detail: `installed, may push; the app lacks ${lacking.map((p) => p.label).join(', ')}: ${lacking.map((p) => p.without).join('; ')}`,
                fix: grantFix(
                  lacking.map((p) => p.label),
                  about,
                ),
              }
            : access.ci === true
              ? {
                  name,
                  status: 'ok',
                  detail: viaApp
                    ? 'installed, with every permission a task uses; CI readable'
                    : 'readable, role allows a push, CI readable',
                }
              : {
                  name,
                  status: 'warn',
                  detail: `readable, role allows a push; CI is not readable (${access.ci}): the factory will not see failed checks on its pull requests`,
                  fix:
                    forge === 'app'
                      ? grantFix(['Checks: read', 'Commit statuses: read', 'Actions: read'], about)
                      : 'give the token Checks, Commit statuses and Actions: read',
                },
      )
      // asked only where tiller.yaml factory.repos.<repo> has a base: tasks start from that
      // branch and their pull requests target it, so without it no task can be created
      if (base)
        add(
          access.base === true
            ? { name: `base ${repo}`, status: 'ok', detail: `branch ${base} exists` }
            : {
                name: `base ${repo}`,
                status: 'FAIL',
                detail:
                  access.base === 'missing'
                    ? `tiller.yaml factory.repos.${repo}.base is ${base}, and the repository has no branch ${base}: no task can start from it, no pull request can target it`
                    : `tiller.yaml factory.repos.${repo}.base is ${base}, and the branch could not be read (${access.base ?? 'not checked'})`,
                fix: `create the branch ${base} in ${repo}, or correct or remove factory.repos.${repo}.base in tiller.yaml`,
              },
        )
      // asked only where tiller.yaml factory.repos.<repo>.security.merge is auto
      if (autoMerge) add(autoMergeCheck(repo, access.autoMerge, forge, about))
      // asked only where tiller.yaml factory.repos.<repo>.security.sources has dependabot
      if (dependabot)
        add(
          access.dependabot === true
            ? { name: `dependabot ${repo}`, status: 'ok', detail: 'alerts readable' }
            : {
                name: `dependabot ${repo}`,
                status: 'warn',
                detail: `security.sources has dependabot, and the alerts are not readable (${access.dependabot ?? 'not checked'}): no task comes from them`,
                fix:
                  forge === 'app'
                    ? grantFix(['Dependabot alerts: read'], about)
                    : 'give the token Dependabot alerts: read on this repository',
              },
        )
      // asked only where tiller.yaml factory.repos.<repo>.security.sources has code-scanning
      if (codeScanning)
        add(
          access.codeScanning === true
            ? { name: `code-scanning ${repo}`, status: 'ok', detail: 'alerts readable' }
            : {
                name: `code-scanning ${repo}`,
                status: 'warn',
                detail: `security.sources has code-scanning, and the alerts are not readable (${access.codeScanning ?? 'not checked'}): no task comes from them`,
                fix:
                  forge === 'app'
                    ? grantFix(['Code scanning alerts: read'], about)
                    : 'give the token Code scanning alerts: read on this repository (a 404: code scanning is not set up there)',
              },
        )
    }
  return checks
}

/** GitHub answered 401 to the personal token: it is no token of anyone, whatever it may access */
const tokenRefused = (place: (variable: string) => string) => ({
  detail:
    'GitHub refuses the personal token (401): TILLER_GITHUB_TOKEN is invalid, expired or revoked',
  fix: `make a new token on GitHub (Settings → Developer settings → Personal access tokens) and put it into ${place('TILLER_GITHUB_TOKEN')}`,
})

const asked = (ask: (() => Promise<KeyAnswer>) | undefined) =>
  ask?.().catch((e: unknown): KeyAnswer => ({ unknown: plain(message(e), 300) }))

/** The OpenAI key, where there is one: an installation without it is asked for nothing. */
function openaiKeyCheck(
  answer: KeyAnswer | undefined,
  place: (variable: string) => string,
): DoctorCheck | undefined {
  const name = 'openai key'
  if (!answer || answer === 'none') return undefined
  if (answer === 'accepted') return { name, status: 'ok', detail: 'OpenAI accepts OPENAI_API_KEY' }
  if (answer === 'refused')
    return {
      name,
      status: 'FAIL',
      detail:
        'OpenAI refuses OPENAI_API_KEY (401): it is invalid, expired or revoked; every run on an OpenAI model fails',
      fix: `put a valid key into ${place('OPENAI_API_KEY')}, or remove it when no task runs on an OpenAI model`,
    }
  return {
    name,
    status: 'warn',
    detail: `whether OpenAI accepts OPENAI_API_KEY is not known: ${answer.unknown}`,
    fix: 'run tiller doctor again; when it persists, let the factory (on Kubernetes the gateway) reach https://api.openai.com: DNS, firewall, proxy. A restricted key needs read access to Models',
  }
}

/** The model keys are there, and the model APIs take them; `served`: the APIs a run can use. */
async function modelKeyChecks(
  input: DoctorInput,
  place: (variable: string) => string,
): Promise<{ checks: DoctorCheck[]; served: ModelApi[] }> {
  const [answer, openai] = await Promise.all([
    input.modelKey ? asked(input.askModelKey) : ('none' as const),
    asked(input.askOpenaiKey),
  ])
  const hasOpenai = openai !== undefined && openai !== 'none'
  const second = openaiKeyCheck(openai, place)
  return {
    checks: [modelKeyAnswer(input, place, answer, hasOpenai), ...(second ? [second] : [])],
    served: [
      ...(answer === 'none' ? [] : (['anthropic'] as const)),
      ...(hasOpenai ? (['openai'] as const) : []),
      ...(input.localModels?.models.length ? (['local'] as const) : []),
    ],
  }
}

function modelKeyAnswer(
  input: DoctorInput,
  place: (variable: string) => string,
  answer: KeyAnswer | undefined,
  openai: boolean,
): DoctorCheck {
  const name = 'model key'
  // other models are enough: an installation without an Anthropic key is a complete one
  const others = [
    ...(openai ? ['OpenAI models'] : []),
    ...(input.localModels?.models.length ? ['local models'] : []),
  ].join(' and ')
  if (answer === 'none')
    return others
      ? {
          name,
          status: 'ok',
          detail: `ANTHROPIC_API_KEY is not set: tasks run on ${others} only`,
        }
      : {
          name,
          status: 'FAIL',
          detail:
            'ANTHROPIC_API_KEY is not set, nor is OPENAI_API_KEY, and there are no local models: tasks can be queued, not run',
          fix: `put it into ${place('ANTHROPIC_API_KEY')}, or set factory.local_models in tiller.yaml`,
        }
  const set = typeof input.modelKey === 'string' ? input.modelKey : 'ANTHROPIC_API_KEY is set'
  if (!answer) return { name, status: 'ok', detail: set }
  if (answer === 'accepted')
    return { name, status: 'ok', detail: `${set}; the model API accepts it` }
  if (answer === 'refused')
    return {
      name,
      status: others ? 'warn' : 'FAIL',
      detail: `the model API refuses the key (401): it is invalid, expired or revoked; ${others ? `only runs on ${others} work` : 'every run fails'} (${set})`,
      fix: `put a valid key into ${place('ANTHROPIC_API_KEY')}${others ? `, or remove it when tasks run on ${others} only` : ''}`,
    }
  return {
    name,
    status: 'warn',
    detail: `${set}; whether the model API accepts it is not known: ${answer.unknown}`,
    fix: 'run tiller doctor again; when it persists, let the factory (on Kubernetes the gateway) reach https://api.anthropic.com: DNS, firewall, proxy',
  }
}

/**
 * A task that names no agent config must not land on a model without a key: the shipped `default`
 * is an Anthropic one. Said here, not at the first task.
 */
function defaultConfigCheck(
  { defaultConfig: c, localModels: local }: DoctorInput,
  served: ModelApi[],
): DoctorCheck | undefined {
  const name = 'default config'
  if (!c) return undefined
  if ('problem' in c)
    return {
      name,
      status: 'FAIL',
      detail: `configs/default.yaml cannot be read: ${plain(c.problem, 300)}`,
      fix: 'correct configs/default.yaml in the working directory, or remove it to use the shipped one',
    }
  const refused = modelRefusal(c.model, c.harness, local)
  if (refused)
    return {
      name,
      status: 'FAIL',
      detail: `configs/default.yaml: ${refused}`,
      fix: 'set harness: opencode in configs/default.yaml',
    }
  // with no model at all the model key check says so
  if (!served.length || served.includes(modelApi(c.model, local))) return undefined
  return {
    name,
    status: 'warn',
    detail: `tasks run on ${c.model} unless they name another agent config, and there is no key for it`,
    fix: 'put a configs/default.yaml of a model you have into the working directory (local-models.md#without-an-anthropic-key)',
  }
}

/** what marking a pull request ready and enabling auto-merge on it needs of an app */
const WRITES = ['Contents: write', 'Pull requests: write']

/** `auto-merge <repo>`: what enabling auto-merge on an eligible pull request needs on GitHub */
function autoMergeCheck(
  repo: string,
  am: RepoAccess['autoMerge'],
  forge: 'app' | 'token',
  about: AppAbout | undefined,
): DoctorCheck {
  const name = `auto-merge ${repo}`
  if (!am)
    return {
      name,
      status: 'warn',
      detail: 'security.merge is auto, and what auto-merge needs was not checked',
    }
  const missing: string[] = []
  const fixes: string[] = []
  if (am.allowed !== true) {
    missing.push(am.allowed)
    fixes.push(`turn on Settings → General → Allow auto-merge in ${repo}`)
  }
  if (am.squash !== true) {
    missing.push(am.squash)
    fixes.push(`turn on Settings → General → Allow squash merging in ${repo}`)
  }
  if (typeof am.required === 'string') {
    missing.push(am.required)
    fixes.push(
      `require at least one status check on ${am.branch} (branch protection or a ruleset: Require status checks to pass)`,
    )
  }
  if (am.may !== true) {
    missing.push(am.may)
    fixes.push(
      forge === 'app'
        ? grantFix(
            WRITES.filter((p) => String(am.may).includes(p)).length
              ? WRITES.filter((p) => String(am.may).includes(p))
              : WRITES,
            about,
          )
        : 'give the token Contents: write and Pull requests: write on this repository',
    )
  }
  if (!missing.length)
    return {
      name,
      status: 'ok',
      detail: `allowed; ${am.branch} requires ${(am.required as string[]).join(', ')}`,
    }
  return {
    name,
    status: 'warn',
    detail: `security.merge is auto, and ${missing.join('; ')}: its pull requests stay with a human`,
    fix: fixes.join('; '),
  }
}

export const freeBytesOf = (dir: string) => () =>
  statfs(dir).then((s) => Number(s.bavail) * Number(s.bsize))

export const doctorOk = (checks: DoctorCheck[]) => !checks.some((c) => c.status === 'FAIL')

export function renderDoctor(checks: DoctorCheck[]): string {
  const width = Math.max(...checks.map((c) => c.name.length))
  const lines = checks.map(
    (c) =>
      `${c.status.padEnd(4)} ${c.name.padEnd(width)}  ${c.detail}${c.fix && c.status !== 'ok' ? `\n${' '.repeat(width + 7)}→ ${c.fix}` : ''}`,
  )
  const failed = checks.filter((c) => c.status === 'FAIL').length
  const warned = checks.filter((c) => c.status === 'warn').length
  const verdict = failed
    ? `${failed} check${failed === 1 ? '' : 's'} failed`
    : `ready${warned ? ` (${warned} warning${warned === 1 ? '' : 's'})` : ''}`
  return `${lines.join('\n')}\n\n${verdict}`
}
