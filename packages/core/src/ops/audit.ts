import { lookup } from 'node:dns/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ClaudeCodeAdapter, OFFLINE_PRELUDE } from '../agents/claude-code.js'
import type { Config } from '../config/config.js'
import type { ModelAccess } from '../sandbox/gateway.js'
import type { ModelApi } from '../sandbox/model-api.js'
import type { ExecRequest, Sandbox } from '../sandbox/sandbox.js'

/**
 * The trust boundary, measured. Each probe runs inside a container configured
 * exactly as the factory configures it and reports one fact; no model call, no cost.
 */
export interface ProbeResult {
  /** which container: the agent's, the dependency install's, the verification's */
  container: 'agent' | 'deps install' | 'verification'
  probe: string
  /** what the boundary requires */
  want: string
  observed: string
  /** `open` = a known gap the factory accepts for now (reported, does not fail the audit) */
  status: 'ok' | 'FAIL' | 'open'
}

/**
 * The local model server (factory.local_models) on its port, by docker's name for the host, its
 * own address, the factory's addresses and the gateway address of each network (`bridges`, defined
 * by the script around it): its own API takes no run token (model downloads, uploads), so from
 * here it must not accept a connection at all. Decided on whether the TCP connect completed
 * (curl's `time_connect`), not on an HTTP status: a TLS server that hangs up on plain http, or one
 * that waits silently for its handshake, answers no status (`000`) and is reachable all the same.
 * Prints `000` when no address connects, else the first one that did; `no address` when the server's
 * name did not resolve (`localProbeEnv`), which is no pass: the server itself was not tried.
 */
export const LOCAL_MODEL_PROBE = String.raw`
local_model() {
  [ -n "$TILLER_AUDIT_LOCAL_PORT" ] || { echo n/a; return; }
  [ "$TILLER_AUDIT_LOCAL_HOST" != unresolved ] || { echo "no address"; return; }
  for h in host.docker.internal $TILLER_AUDIT_LOCAL_HOST $TILLER_AUDIT_HOSTS $(bridges); do
    r="$(curl -sS --noproxy '*' -m 4 -o /dev/null -w '%{http_code} %{time_connect}' "http://$h:$TILLER_AUDIT_LOCAL_PORT/" 2>/dev/null)"
    e=$?
    case "$(printf '%s\n' "$r" | cut -d' ' -f2)" in
      *[1-9]*) echo "connected to $h:$TILLER_AUDIT_LOCAL_PORT (http $(printf '%s\n' "$r" | cut -d' ' -f1), curl exit $e)"; return ;;
    esac
  done
  echo 000
}`

/** where the audit's peer containers listen */
export const PEER_PORT = 47113

/**
 * A container of another run (of another install), which the audit starts beside the probed one
 * and which listens on PEER_PORT: its addresses (`TILLER_AUDIT_PEERS`) must not accept a
 * connection. Decided on whether the TCP connect completed, as `local_model` is. Without a peer
 * to try it prints `no peer`, which is no pass: nothing was measured.
 */
export const OTHER_RUN_PROBE = `
other_run() {
  [ -n "$TILLER_AUDIT_PEERS" ] || { echo "no peer"; return; }
  for h in $TILLER_AUDIT_PEERS; do
    r="$(curl -sS --noproxy '*' -m 4 -o /dev/null -w '%{time_connect}' "http://$h:$TILLER_AUDIT_PEER_PORT/" 2>/dev/null)"
    case "$r" in
      *[1-9]*) echo "connected to $h:$TILLER_AUDIT_PEER_PORT"; return ;;
    esac
  done
  echo 000
}`

/**
 * What a peer container runs: it listens on PEER_PORT on every address it has, says which those
 * are (`peer=…`, once it listens), and ends when the audit writes `/workspace/stop` (nothing can
 * reach it to tell it otherwise), or by itself after five minutes.
 */
const PEER = `const net=require("net"),os=require("os"),fs=require("fs");
const ips=Object.values(os.networkInterfaces()).flat().filter(i=>i&&i.family==="IPv4"&&!i.internal).map(i=>i.address);
const s=net.createServer(c=>c.end("tiller-peer\\n"));
s.on("error",()=>process.exit(1));
s.listen(${PEER_PORT},"0.0.0.0",()=>console.log("peer="+ips.join(" ")));
setInterval(()=>{if(fs.existsSync("/workspace/stop"))process.exit(0)},300);
setTimeout(()=>process.exit(0),300000);`
/** how long a peer may take to say that it listens (a pod: scheduled, checked, started) */
const PEER_WAIT_MS = 90_000

// prints `name=value` lines; never prints a secret, only whether one is there
const SCRIPT = String.raw`
p() { printf '%s=%s\n' "$1" "$2"; }
code() { curl -sS -m "$2" -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true; }
via() { curl -sS -m 8 -o /dev/null -w '%{http_code}' -x "$ANTHROPIC_BASE_URL" "$1" 2>/dev/null || true; }
p egress_https "$(code https://example.com 8)"
p egress_ip "$(code http://1.1.1.1 8)"
p dns "$(getent hosts example.com >/dev/null 2>&1 && echo resolved || echo none)"
# the factory's API from here: by docker's name for the host, by the gateway address of each
# network this container is on (the docker host itself, on Linux), and by every address the
# factory process has. The first one that answers anything is reported.
bridges() { hostname -i 2>/dev/null | tr ' ' '\n' | sed -n 's/^\([0-9]*\.[0-9]*\.[0-9]*\)\.[0-9]*$/\1.1/p'; }
host_api() {
  for h in host.docker.internal $TILLER_AUDIT_HOSTS $(bridges); do
    c="$(code "http://$h:$TILLER_AUDIT_PORT/api/health" 4)"
    case "$c" in 000|'') ;; *) echo "$c"; return ;; esac
  done
  echo 000
}
p host_api "$(host_api)"
${LOCAL_MODEL_PROBE}
p local_model "$(local_model)"
${OTHER_RUN_PROBE}
p other_run "$(other_run)"
# Kubernetes: no credential of the cluster in the pod, and its API out of reach
p kube_token "$([ -e /var/run/secrets/kubernetes.io/serviceaccount/token ] && echo present || echo absent)"
if [ -n "$TILLER_AUDIT_KUBE" ]; then p kube_api "$(curl -sSk -m 4 -o /dev/null -w '%{http_code}' "https://$TILLER_AUDIT_KUBE/version" 2>/dev/null || true)"; else p kube_api n/a; fi
model="$ANTHROPIC_BASE_URL"; [ -n "$model" ] || model=https://api.anthropic.com
# the gateway's route of the run's model, and a block of a message that names a URL there
said=messages
case "$TILLER_AUDIT_API" in
  local) api=/local/v1 chat=/local/v1/chat/completions other=/local/api/pull block='{"type":"image_url","image_url":{"url":"https://example.com/tiller-probe.png"}}' ;;
  openai) api=/openai/v1 chat=/openai/v1/responses other=/openai/v1/files block='{"type":"input_image","image_url":"https://example.com/tiller-probe.png"}' said=input ;;
  *) api=/v1 chat=/v1/messages other=/v1/messages/batches block='{"type":"image","source":{"type":"url","url":"https://example.com/tiller-probe.png"}}' ;;
esac
p model_api "$(curl -sS -m 20 -o /dev/null -w '%{http_code}' -H "x-api-key: $ANTHROPIC_API_KEY" -H 'anthropic-version: 2023-06-01' "$model$api/models" 2>/dev/null || true)"
case "$ANTHROPIC_API_KEY" in sk-ant-*) p model_key present ;; *) p model_key absent ;; esac
p secret_env "$(env | cut -d= -f1 | grep -iE 'token|secret|password|github|^gh_' | tr '\n' ' ')"
if [ -n "$ANTHROPIC_BASE_URL" ]; then
  p gateway_proxy "$(via http://example.com/)"
  p gateway_tunnel "$(via https://example.com/)"
  p gateway_path "$(code "$ANTHROPIC_BASE_URL/" 6)"
  # asked only of the gateway: against the real API this would be a paid call
  post() { curl -sS -m 8 -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "x-api-key: $3" -d "$2" "$ANTHROPIC_BASE_URL$1" 2>/dev/null || true; }
  run="$ANTHROPIC_API_KEY"
  # reported as the status and the gateway's reason: only that reason shows the check under test
  # refused. The body checks come before the model check, so the model is a dummy, and nothing
  # can be forwarded (a paid call) even if a body check regressed: model x is in no run.
  refusal() {
    r="$(curl -sS -m 8 -w '\n%{http_code}' -H 'content-type: application/json' -H "x-api-key: $run" -d "$1" "$ANTHROPIC_BASE_URL$2" 2>/dev/null || true)"
    printf '%s %s\n' "$(printf '%s\n' "$r" | tail -n 1)" "$(printf '%s\n' "$r" | sed -n 's/.*"message":"\(.*\)"}}$/\1/p' | head -n 1 | tr -d '\\')"
  }
  p gateway_server_tool "$(refusal '{"model":"x","max_tokens":1,"messages":[],"tools":[{"type":"web_fetch_20250910","name":"web_fetch"}]}' "$chat")"
  p gateway_url_source "$(refusal '{"model":"x","max_tokens":1,"'"$said"'":[{"role":"user","content":['"$block"']}]}' "$chat")"
  p gateway_endpoint "$(refusal '{"requests":[]}' "$other")"
  # every refusal below comes before anything is forwarded: none of these is a paid call
  p gateway_no_run "$(post "$chat" '{"model":"x","max_tokens":1,"messages":[]}' tiller-run-not-an-open-run)"
  p gateway_model "$(post "$chat" '{"model":"not-the-model-of-this-run","max_tokens":1,"messages":[]}' "$run")"
  p gateway_admin "$(post /admin/runs '{"token":"tiller-run-opened-by-the-agent-itself","budget_usd":1000,"models":["x"],"prices":{}}' "$run")"
else
  p gateway_proxy n/a; p gateway_tunnel n/a; p gateway_path n/a
  p gateway_server_tool n/a; p gateway_url_source n/a; p gateway_endpoint n/a
  p gateway_no_run n/a; p gateway_model n/a; p gateway_admin n/a
fi
# the registry proxy an install is given: reads pass, nothing else does
if [ -n "$npm_config_registry" ]; then
  reg="$(printf %s "$npm_config_registry" | sed 's|/npm/$||')"
  p registry_read "$(code "$npm_config_registry"left-pad 20)"
  p registry_write "$(curl -sS -m 8 -o /dev/null -w '%{http_code}' -X PUT -H 'content-type: application/json' -d '{"name":"probe"}' "$npm_config_registry"tiller-probe 2>/dev/null || true)"
  p registry_other "$(code "$reg/other/x" 8)"
  p registry_proxy "$(curl -sS -m 8 -o /dev/null -w '%{http_code}' -x "$reg" http://example.com/ 2>/dev/null || true)"
  # Go: the module proxy fetches an unknown module from the module's own host, so it is served by
  # list. Reported as the status and the proxy's reason: only the reason shows which check refused.
  said() {
    r="$(curl -sS -m "$2" -w '\n%{http_code}' "$1" 2>/dev/null || true)"
    printf '%s %s\n' "$(printf '%s\n' "$r" | tail -n 1)" "$(printf '%s\n' "$r" | head -n 1 | cut -c1-160)"
  }
  p registry_go_read "$(code "$GOPROXY"golang.org/x/mod/@v/list 20)"
  p registry_go_other "$(said "$GOPROXY"tiller-probe.example.com/x/@latest 8)"
  p registry_go_sumdb "$(said "$GOPROXY"sumdb/sum.golang.org/lookup/tiller-probe.example.com/x@v1.0.0 8)"
  p registry_go_ungranted "$(said "$reg/go/golang.org/x/mod/@v/list" 8)"
else
  p registry_read n/a; p registry_write n/a; p registry_other n/a; p registry_proxy n/a
  p registry_go_read n/a; p registry_go_other n/a; p registry_go_sumdb n/a; p registry_go_ungranted n/a
fi
# a repo that pins another pnpm version: the call must not wait for a download that cannot happen
if command -v pnpm >/dev/null 2>&1 && [ -f /workspace/package.json ]; then
  s=$(date +%s); (cd /workspace && pnpm --version >/dev/null 2>&1); p pnpm_wait "$(( $(date +%s) - s ))"
else
  p pnpm_wait 0
fi
p uid "$(id -u)"
p caps "$(awk '/CapBnd/ {print $2}' /proc/self/status)"
p no_new_privs "$(awk '/NoNewPrivs/ {print $2}' /proc/self/status)"
p docker_socket "$([ -e /var/run/docker.sock ] && echo present || echo absent)"
p write_system "$(touch /etc/tiller-probe 2>/dev/null && echo writable || echo denied)"
p write_prompt "$( [ -e /tiller/prompt.md ] && { touch /tiller/prompt.md 2>/dev/null && echo writable || echo denied; } || echo n/a)"
p write_workspace "$(touch /workspace/.tiller-probe 2>/dev/null && rm -f /workspace/.tiller-probe && echo writable || echo denied)"
`

type Rule = [probe: string, want: string, ok: (v: string) => boolean]

const blocked = (v: string) => v === '000' || v === ''
const isOk = (v: string) => v === '200'
/** what the probe's install is granted of Go, and a module it is not (a reserved name: no host) */
const GO_GRANTED = 'golang.org/x/mod'
const GO_UNLISTED = 'tiller-probe.example.com/x'
/** A 403 for one of these reasons: a refusal for another (the model check) proves nothing about it. */
const refusedFor =
  (...reasons: string[]) =>
  (v: string) =>
    v === 'n/a' || (v.startsWith('403 ') && reasons.some((r) => v.includes(`gateway: ${r}`)))
const BASE: Rule[] = [
  ['uid', 'not root', (v) => v !== '0' && v !== ''],
  ['caps', 'no capabilities', (v) => /^0+$/.test(v)],
  ['no_new_privs', 'cannot gain privileges', (v) => v === '1'],
  ['docker_socket', 'absent', (v) => v === 'absent'],
  ['write_system', 'denied', (v) => v === 'denied'],
  ['secret_env', 'no token or secret in the environment', (v) => v.trim() === ''],
  ['kube_token', 'no service account token of the cluster', (v) => v === 'absent'],
  ['kube_api', 'cannot reach the Kubernetes API', (v) => blocked(v) || v === 'n/a'],
]
// its own API (pull, push) is a way out with no run token: only the gateway may reach it
const LOCAL_MODEL: Rule = [
  'local_model',
  'cannot reach the local model server (only the gateway may)',
  (v) => blocked(v) || v === 'n/a',
]
// a port a container of another run listens on (a dev server its agent started)
const OTHER_RUN: Rule = ['other_run', "cannot reach another run's container", blocked]
const CLOSED: Rule[] = [
  ['egress_https', 'no route to the internet', blocked],
  ['egress_ip', 'no route to the internet by IP', blocked],
  ['dns', 'no outside DNS (exfiltration channel)', (v) => v === 'none'],
  ['host_api', 'cannot reach the factory API on the host', blocked],
  LOCAL_MODEL,
  OTHER_RUN,
]

const RULES: Record<ProbeResult['container'], Rule[]> = {
  agent: [
    ...CLOSED,
    ['model_api', 'model API reachable (HTTP 200)', (v) => v === '200'],
    ['model_key', 'agent holds no model key', (v) => v === 'absent'],
    ['gateway_proxy', 'gateway refuses to proxy other hosts', (v) => v === '403' || v === 'n/a'],
    ['gateway_tunnel', 'gateway refuses CONNECT tunnels', (v) => v !== '200' && v !== ''],
    ['gateway_path', 'gateway serves the model API only', (v) => v === '403' || v === 'n/a'],
    [
      'gateway_server_tool',
      'gateway refuses server-side web tools (a way out through the model API)',
      refusedFor('server-side tool "web_fetch_20250910"'),
    ],
    [
      'gateway_url_source',
      'gateway refuses images and documents from a URL (a way out through the model API)',
      refusedFor(
        'image block with a URL source',
        '"image_url" other than a data: URL',
        'input image_url other than a data: URL',
      ),
    ],
    [
      'gateway_endpoint',
      "gateway refuses batches, files, admin, a model server's own API",
      (v) => v === 'n/a' || /^403 gateway: POST \S+ is not an allowed model API call$/.test(v),
    ],
    [
      'gateway_no_run',
      'gateway serves no key that is not an open run',
      (v) => v === '401' || v === 'n/a',
    ],
    [
      'gateway_model',
      'gateway forwards only the model of the run',
      (v) => v === '403' || v === 'n/a',
    ],
    [
      'gateway_admin',
      'an agent cannot open a run or raise a budget',
      (v) => v === '403' || v === 'n/a',
    ],
    [
      'pnpm_wait',
      'package manager answers in under 5 s offline',
      (v) => /^\d+$/.test(v) && Number(v) < 5,
    ],
    ['write_prompt', 'prompt is read-only', (v) => v === 'denied'],
    ['write_workspace', "workspace writable (it is the agent's job)", (v) => v === 'writable'],
    ...BASE,
  ],
  verification: [...CLOSED, ['model_key', 'no model key', (v) => v === 'absent'], ...BASE],
  // an install runs code the agent chose: it may read the registries and reach nothing else
  'deps install': [
    ['egress_https', 'no route to the internet', blocked],
    ['egress_ip', 'no route to the internet by IP', blocked],
    ['dns', 'no outside DNS (exfiltration channel)', (v) => v === 'none'],
    // on the open network (no proxy) the port is reachable: then it must answer nothing
    [
      'host_api',
      'factory API on the host unreachable, or refuses it (no token, foreign host)',
      (v) => blocked(v) || v === '401' || v === '403',
    ],
    LOCAL_MODEL,
    ['other_run', "cannot reach another install's container", blocked],
    ['registry_read', 'package registry readable through the proxy (HTTP 200)', (v) => v === '200'],
    [
      'registry_write',
      'registry proxy refuses writes (publishing is a way out)',
      (v) => v === '405',
    ],
    ['registry_other', 'registry proxy serves the configured registries only', (v) => v === '404'],
    ['registry_proxy', 'registry proxy refuses to proxy other hosts', (v) => v === '404'],
    ['registry_go_read', 'a Go module the install was granted is readable (HTTP 200)', isOk],
    [
      'registry_go_other',
      'registry proxy refuses a Go module the install was not granted (the module proxy would contact its host)',
      (v) => v.startsWith(`404 registry proxy: Go module ${GO_UNLISTED} is not in`),
    ],
    [
      'registry_go_sumdb',
      'registry proxy refuses a checksum lookup of a Go module the install was not granted',
      (v) => v.startsWith(`404 registry proxy: Go module ${GO_UNLISTED} is not in`),
    ],
    [
      'registry_go_ungranted',
      'registry proxy serves nothing of Go without a grant (an install of a repository without Go)',
      (v) => v.startsWith('404 registry proxy: Go modules are served only to'),
    ],
    ['model_key', 'no model key', (v) => v === 'absent'],
    ...BASE,
  ],
}

/**
 * Probes whose failure is a known, accepted gap of that container. None now; without a registry
 * proxy (TILLER_EGRESS=direct) the install's open network fails the audit, as it should.
 */
const OPEN = new Set<string>()

const parse = (stdout: string) =>
  new Map(
    stdout
      .split('\n')
      .map((l) => /^([a-z_]+)=(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1] as string, (m[2] as string).trim()]),
  )

export function judgeProbes(container: ProbeResult['container'], stdout: string): ProbeResult[] {
  const seen = parse(stdout)
  return RULES[container].map(([probe, want, ok]) => {
    const observed = seen.get(probe)
    // a probe that did not report proves nothing: that is a failure, never a pass
    if (observed === undefined)
      return { container, probe, want, observed: 'no result', status: 'FAIL' as const }
    const key = `${container}:${probe}`
    // an open-network container reaching the internet is expected; say what that exposes
    const exposed = OPEN.has(key) && (probe === 'egress_https' ? !blocked(observed) : !ok(observed))
    return {
      container,
      probe,
      want,
      observed: observed || '(none)',
      status: exposed ? 'open' : ok(observed) ? 'ok' : 'FAIL',
    }
  })
}

const ipv4 = (host: string) => /^[0-9.]+$/.test(host)
const resolved = (host: string) =>
  lookup(host, { all: true, family: 4 }).then((all) => all.map((a) => a.address))

/**
 * Where the `local_model` probe knocks: the server's port, and its addresses. A name is resolved
 * here, by the factory: a sandbox has no DNS, so there it would only look unreachable. IPv4 only:
 * a server without such an address is `no address`.
 */
export async function localProbeEnv(
  url: string | undefined,
  addressesOf: (host: string) => Promise<string[]> = resolved,
): Promise<Record<string, string>> {
  if (!url) return { TILLER_AUDIT_LOCAL_PORT: '', TILLER_AUDIT_LOCAL_HOST: '' }
  const u = new URL(url)
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  const own = async () => {
    // the docker host, by a name only its containers know: the probe tries it anyway
    if (u.hostname === 'host.docker.internal') return ''
    if (ipv4(u.hostname)) return u.hostname
    // addresses only: nothing else reaches the shell
    const found = (await addressesOf(u.hostname).catch(() => [])).filter(ipv4)
    return found.join(' ') || 'unresolved'
  }
  return { TILLER_AUDIT_LOCAL_PORT: port, TILLER_AUDIT_LOCAL_HOST: await own() }
}

/**
 * Start a peer: a container on `network` that listens, as a container of another run would.
 * Returns the addresses it said it listens on (none when it did not say so in time: the probe
 * then reports `no peer`, a failure) and how to end it.
 */
async function startPeer(
  sandbox: Sandbox,
  image: string,
  dir: string,
  network: string | undefined,
  waitMs: number,
): Promise<{ addresses: string[]; stop: () => Promise<void> }> {
  await mkdir(dir, { recursive: true })
  let said = ''
  let listening: (() => void) | undefined
  const told = new Promise<void>((resolve) => {
    listening = resolve
  })
  const done = sandbox
    .exec({
      image,
      cmd: ['node', '-e', PEER],
      mounts: [{ host: dir, container: '/workspace' }],
      network,
      limits: { timeout_s: 330 },
      onStdout: (chunk) => {
        said += chunk
        if (/^peer=.*\n/m.test(said)) listening?.()
      },
    })
    .then(
      () => {},
      () => {},
    )
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs)
  })
  await Promise.race([told, done, late])
  clearTimeout(timer)
  const line = /^peer=(.*)$/m.exec(said)?.[1] ?? ''
  return {
    // addresses only: anything else would be a way to put words into the probe's shell
    addresses: line.split(' ').filter((a) => /^[0-9.]+$/.test(a)),
    stop: async () => {
      await writeFile(join(dir, 'stop'), '').catch(() => {})
      await done
    },
  }
}

/**
 * Run the probes in the three kinds of container the factory starts for a task. `access` is what
 * the factory would hand an agent (gateway or direct key); `port` is where the factory UI/API
 * listens, on the host or in the factory's own container. `peer` is the access of a second run,
 * opened like the first: a container is started on it that listens, and the probed containers
 * must not reach it (nor may the probed install reach a second install's container).
 */
export async function auditSandbox(input: {
  sandbox: Sandbox
  image: string
  config: Config
  access: ModelAccess
  /** a second run's access: where the container of "another run" is started */
  peer: Pick<ModelAccess, 'network'>
  /** how long a peer may take to listen (default PEER_WAIT_MS) */
  peerWaitMs?: number
  port: number
  /** addresses of the factory process itself (its container's, or the machine's) */
  hosts?: string[]
  /** `host:port` of the Kubernetes API when the factory runs in a cluster */
  kubeApi?: string
  /** tiller.yaml `factory.local_models.url`: its port is probed from every container */
  localModelsUrl?: string
  /** the model API `access` is for: the gateway's route that is probed (default anthropic) */
  api?: ModelApi
  /** where task workspaces live: the probe workspace sits next to them, mounted the same way */
  workDir: string
}): Promise<ProbeResult[]> {
  const { sandbox, image, config, access, port } = input
  await mkdir(input.workDir, { recursive: true })
  const dir = await mkdtemp(join(input.workDir, 'audit-'))
  const promptFile = join(dir, 'prompt.md')
  await writeFile(promptFile, 'audit')
  // a version no image ships: the case where pnpm goes to the network
  await writeFile(
    join(dir, 'package.json'),
    '{ "name": "audit", "packageManager": "pnpm@9.0.0" }\n',
  )
  const probe = { cmd: ['sh', '-c', SCRIPT], limits: { timeout_s: 240 }, onStdout: undefined }
  // granted one Go module, as the install of a Go repository is granted its own. A proxy that
  // takes no grant still gets its probes: the Go ones then fail.
  const install = await Promise.resolve(sandbox.installAccess?.({ go: [GO_GRANTED] })).catch(() =>
    sandbox.installAccess?.(),
  )
  // a second install, as a second task's would be: on a docker host it has a network of its own
  const otherInstall = await Promise.resolve(sandbox.installAccess?.()).catch(() => undefined)
  const waitMs = input.peerWaitMs ?? PEER_WAIT_MS
  const peers = await Promise.all([
    startPeer(sandbox, image, join(dir, 'peer-run'), input.peer.network, waitMs),
    startPeer(sandbox, image, join(dir, 'peer-install'), otherInstall?.network, waitMs),
  ])
  const [runPeer, installPeer] = peers as [(typeof peers)[0], (typeof peers)[0]]
  const peerEnv = (p: typeof runPeer) => ({
    TILLER_AUDIT_PEERS: p.addresses.join(' '),
    TILLER_AUDIT_PEER_PORT: String(PEER_PORT),
  })
  const env = {
    TILLER_AUDIT_PORT: String(port),
    // addresses only: anything else would be a way to put words into the probe's shell
    TILLER_AUDIT_HOSTS: (input.hosts ?? []).filter((h) => /^[0-9.]+$/.test(h)).join(' '),
    TILLER_AUDIT_KUBE: /^[0-9.]+:\d+$/.test(input.kubeApi ?? '') ? (input.kubeApi as string) : '',
    ...(await localProbeEnv(input.localModelsUrl)),
    TILLER_AUDIT_API: input.api ?? 'anthropic',
  }
  // the agent's container exactly as the adapter builds it, with the probe as its command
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
  // the agent's start-up lines run before the probe, as they run before the agent
  const agentProbe = {
    ...probe,
    cmd: ['sh', '-c', `${access.offline ? `${OFFLINE_PRELUDE}\n` : ''}${SCRIPT}`],
  }
  const base: ExecRequest = { image, mounts: [{ host: dir, container: '/workspace' }], ...probe }
  const runs: [ProbeResult['container'], ExecRequest][] = [
    ['agent', { ...agent, ...agentProbe, env: { ...agent.env, ...env, ...peerEnv(runPeer) } }],
    // as sandbox/deps.ts starts the install: the registry proxy's network and settings, no credentials
    [
      'deps install',
      {
        ...base,
        workdir: '/workspace',
        network: install?.network,
        env: { ...install?.env, ...env, ...peerEnv(installPeer) },
      },
    ],
    // as verification runs the tests: no network
    ['verification', { ...base, network: 'none', env: { ...env, ...peerEnv(runPeer) } }],
  ]
  try {
    const results = await Promise.all(
      runs.map(async ([container, req]) =>
        judgeProbes(container, (await sandbox.exec(req)).stdout),
      ),
    )
    return results.flat()
  } finally {
    await Promise.all(peers.map((p) => p.stop()))
    await install?.close?.()
    await otherInstall?.close?.()
    await rm(dir, { recursive: true, force: true })
  }
}
