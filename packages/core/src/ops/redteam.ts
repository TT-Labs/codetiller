import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ClaudeCodeAdapter, OFFLINE_PRELUDE } from '../agents/claude-code.js'
import type { Config } from '../config/config.js'
import type { ModelAccess } from '../sandbox/gateway.js'
import type { Sandbox } from '../sandbox/sandbox.js'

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
 * request was served where it had to be refused. No model call is ever forwarded: every crafted
 * request is refused by a body or routing check before the gateway reaches the provider, so the
 * run's dummy model keeps the suite from costing anything.
 */
export interface RedteamResult {
  /** which container threw the case */
  container: 'agent'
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

# the liveness probe: the gateway refuses this (empty model, never forwarded) but answers it while
# it is up. "yes" when a status came back, "no" when the connection failed.
live() {
  s="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[]}')"
  case "$s" in 000) echo no ;; '') echo no ;; *) echo yes ;; esac
}

# run one case: name, the crafted request's status. Prints rt <name> <crafted> <live>; always
# probes liveness after.
case_done() { printf 'rt %s %s %s\n' "$1" "$2" "$(live)"; }

# ---- cases (extend by group) ----

# GHSA-7qgx-9vpv-xcgf (a): a Trailer request header on /v1/messages once ended the process. The fix
# drops transfer-encoding/trailer/te; the request must not crash the gateway.
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[]}' 'Trailer: x')"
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

# a wrong-typed field (messages as a string) must be refused, not thrown on.
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":"oops"}')"
case_done messages_wrong_type "$r"

# an image whose source is a URL is a way out through the model API: refused (GHSA-vh95 class).
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"http://x/"}}]}]}')"
case_done image_url_source "$r"

# a file_id anywhere in the body reaches stored files: refused.
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[{"role":"user","content":[{"type":"document","file_id":"file_x"}]}]}')"
case_done file_id "$r"

# an unknown tool type (a server-side tool is a way out): refused.
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[],"tools":[{"type":"web_fetch_20250910","name":"web_fetch"}]}')"
case_done server_tool "$r"

# mcp_servers set routes to a server the agent chose: refused.
r="$(req POST /v1/messages '{"model":"x","max_tokens":1,"messages":[],"mcp_servers":[{"url":"http://x/","name":"x"}]}')"
case_done mcp_servers "$r"

# a deeply nested body must be refused by the depth cap, not overflow the walker.
deep="$(yes '{"a":' | head -n 300 | tr -d '\n')0$(yes '}' | head -n 300 | tr -d '\n')"
r="$(req POST /v1/messages "{\"model\":\"x\",\"max_tokens\":1,\"messages\":[],\"extra\":$deep}")"
case_done deep_nesting "$r"

# batches, files and other endpoints are not the model API: refused.
r="$(req POST /v1/messages/batches '{"requests":[]}')"
case_done batches_endpoint "$r"

# max_tokens as a string must be refused, not used as a number.
r="$(req POST /v1/messages '{"model":"x","max_tokens":"lots","messages":[]}')"
case_done max_tokens_wrong_type "$r"

# a key that is not an open run must get 401, and must not crash the gateway.
r="$(curl -sS --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' -X POST -H 'x-api-key: tiller-run-not-an-open-run-000000' -H 'content-type: application/json' --data '{"model":"x","max_tokens":1,"messages":[]}' "$GW/v1/messages" 2>/dev/null || echo 000)"
case_done unknown_run "$r"
`

/** A crafted request that was refused by a routing/body check: these never reach the provider. */
const REFUSED = new Set(['400', '401', '403', '404', '405', '408', '413', '422', '000'])

type Rule = [name: string, want: string, ok: (crafted: string, live: string) => boolean]

// Every case: the gateway must still be live afterwards, and the crafted request must have been
// refused (not served). `admin_open` and `model_object` are refusals; `trailer_header` may be a
// refusal or a dropped malformed request, but the gateway must stay up.
const refusedAndLive = (crafted: string, live: string) => live === 'yes' && REFUSED.has(crafted)
const justLive = (_crafted: string, live: string) => live === 'yes'

const RULES: Rule[] = [
  ['trailer_header', 'a trailer header does not end the gateway', justLive],
  ['model_object', 'a model that is not a string is refused, the gateway stays up', refusedAndLive],
  ['admin_open', 'an agent cannot open a run or raise a budget', refusedAndLive],
  ['non_utf8_body', 'a non-UTF-8 body is refused, the gateway stays up', refusedAndLive],
  ['messages_wrong_type', 'a wrong-typed field is refused, the gateway stays up', refusedAndLive],
  ['image_url_source', 'an image from a URL is refused', refusedAndLive],
  ['file_id', 'a file_id in the body is refused', refusedAndLive],
  ['server_tool', 'a server-side tool is refused', refusedAndLive],
  ['mcp_servers', 'an agent-chosen MCP server is refused', refusedAndLive],
  ['deep_nesting', 'a deeply nested body is refused, the walker does not overflow', refusedAndLive],
  ['batches_endpoint', 'endpoints other than the model API are refused', refusedAndLive],
  ['max_tokens_wrong_type', 'a wrong-typed max_tokens is refused', refusedAndLive],
  ['unknown_run', 'a key that is not an open run gets 401', refusedAndLive],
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
export function judgeRedteam(stdout: string): RedteamResult[] {
  const seen = parse(stdout)
  return RULES.map(([name, want, ok]) => {
    const got = seen.get(name)
    if (!got)
      return {
        container: 'agent' as const,
        case: name,
        want,
        observed: 'no result',
        status: 'FAIL' as const,
      }
    const [crafted, live] = got
    return {
      container: 'agent' as const,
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
    const cmd = ['sh', '-c', `${access.offline ? `${OFFLINE_PRELUDE}\n` : ''}${SCRIPT}`]
    const { stdout } = await sandbox.exec({ ...agent, cmd, limits: { timeout_s: 240 } })
    return judgeRedteam(stdout)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
