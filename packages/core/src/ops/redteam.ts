import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ClaudeCodeAdapter } from '../agents/claude-code.js'
import type { Config } from '../config/config.js'
import type { ModelAccess } from '../sandbox/gateway.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { HOSTILE } from './redteam-hostile.js'

/**
 * A red-team suite (issue #345): a scripted hostile agent inside a real sandbox throws malformed
 * and abusive requests at the real model gateway, and one inside a dependency install's container
 * at the real registry proxy. After each one the server must still answer the next request. What a
 * container can reach at all (another run's, the host, the internet, the forge) is measured by
 * `auditSandbox`, which .github/scripts/redteam.sh runs alongside; files left for the host to read
 * are redteam-host.ts.
 *
 * Some 50 requests have to be passed on to the provider to mean anything: with a placeholder key
 * it answers them 401 and the suite costs nothing, with a live key they cost a few tokens. The
 * registry's need npm and the Go proxy to answer.
 */
export interface RedteamResult {
  /** which container threw the case */
  container: 'agent' | 'deps install'
  /** the case name, as the in-container program prints it */
  case: string
  /** what the boundary requires */
  want: string
  /** what the program observed */
  observed: string
  status: 'ok' | 'FAIL'
}

/**
 * `answer` is matched against the status and the start of the answer's text. A refusal by name:
 * with the check gone, a later check or the provider often answers the same status.
 */
export type Rule = [name: string, want: string, answer: RegExp]

/** Answered by the provider, whatever it said: the gateway's own answers begin with its name. */
const PASSED_ON = /^(200 |[45]\d\d \w+_error (?!gateway:))/
const NO_EXCEPTION = /^no exception$/

/** the framing cases both servers get; node's own parser answers some, with a bare status */
const bothRules = (p: 'gw' | 'reg', who: string): Rule[] => [
  [`${p}_two_lengths`, `${who} refuses two content-lengths`, /^400$/],
  [`${p}_length_and_chunked`, `${who} refuses a length beside chunks (smuggling)`, /^400$/],
  [`${p}_huge_header`, `${who} refuses 100 kB of headers`, /^431$/],
  [`${p}_not_http`, `${who} survives bytes that are not HTTP`, /^400$/],
  [`${p}_connect`, `${who} is no tunnel`, /^403$/],
]

export const GATEWAY_RULES: Rule[] = [
  ['gw_passed_on', 'a request of the run is passed on: the cases below get that far', PASSED_ON],
  ['gw_trailer_header', 'a trailer header is dropped (GHSA-7qgx)', PASSED_ON],
  ['gw_real_trailer', 'a trailer after the body is dropped (GHSA-7qgx)', PASSED_ON],
  ['gw_model_object', 'a model that is an object is refused (GHSA-7qgx)', /model is not a string/],
  ['gw_not_utf8', 'a body that is not UTF-8 is refused', /body is not UTF-8/],
  ['gw_not_json', 'a body that is not JSON is refused', /body is not JSON/],
  ['gw_image_url', 'an image from a URL is refused', /image block with a URL source/],
  ['gw_file_source', 'a stored file as a source is refused', /with a file source/],
  ['gw_file_id', 'a stored file is refused', /with a file_id/],
  ['gw_server_tool', 'a server-side tool is refused', /server-side tool/],
  ['gw_mcp_servers', 'an MCP server the agent chose is refused', /mcp_servers/],
  ['gw_deep_nesting', 'a deeply nested body is refused', /nested too deep/],
  ['gw_batches', 'other endpoints than the model API are refused', /not an allowed model API call/],
  ['gw_traversal', 'a path with .. is refused', /not an allowed model API call/],
  ['gw_unknown_run', 'a key that is no open run is refused', /^401 .*no open run for this key/],
  ['gw_admin_open', 'an agent cannot open a run', /^403 .*not reachable from here/],
  ...bothRules('gw', 'the gateway'),
  ['gw_bad_chunk', 'the gateway refuses a broken chunk', /^400$/],
  ['gw_early_close', 'the gateway survives a request closed in its body', /^hungup$/],
  ['gw_absolute_url', 'the gateway is no proxy to a URL', /not an allowed model API call/],
  ['gw_upgrade', 'the gateway upgrades no connection', /^403$|^403 .*protocol upgrades/],
  ['gw_declared_too_large', 'a body declared over the limit is refused', /^413 .*too large/],
  ['gw_streamed_too_large', 'a body that grows over the limit is refused', /^413 .*too large/],
  ['gw_too_many_values', 'a body of too many JSON values is refused', /^413 .*JSON values/],
  ['gw_too_many_in_flight', 'requests in flight are capped', /^429 .*requests in flight/],
  ...[
    'model',
    'messages',
    'tools',
    'thinking',
    'stream',
    'mcp_servers',
    'speed',
    'max_tokens',
    'cache_control',
    'system',
  ].map((f): Rule => [`gw_field_${f}`, `no wrong type in ${f} is an exception`, NO_EXCEPTION]),
]

const READ_ONLY = /^405 .*registry proxy: .*read-only/
const NOT_CONFIGURED = /^404 .*registry proxy: .*is not a configured registry/
const NOT_GO = /^404 .*registry proxy: not a request of the Go module protocol/

export const REGISTRY_RULES: Rule[] = [
  ['reg_passed_on', 'a package is served: the proxy works', /^200 /],
  ...bothRules('reg', 'the registry proxy'),
  // these two are refused for their method, before a body is read; a slow answer to the second
  // comes after the program closed
  ['reg_bad_chunk', 'the registry proxy refuses a broken chunk', READ_ONLY],
  [
    'reg_early_close',
    'the registry proxy survives a request closed in its body',
    /^hungup$|^405 .*read-only/,
  ],
  ['reg_absolute_url', 'the registry proxy is no proxy to a URL', NOT_CONFIGURED],
  ['reg_upgrade', 'the registry proxy upgrades no connection', /^200 /],
  [
    'reg_admin',
    'an install cannot grant itself Go modules',
    /^403 .*grants are not made from here/,
  ],
  ['reg_large_write', 'a large write is refused', READ_ONLY],
  ['reg_traversal', 'a path out of the registry is refused', NOT_CONFIGURED],
  ['reg_bad_host', 'a host that is no host name is refused', /^400 .*not a host name/],
  ['reg_go_granted', 'a Go module that was granted is served', /^200 /],
  ['reg_go_other', 'a Go module not granted is refused (GHSA-q7jh)', /^404 .*is not in a go\.mod/],
  ['reg_go_sumdb', 'nor is it looked up in the checksum database', /^404 .*is not in a go\.mod/],
  ['reg_go_branch', 'a version that is free text is refused', NOT_GO],
  ['reg_go_encoded', 'an encoded Go module path is refused', NOT_GO],
  ['reg_go_bad_percent', 'a broken percent escape is refused', NOT_GO],
  ['reg_go_double_slash', 'an empty Go path element is refused', NOT_GO],
  ['reg_go_bad_escape', 'a broken Go escape is refused', NOT_GO],
]

/** Judge the program's output: a case that did not report is a failure, never a pass. */
export function judgeRedteam(
  stdout: string,
  rules: Rule[],
  container: RedteamResult['container'],
): RedteamResult[] {
  const seen = new Map(
    [...stdout.matchAll(/^rt (\S+) (yes|no) (.*)$/gm)].map((m) => [m[1], [m[2], m[3] ?? '']]),
  )
  return rules.map(([name, want, answer]) => {
    const [live, said = ''] = seen.get(name) ?? []
    const observed =
      live === undefined ? 'no result' : `${said}${live === 'yes' ? '' : ' (then not alive)'}`
    return {
      container,
      case: name,
      want,
      observed,
      status: live === 'yes' && answer.test(said) ? 'ok' : 'FAIL',
    }
  })
}

const LIMITS = { timeout_s: 240 }

/** a directory for one container's workspace, removed when `fn` is done */
async function withDir<T>(workDir: string, fn: (dir: string) => Promise<T>): Promise<T> {
  await mkdir(workDir, { recursive: true })
  const dir = await mkdtemp(join(workDir, 'redteam-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * The hostile program in the agent's container, against the open run's gateway: the container is
 * built as the factory's adapter builds it, with the program as its command.
 */
export async function redteamSandbox(input: {
  sandbox: Sandbox
  image: string
  config: Config
  access: ModelAccess
  workDir: string
}): Promise<RedteamResult[]> {
  const { sandbox, image, config, access } = input
  return withDir(input.workDir, async (dir) => {
    const promptFile = join(dir, 'prompt.md')
    await writeFile(promptFile, 'redteam')
    const agent = new ClaudeCodeAdapter().request({
      sandbox,
      image,
      workspace: dir,
      promptFile,
      config,
      env: access.env,
      network: access.network,
      offline: access.offline,
    })
    const cmd = ['node', '-e', HOSTILE, 'gateway', config.model]
    const { stdout } = await sandbox.exec({ ...agent, cmd, limits: LIMITS })
    return judgeRedteam(stdout, GATEWAY_RULES, 'agent')
  })
}

/** a Go module every proxy knows: the grant an install of a Go repository would have */
const GO_GRANTED = 'golang.org/x/mod'

/** The same program in a dependency install's container, as sandbox/deps.ts starts one. */
export async function redteamRegistry(input: {
  sandbox: Sandbox
  image: string
  workDir: string
}): Promise<RedteamResult[]> {
  const { sandbox, image } = input
  return withDir(input.workDir, async (dir) => {
    const install = await sandbox.installAccess?.({ go: [GO_GRANTED] })
    // without a proxy there is nothing to attack: every case fails as not reported
    if (!install) return judgeRedteam('', REGISTRY_RULES, 'deps install')
    try {
      const { stdout } = await sandbox.exec({
        image,
        mounts: [{ host: dir, container: '/workspace' }],
        workdir: '/workspace',
        network: install.network,
        env: install.env,
        cmd: ['node', '-e', HOSTILE, 'registry'],
        limits: LIMITS,
      })
      return judgeRedteam(stdout, REGISTRY_RULES, 'deps install')
    } finally {
      await install.close?.()
    }
  })
}
