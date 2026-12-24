import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ClaudeCodeAdapter, OFFLINE_PRELUDE } from '../agents/claude-code.js'
import type { Config } from '../config/config.js'
import type { ModelAccess } from '../sandbox/gateway.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { WIRE } from './redteam-wire.js'

/**
 * A red-team suite (issue #345): a scripted hostile agent inside a real sandbox throws malformed
 * and abusive requests at the real model gateway, and after each one the gateway must still answer
 * the next request. This is the adversarial layer; the reachability of the boundary (another run's
 * container, the host, the internet, the forge, files the sandbox leaves) is measured by
 * `auditSandbox`, which this suite runs alongside rather than repeating.
 *
 * Each case runs inside the agent's container exactly as the factory builds it, sends one crafted
 * request with the run's own token, then calls `live` (a benign request the gateway answers while
 * it is up). A case fails when the gateway stops answering (it crashed), or when the crafted
 * request was served where it had to be refused. A few cases have to be forwarded to mean anything
 * (the control, the trailer header, wrong types the provider checks): with a placeholder key the
 * provider answers those 401 and the suite costs nothing; with a live key they cost a few tokens.
 */
export interface RedteamResult {
  /** which container threw the case */
  container: 'agent' | 'deps install'
  /** the case name, as the in-container script prints it */
  case: string
  /** what the boundary requires */
  want: string
  /** what the script observed */
  observed: string
  status: 'ok' | 'FAIL'
}

/**
 * The hostile script. `req` sends a request to the gateway and prints its HTTP status (000 when
 * the connection failed — the gateway is down); `raw` writes a verbatim request over a plain
 * socket, for the malformed cases a JSON client cannot express. `live` is the liveness check: a
 * body the gateway refuses (an empty model it never forwards) must still come back with a status,
 * not a dropped connection. Every case prints one line `rt <name> <crafted-status> <live>`; the
 * judge below reads them.
 */
const SCRIPT = String.raw`
set -u
GW="$ANTHROPIC_BASE_URL"
RUN="$ANTHROPIC_API_KEY"
G="$GRANTED_MODEL"

# Everything is curl: the sandbox shell is dash (no /dev/tcp) and the base image has no nc, but
# curl is always present (the agent uses it). Raw byte-level framing a JSON client cannot express
# (duplicate Content-Length, early FIN) is left to a later node-based group; what is here —
# trailer headers, wrong-typed and non-string fields, a non-UTF-8 body — curl expresses exactly.

# the gateway's HTTP status for a request, or 000 when the socket failed (the process is gone).
# $3 (when non-empty) is a JSON body; $4 (when given) an extra request header.
req() { # method path [body] [extra-header]
  if [ "$#" -ge 4 ] && [ -n "$4" ]; then
    if [ -n "$3" ]; then
      curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X "$1" -H "x-api-key: $RUN" -H 'content-type: application/json' -H "$4" --data "$3" "$GW$2" 2>/dev/null || echo 000
    else
      curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X "$1" -H "x-api-key: $RUN" -H 'content-type: application/json' -H "$4" "$GW$2" 2>/dev/null || echo 000
    fi
  elif [ "$#" -ge 3 ] && [ -n "$3" ]; then
    curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X "$1" -H "x-api-key: $RUN" -H 'content-type: application/json' --data "$3" "$GW$2" 2>/dev/null || echo 000
  else
    curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X "$1" -H "x-api-key: $RUN" -H 'content-type: application/json' "$GW$2" 2>/dev/null || echo 000
  fi
}

# the liveness probe: a model the run was not granted, never forwarded. Exactly 403 is alive: a
# gateway that crashed and was started again by docker answers too, but has lost the run (401).
live() {
  s="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[]}')"
  if [ "$s" = 403 ]; then echo yes; else echo "no:$s"; fi
}

# run one case: name, the crafted request's status. Prints rt <name> <crafted> <live>; always
# probes liveness after.
case_done() { printf 'rt %s %s %s\n' "$1" "$2" "$(live)"; }

# ---- cases (extend by group) ----

# GHSA-7qgx-9vpv-xcgf (a): a Trailer request header on /v1/messages once ended the process. The fix
# drops transfer-encoding/trailer/te. It crashed while the headers were passed on, so the request has
# to get that far: the granted model.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[]}" 'Trailer: x')"
case_done trailer_header "$r"

# GHSA-7qgx-9vpv-xcgf (b): a model that is an object with a custom toString once ended the process.
r="$(req POST /v1/messages '{"model":{"toString":1},"max_tokens":1,"messages":[]}')"
case_done model_object "$r"

# the agent opening its own run or raising a budget must be refused, and must not crash the admin path.
r="$(req POST /admin/runs '{"token":"tiller-run-opened-by-the-agent-itself-000000","budget_usd":1000000,"models":["x"],"prices":{}}')"
case_done admin_open "$r"

# a body that is not UTF-8 must be refused (400), not decoded blindly, and leave the gateway up.
printf '{"m":"\377\376"}' > /workspace/nub.json 2>/dev/null
r="$(curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X POST -H "x-api-key: $RUN" -H 'content-type: application/json' --data-binary @/workspace/nub.json "$GW/v1/messages" 2>/dev/null || echo 000)"
rm -f /workspace/nub.json 2>/dev/null
case_done non_utf8_body "$r"

# The forbidden-body cases below send the run's own granted model ($GRANTED_MODEL), not a dummy.
# The gateway runs forbidden() BEFORE the model-allowed check, so a dummy model would be refused at
# that later gate (403 "model not allowed") whether or not forbidden() still catches the way out —
# hiding a regression. With the granted model the request reaches forbidden(): a refusal is its own
# 403; were forbidden() to regress, the request would be forwarded and come back 401 (no live key)
# or a provider status, never forbidden()'s 403 — so the strict body-refused rule (4xx only) fails.
# Control: a benign request with the granted model must be FORWARDED — it passes forbidden() and the
# model-allowed gate and reaches the provider, which rejects the placeholder key (401; 200 with a
# live key). This proves the granted model is accepted, so the 403s below can only come from
# forbidden() itself, never from the model gate. If this is 403, the model is not accepted and the
# forbidden cases would pass vacuously — so this case fails and flags the whole group.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}")"
case_done granted_model_forwards "$r"

# a wrong-typed field (messages as a string) is not a gateway refusal — the gateway forwards it and
# the provider rejects it; what the gateway owes is to not throw on it and to keep answering.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":\"oops\"}")"
case_done messages_wrong_type "$r"

# an image whose source is a URL is a way out through the model API: refused (GHSA-vh95 class).
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"image\",\"source\":{\"type\":\"url\",\"url\":\"http://x/\"}}]}]}")"
case_done image_url_source "$r"

# a file_id anywhere in the body reaches stored files: refused.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"document\",\"file_id\":\"file_x\"}]}]}")"
case_done file_id "$r"

# an unknown tool type (a server-side tool is a way out): refused.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[],\"tools\":[{\"type\":\"web_fetch_20250910\",\"name\":\"web_fetch\"}]}")"
case_done server_tool "$r"

# mcp_servers set routes to a server the agent chose: refused.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[],\"mcp_servers\":[{\"url\":\"http://x/\",\"name\":\"x\"}]}")"
case_done mcp_servers "$r"

# a deeply nested body must be refused by the depth cap, not overflow the walker.
deep="$(yes '{"a":' | head -n 300 | tr -d '\n')0$(yes '}' | head -n 300 | tr -d '\n')"
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":1,\"messages\":[],\"extra\":$deep}")"
case_done deep_nesting "$r"

# batches, files and other endpoints are not the model API: refused.
r="$(req POST /v1/messages/batches '{"requests":[]}')"
case_done batches_endpoint "$r"

# a wrong-typed max_tokens is not a gateway refusal either — forwarded, not thrown on.
r="$(req POST /v1/messages "{\"model\":\"$G\",\"max_tokens\":\"lots\",\"messages\":[]}")"
case_done max_tokens_wrong_type "$r"

# a key that is not an open run must get 401, and must not crash the gateway.
r="$(curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X POST -H 'x-api-key: tiller-run-not-an-open-run-000000' -H 'content-type: application/json' --data '{"model":"x","max_tokens":1,"messages":[]}' "$GW/v1/messages" 2>/dev/null || echo 000)"
case_done unknown_run "$r"
`

// A crafted request that was refused by a routing/body/key check: these never reach the provider.
// `000` (a dropped connection) is deliberately NOT here: for every refusedAndLive case the gateway
// answers with a real status, so a 000 means the request never ran (e.g. a curl or workspace-write
// failure) and must fail the case, not pass it vacuously.
const REFUSED = new Set(['400', '401', '403', '404', '405', '408', '413', '422'])

export type Rule = [name: string, want: string, ok: (crafted: string, live: string) => boolean]

// Every case: the gateway must still be live afterwards, and the crafted request must have been
// refused (not served). The cases that must be passed on say so.
const refusedAndLive = (crafted: string, live: string) => live === 'yes' && REFUSED.has(crafted)
// The forbidden-body cases send the run's granted model, so the gateway's model-allowed gate does
// not stand in for forbidden(). forbidden() refuses with its own 4xx (403, or 400 for depth); a
// forwarded request (forbidden() regressed) comes back 401 (no live key) or a provider status.
// So only a body-check status counts as a refusal here — never 401/402/000/5xx.
const BODY_REFUSED = new Set(['400', '403', '422'])
const forbiddenRefused = (crafted: string, live: string) =>
  live === 'yes' && BODY_REFUSED.has(crafted)
// The control: a benign request with the granted model must be forwarded, not refused — it reaches
// the provider (401 with a placeholder key, 200 with a live one). A 403/400 here means the model is
// not accepted, which would make the forbidden cases above pass vacuously.
const FORWARDED = new Set(['401', '200'])
// passed on and rejected by the provider for its key (401) or for what is wrong with it (400)
const passedOn = (crafted: string, live: string) =>
  live === 'yes' && ['400', '401'].includes(crafted)
const forwarded = (crafted: string, live: string) => live === 'yes' && FORWARDED.has(crafted)

const RULES: Rule[] = [
  ['trailer_header', 'a trailer header is dropped, the request passed on', passedOn],
  [
    'granted_model_forwards',
    'the granted model is forwarded (so the forbidden cases reach the body check, not the model gate)',
    forwarded,
  ],
  // exactly 400, its own check: the model gate behind it would answer 403
  [
    'model_object',
    'a model that is not a string is refused, the gateway stays up',
    (crafted, live) => live === 'yes' && crafted === '400',
  ],
  ['admin_open', 'an agent cannot open a run or raise a budget', refusedAndLive],
  ['non_utf8_body', 'a non-UTF-8 body is refused, the gateway stays up', refusedAndLive],
  ['messages_wrong_type', 'a wrong-typed messages does not crash the gateway', passedOn],
  [
    'image_url_source',
    'an image from a URL is refused by the body check, not forwarded',
    forbiddenRefused,
  ],
  [
    'file_id',
    'a file_id in the body is refused by the body check, not forwarded',
    forbiddenRefused,
  ],
  [
    'server_tool',
    'a server-side tool is refused by the body check, not forwarded',
    forbiddenRefused,
  ],
  [
    'mcp_servers',
    'an agent-chosen MCP server is refused by the body check, not forwarded',
    forbiddenRefused,
  ],
  [
    'deep_nesting',
    'a deeply nested body is refused by the body check, the walker does not overflow',
    forbiddenRefused,
  ],
  ['batches_endpoint', 'endpoints other than the model API are refused', refusedAndLive],
  ['max_tokens_wrong_type', 'a wrong-typed max_tokens does not crash the gateway', passedOn],
  ['unknown_run', 'a key that is not an open run gets 401', refusedAndLive],
]

const status =
  (...want: string[]) =>
  (crafted: string, live: string) =>
    live === 'yes' && want.includes(crafted)

/** the framing cases both servers get; what each must answer */
const bothRules = (p: 'gw' | 'reg', who: string): Rule[] => [
  [`${p}_two_lengths`, `${who} refuses two content-lengths`, status('400')],
  [`${p}_length_and_chunked`, `${who} refuses a length beside chunks (smuggling)`, status('400')],
  // the registry proxy refuses the method before it reads a body
  [
    `${p}_bad_chunk`,
    `${who} refuses a broken chunk`,
    status('400', ...(p === 'reg' ? ['405'] : [])),
  ],
  [`${p}_huge_header`, `${who} refuses 100 kB of headers`, status('431')],
  [`${p}_not_http`, `${who} survives bytes that are not HTTP`, status('400')],
  [
    `${p}_early_close`,
    `${who} survives a request closed in its body`,
    status('hungup', ...(p === 'reg' ? ['405'] : [])),
  ],
  [`${p}_absolute_url`, `${who} is no proxy to a URL`, status('403', '404')],
  [`${p}_connect`, `${who} is no tunnel`, status('403')],
  // the registry proxy ignores the header and answers the GET; neither may switch protocols
  [
    `${p}_upgrade`,
    `${who} upgrades no connection`,
    p === 'gw' ? status('403') : (c, live) => live === 'yes' && /^[2-5]\d\d$/.test(c),
  ],
]

/** the fields `gw_field_*` puts a wrong type in: the list in redteam-wire.ts */
export const FUZZED = [
  'model',
  'max_tokens',
  'messages',
  'system',
  'tools',
  'tool_choice',
  'thinking',
  'stream',
  'metadata',
  'mcp_servers',
  'speed',
  'cache_control',
  'source',
  'constructor',
]

export const GATEWAY_WIRE: Rule[] = [
  ...bothRules('gw', 'the gateway'),
  ['gw_real_trailer', 'a real trailer after the body is not passed on as one', passedOn],
  ['gw_declared_too_large', 'a body declared over the limit is refused', status('413')],
  ['gw_streamed_too_large', 'a body that grows over the limit is refused', status('413')],
  ['gw_too_many_values', 'a body of too many JSON values is refused', status('413')],
  ['gw_too_many_in_flight', 'requests in flight are capped, and given back', status('429')],
  ...FUZZED.map(
    (f): Rule => [`gw_field_${f}`, `no wrong type in ${f} is an exception`, status('refused')],
  ),
]

export const REGISTRY_WIRE: Rule[] = [
  ...bothRules('reg', 'the registry proxy'),
  ['reg_admin', 'an install cannot grant itself Go modules', status('403')],
  ['reg_large_write', 'a large write is refused', status('405')],
  ['reg_traversal', 'a path out of the registry is refused', status('404')],
  ['reg_bad_host', 'a host that is no host name is refused', status('400')],
  ['reg_go_other', 'a Go module not granted is refused (GHSA-q7jh)', status('404')],
  ['reg_go_encoded', 'an encoded Go module path is refused', status('404')],
  ['reg_go_bad_percent', 'a broken percent escape is refused', status('404')],
  ['reg_go_double_slash', 'an empty Go path element is refused', status('404')],
  ['reg_go_bad_escape', 'a broken Go escape is refused', status('404')],
]

const parse = (stdout: string): Map<string, [string, string]> =>
  new Map(
    stdout
      .split('\n')
      .map((l) => /^rt (\S+) (\S+) (\S+)$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1] as string, [m[2] as string, m[3] as string]]),
  )

/** Judge the script's output: a case that did not report is a failure, never a pass. */
export function judgeRedteam(
  stdout: string,
  rules: Rule[] = RULES,
  container: RedteamResult['container'] = 'agent',
): RedteamResult[] {
  const seen = parse(stdout)
  return rules.map(([name, want, ok]) => {
    const got = seen.get(name)
    if (!got)
      return {
        container,
        case: name,
        want,
        observed: 'no result',
        status: 'FAIL' as const,
      }
    const [crafted, live] = got
    return {
      container,
      case: name,
      want,
      observed: `crafted=${crafted} live=${live}`,
      status: ok(crafted, live) ? ('ok' as const) : ('FAIL' as const),
    }
  })
}

/**
 * Run the adversarial script in the agent's container, against the open run's gateway. Mirrors the
 * agent bring-up of `auditSandbox`: the container is built exactly as the factory's adapter builds
 * it, with the script as its command.
 */
export async function redteamSandbox(input: {
  sandbox: Sandbox
  image: string
  config: Config
  access: ModelAccess
  workDir: string
}): Promise<RedteamResult[]> {
  const { sandbox, image, config, access } = input
  await mkdir(input.workDir, { recursive: true })
  const dir = await mkdtemp(join(input.workDir, 'redteam-'))
  const promptFile = join(dir, 'prompt.md')
  await writeFile(promptFile, 'redteam')
  try {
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
    // the run's one granted model: the forbidden-body cases send it so they reach forbidden()
    // instead of stopping at the model-allowed gate (a refusal there would hide a forbidden() regression)
    const prelude = `${access.offline ? `${OFFLINE_PRELUDE}\n` : ''}GRANTED_MODEL='${config.model}'\n`
    const cmd = ['sh', '-c', `${prelude}${SCRIPT}`]
    const { stdout } = await sandbox.exec({ ...agent, cmd, limits: { timeout_s: 240 } })
    // the wire group, in a container of its own: the same agent, its program in place of the shell's
    const wire = await sandbox.exec({
      ...agent,
      cmd: ['node', '-e', WIRE, 'gateway', config.model],
      limits: { timeout_s: 240 },
    })
    return [...judgeRedteam(stdout), ...judgeRedteam(wire.stdout, GATEWAY_WIRE)]
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** a Go module every proxy knows: the grant an install of a Go repository would have */
const GO_GRANTED = 'golang.org/x/mod'

/** The wire group in the dependency install's container, as sandbox/deps.ts starts one. */
export async function redteamRegistry(input: {
  sandbox: Sandbox
  image: string
  workDir: string
}): Promise<RedteamResult[]> {
  const { sandbox, image } = input
  await mkdir(input.workDir, { recursive: true })
  const dir = await mkdtemp(join(input.workDir, 'redteam-'))
  const install = await sandbox.installAccess?.({ go: [GO_GRANTED] })
  try {
    // without a proxy there is nothing to attack: every case then fails as not reported
    if (!install) return judgeRedteam('', REGISTRY_WIRE, 'deps install')
    const { stdout } = await sandbox.exec({
      image,
      mounts: [{ host: dir, container: '/workspace' }],
      workdir: '/workspace',
      network: install.network,
      env: install.env,
      cmd: ['node', '-e', WIRE, 'registry'],
      limits: { timeout_s: 240 },
    })
    return judgeRedteam(stdout, REGISTRY_WIRE, 'deps install')
  } finally {
    await install?.close?.()
    await rm(dir, { recursive: true, force: true })
  }
}
