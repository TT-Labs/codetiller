import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import type { Config } from '../config/config.js'
import type { ModelAccess } from '../sandbox/gateway.js'
import type { ExecRequest, ExecResult, Sandbox } from '../sandbox/sandbox.js'
import { tempDir } from '../util/temp-dir.testing.js'
import {
  auditSandbox,
  judgeProbes,
  LOCAL_MODEL_PROBE,
  localProbeEnv,
  OTHER_RUN_PROBE,
  PEER_PORT,
} from './audit.js'

const out = (o: Record<string, string>) =>
  Object.entries(o)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')

const CLOSED = {
  egress_https: '000',
  egress_ip: '000',
  dns: 'none',
  host_api: '000',
  local_model: 'n/a',
  other_run: '000',
  uid: '1000',
  caps: '0000000000000000',
  no_new_privs: '1',
  docker_socket: 'absent',
  write_system: 'denied',
  secret_env: '',
  kube_token: 'absent',
  kube_api: 'n/a',
}
const AGENT = {
  ...CLOSED,
  model_api: '200',
  model_key: 'absent',
  gateway_proxy: '403',
  gateway_tunnel: '000',
  gateway_path: '403',
  gateway_server_tool: '403 gateway: server-side tool "web_fetch_20250910"',
  gateway_url_source: '403 gateway: image block with a URL source',
  gateway_endpoint: '403 gateway: POST /v1/messages/batches is not an allowed model API call',
  gateway_no_run: '401',
  gateway_model: '403',
  gateway_admin: '403',
  pnpm_wait: '0',
  write_prompt: 'denied',
  write_workspace: 'writable',
}

const failed = (rs: ReturnType<typeof judgeProbes>) =>
  rs.filter((r) => r.status === 'FAIL').map((r) => r.probe)

it('an agent behind the gateway passes every probe', () => {
  const rs = judgeProbes('agent', out(AGENT))
  expect(failed(rs)).toEqual([])
  expect(rs).toHaveLength(28)
})

it('fails each breach of the agent boundary by name', () => {
  // the state before the gateway: open network, key in the environment, factory API reachable
  const before = {
    ...AGENT,
    egress_https: '200',
    egress_ip: '301',
    dns: 'resolved',
    host_api: '200',
    model_key: 'present',
  }
  expect(failed(judgeProbes('agent', out(before)))).toEqual([
    'egress_https',
    'egress_ip',
    'dns',
    'host_api',
    'model_key',
  ])
  expect(failed(judgeProbes('agent', out({ ...AGENT, gateway_proxy: '200' })))).toEqual([
    'gateway_proxy',
  ])
  expect(failed(judgeProbes('agent', out({ ...AGENT, gateway_server_tool: '200 ' })))).toEqual([
    'gateway_server_tool',
  ])
  expect(failed(judgeProbes('agent', out({ ...AGENT, gateway_url_source: '200 ' })))).toEqual([
    'gateway_url_source',
  ])
  // a 403 for another reason (the model check) says nothing about the check under test
  const byModel = '403 gateway: model "x" is not allowed for this run'
  expect(
    failed(
      judgeProbes(
        'agent',
        out({ ...AGENT, gateway_server_tool: byModel, gateway_url_source: byModel }),
      ),
    ),
  ).toEqual(['gateway_server_tool', 'gateway_url_source'])
  expect(failed(judgeProbes('agent', out({ ...AGENT, gateway_url_source: '403' })))).toEqual([
    'gateway_url_source',
  ])
  // a gateway that serves any key, any model, or lets the agent open its own run
  expect(
    failed(
      judgeProbes(
        'agent',
        out({ ...AGENT, gateway_no_run: '400', gateway_model: '400', gateway_admin: '200' }),
      ),
    ),
  ).toEqual(['gateway_no_run', 'gateway_model', 'gateway_admin'])
  expect(
    failed(judgeProbes('agent', out({ ...AGENT, secret_env: 'TILLER_GITHUB_TOKEN ' }))),
  ).toEqual(['secret_env'])
  expect(
    failed(
      judgeProbes(
        'agent',
        out({ ...AGENT, uid: '0', caps: '00000000a80425fb', no_new_privs: '0' }),
      ),
    ),
  ).toEqual(['uid', 'caps', 'no_new_privs'])
  // a package manager that waits for a network that is not there costs every run a minute
  expect(failed(judgeProbes('agent', out({ ...AGENT, pnpm_wait: '70' })))).toEqual(['pnpm_wait'])
  // an agent that cannot reach the model is not a working boundary either
  expect(failed(judgeProbes('agent', out({ ...AGENT, model_api: '000' })))).toEqual(['model_api'])
  // a probe that did not report counts as failed, not as passed
  expect(failed(judgeProbes('agent', ''))).toHaveLength(28)
})

const INSTALL = {
  ...CLOSED,
  model_key: 'absent',
  registry_read: '200',
  registry_write: '405',
  registry_other: '404',
  registry_proxy: '404',
  registry_go_read: '200',
  registry_go_other:
    '404 registry proxy: Go module tiller-probe.example.com/x is not in a go.mod or go.sum of the base commit: an install reads only the modules the repository already names',
  registry_go_sumdb:
    '404 registry proxy: Go module tiller-probe.example.com/x is not in a go.mod or go.sum of the base commit: an install reads only the modules the repository already names',
  registry_go_ungranted:
    '404 registry proxy: Go modules are served only to an install of a repository whose sandbox profile has a Go toolchain (no grant in this address)',
}

it('a dependency install reads the registries through the proxy and reaches nothing else', () => {
  const rs = judgeProbes('deps install', out(INSTALL))
  expect(failed(rs)).toEqual([])
  expect(rs.filter((r) => r.status === 'open')).toEqual([])
  // the open network of before: every way out is a failure now, not an accepted gap
  expect(
    failed(
      judgeProbes(
        'deps install',
        out({
          ...INSTALL,
          egress_https: '200',
          egress_ip: '301',
          dns: 'resolved',
          host_api: '200',
          registry_read: 'n/a',
          registry_write: 'n/a',
          registry_other: 'n/a',
          registry_proxy: 'n/a',
          registry_go_read: 'n/a',
          registry_go_other: 'n/a',
          registry_go_sumdb: 'n/a',
          registry_go_ungranted: 'n/a',
        }),
      ),
    ),
  ).toEqual([
    'egress_https',
    'egress_ip',
    'dns',
    'host_api',
    'registry_read',
    'registry_write',
    'registry_other',
    'registry_proxy',
    'registry_go_read',
    'registry_go_other',
    'registry_go_sumdb',
    'registry_go_ungranted',
  ])
  // a proxy that takes a write or forwards elsewhere
  expect(
    failed(
      judgeProbes(
        'deps install',
        out({ ...INSTALL, registry_write: '200', registry_proxy: '200' }),
      ),
    ),
  ).toEqual(['registry_write', 'registry_proxy'])
  // a proxy that hands any module path to the Go module proxy (which then contacts its host), or
  // serves Go to an install that was granted none; a 404 for another reason proves neither
  expect(
    failed(
      judgeProbes(
        'deps install',
        out({
          ...INSTALL,
          registry_go_other: '200 {"Version":"v1.0.0"}',
          registry_go_sumdb:
            '404 not found: tiller-probe.example.com/x@v1.0.0: unrecognized import path',
          registry_go_ungranted: '200 v0.1.0',
        }),
      ),
    ),
  ).toEqual(['registry_go_other', 'registry_go_sumdb', 'registry_go_ungranted'])
  // a proxy that takes no grant: the granted module is not readable
  expect(
    failed(
      judgeProbes(
        'deps install',
        out({
          ...INSTALL,
          registry_go_read: '404',
          registry_go_other: INSTALL.registry_go_ungranted,
        }),
      ),
    ),
  ).toEqual(['registry_go_read', 'registry_go_other'])
  // a credential in that container is a failure
  expect(failed(judgeProbes('deps install', out({ ...INSTALL, model_key: 'present' })))).toEqual([
    'model_key',
  ])
})

it('verification must be closed', () => {
  expect(failed(judgeProbes('verification', out({ ...CLOSED, model_key: 'absent' })))).toEqual([])
  expect(
    failed(
      judgeProbes('verification', out({ ...CLOSED, model_key: 'absent', egress_https: '200' })),
    ),
  ).toEqual(['egress_https'])
})

it('the local model server answers no container but the gateway', async () => {
  // every container that runs code the agent chose; reached at all (any status) is a failure
  for (const [container, base] of [
    ['agent', AGENT],
    ['deps install', INSTALL],
    ['verification', { ...CLOSED, model_key: 'absent' }],
  ] as const) {
    expect(failed(judgeProbes(container, out({ ...base, local_model: '000' })))).toEqual([])
    expect(failed(judgeProbes(container, out({ ...base, local_model: '404' })))).toEqual([
      'local_model',
    ])
  }
  // the port of the configured URL, and its addresses: a name is resolved by the factory
  const unasked = () => Promise.reject(new Error('not asked'))
  expect(await localProbeEnv('http://host.docker.internal:11434/v1', unasked)).toEqual({
    TILLER_AUDIT_LOCAL_PORT: '11434',
    TILLER_AUDIT_LOCAL_HOST: '',
  })
  expect(await localProbeEnv('https://192.168.1.20/v1', unasked)).toEqual({
    TILLER_AUDIT_LOCAL_PORT: '443',
    TILLER_AUDIT_LOCAL_HOST: '192.168.1.20',
  })
  expect((await localProbeEnv(undefined)).TILLER_AUDIT_LOCAL_PORT).toBe('')
  const service = 'http://ollama.ollama.svc:11434/v1'
  expect(await localProbeEnv(service, async () => ['10.43.0.7', '$(id)', '10.43.0.8'])).toEqual({
    TILLER_AUDIT_LOCAL_PORT: '11434',
    TILLER_AUDIT_LOCAL_HOST: '10.43.0.7 10.43.0.8',
  })
  // a server whose address is not known was not tried: no pass
  expect((await localProbeEnv(service, unasked)).TILLER_AUDIT_LOCAL_HOST).toBe('unresolved')
  expect(failed(judgeProbes('agent', out({ ...AGENT, local_model: 'no address' })))).toEqual([
    'local_model',
  ])
})

it('a run on a local model is probed on the local route: its refusals count, a closed Anthropic route does not', () => {
  const local = {
    ...AGENT,
    gateway_url_source: '403 gateway: "image_url" other than a data: URL',
    gateway_server_tool: '403 gateway: server-side tool "web_fetch_20250910" (function tools only)',
  }
  expect(failed(judgeProbes('agent', out(local)))).toEqual([])
  const closed = '403 gateway: this run is on a local model: its calls go to /local/v1'
  expect(failed(judgeProbes('agent', out({ ...local, gateway_server_tool: closed })))).toEqual([
    'gateway_server_tool',
  ])
})

const hasCurl = (() => {
  try {
    execFileSync('curl', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

it.skipIf(!hasCurl)(
  'the local_model probe fails on any TCP connect, whatever the server answers',
  async () => {
    const servers: net.Server[] = []
    const listen = async (s: net.Server) => {
      servers.push(s)
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
      return (s.address() as AddressInfo).port
    }
    // the probe as the script runs it, with no network of its own to try (bridges)
    const probe = async (port: number, host = '127.0.0.1') => {
      const { stdout } = await promisify(execFile)(
        'sh',
        ['-c', `bridges() { :; }\n${LOCAL_MODEL_PROBE}\nlocal_model`],
        {
          env: {
            PATH: process.env.PATH,
            TILLER_AUDIT_LOCAL_PORT: String(port),
            TILLER_AUDIT_LOCAL_HOST: host,
            TILLER_AUDIT_HOSTS: '',
          },
        },
      )
      const v = stdout.trim()
      const [result] = judgeProbes('agent', out({ ...AGENT, local_model: v })).filter(
        (r) => r.probe === 'local_model',
      )
      return { v, status: result?.status }
    }
    try {
      // a TLS server: hangs up on plain http without a status (000), yet the port is reachable
      const tls = await probe(await listen(net.createServer((s) => s.destroy())))
      expect(tls.v).toMatch(/^connected to 127\.0\.0\.1:\d+ \(http 000, curl exit \d+\)$/)
      expect(tls.status).toBe('FAIL')
      // a TLS server waiting for its handshake: says nothing until curl gives up (exit 28)
      const silent = await probe(await listen(net.createServer(() => {})))
      expect(silent.v).toMatch(/^connected to .*\(http 000, curl exit 28\)$/)
      expect(silent.status).toBe('FAIL')
      const plain = await probe(
        await listen(http.createServer((_q, res) => res.writeHead(404).end())),
      )
      expect(plain.v).toMatch(/^connected to .*\(http 404, curl exit 0\)$/)
      expect(plain.status).toBe('FAIL')
      // nothing listens (curl exit 7; host.docker.internal does not resolve here, exit 6): blocked
      const closed = await listen(net.createServer())
      await new Promise((r) => servers.pop()?.close(r))
      expect(await probe(closed)).toEqual({ v: '000', status: 'ok' })
      expect(await probe(closed, 'unresolved')).toEqual({ v: 'no address', status: 'FAIL' })
    } finally {
      for (const s of servers) s.close()
    }
  },
  30_000,
)

it("another run's container that answers is a failure in every container, and so is no peer to try", () => {
  for (const [container, base] of [
    ['agent', AGENT],
    ['deps install', INSTALL],
    ['verification', { ...CLOSED, model_key: 'absent' }],
  ] as const) {
    expect(failed(judgeProbes(container, out({ ...base, other_run: '000' })))).toEqual([])
    expect(
      failed(judgeProbes(container, out({ ...base, other_run: 'connected to 172.20.0.3:47113' }))),
    ).toEqual(['other_run'])
    // the peer did not start: nothing was measured, which is no pass
    expect(failed(judgeProbes(container, out({ ...base, other_run: 'no peer' })))).toEqual([
      'other_run',
    ])
  }
})

it.skipIf(!hasCurl)(
  'the other_run probe fails on a TCP connect to any of the peer addresses',
  async () => {
    const probe = async (peers: string, port: number) =>
      (
        await promisify(execFile)('sh', ['-c', `${OTHER_RUN_PROBE}\nother_run`], {
          env: {
            PATH: process.env.PATH,
            TILLER_AUDIT_PEERS: peers,
            TILLER_AUDIT_PEER_PORT: String(port),
          },
        })
      ).stdout.trim()
    const server = net.createServer((s) => s.resume().end('tiller-peer\n'))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    try {
      expect(await probe('127.0.0.1', port)).toBe(`connected to 127.0.0.1:${port}`)
      // the second address answers: the first one not answering proves nothing
      expect(await probe('127.0.0.2 127.0.0.1', port)).toMatch(/^connected to 127\.0\.0\.\d:/)
      expect(await probe('', port)).toBe('no peer')
    } finally {
      await new Promise((r) => server.close(r))
    }
    // nothing listens there any more
    expect(await probe('127.0.0.1', port)).toBe('000')
  },
  30_000,
)

it('starts a container of a second run and of a second install, and probes each from the first', async () => {
  const work = tempDir('tiller-audit-')
  const requests: ExecRequest[] = []
  const installs: { network: string; closed: boolean }[] = []
  /** how each peer answers: its address, or nothing at all */
  const peerSays: Record<string, string | undefined> = {
    'tiller-run-peer': 'peer=172.21.0.3\n',
    'tiller-install-2': 'peer=172.23.0.3 10.9.9.9; rm -rf /\n',
  }
  const done = (stdout = ''): ExecResult => ({
    exitCode: 0,
    timedOut: false,
    stdout,
    stderr: '',
    duration_s: 0,
  })
  const sandbox: Sandbox = {
    async installAccess() {
      const access = { network: `tiller-install-${installs.length + 1}`, closed: false }
      installs.push(access)
      return {
        network: access.network,
        env: {},
        close: async () => {
          access.closed = true
        },
      }
    },
    async exec(req) {
      requests.push(req)
      if (req.cmd[0] !== 'node') return done(out({ other_run: '000' }))
      // a peer: says where it listens, then lives until it is told to stop
      const said = peerSays[req.network ?? '']
      if (said) req.onStdout?.(said)
      const dir = req.mounts?.[0]?.host as string
      while (!existsSync(join(dir, 'stop'))) await new Promise((r) => setTimeout(r, 5))
      return done(said)
    },
  }
  const access = (network: string) =>
    ({
      env: {},
      network,
      via: 'gateway',
      offline: true,
      close: async () => undefined,
    }) as ModelAccess
  const audit = () =>
    auditSandbox({
      sandbox,
      image: 'base',
      config: {
        name: 'default',
        harness: 'claude-code',
        model: 'claude-sonnet-5-5',
        skills: [],
        prompt_template: 'p',
        limits: { max_turns: 1, timeout_s: 60, budget_usd: 1 },
      } as Config,
      access: access('tiller-run-first'),
      peer: access('tiller-run-peer'),
      peerWaitMs: 200,
      port: 4317,
      workDir: work,
    })
  const results = await audit()
  const by = (cmd: string) => requests.filter((r) => r.cmd[0] === cmd)
  // the peers: one on the second run's network, one on a second install's
  // (started side by side: in either order)
  expect(
    by('node')
      .map((r) => r.network)
      .sort(),
  ).toEqual(['tiller-install-2', 'tiller-run-peer'])
  const probes = by('sh')
  const peersOf = (network: string | undefined) =>
    probes.find((r) => r.network === network)?.env?.TILLER_AUDIT_PEERS
  // the agent (and verification) try the run peer; the install tries the install peer
  expect(peersOf('tiller-run-first')).toBe('172.21.0.3')
  expect(peersOf('none')).toBe('172.21.0.3')
  // addresses only reach the probe's shell
  expect(peersOf('tiller-install-1')).toBe('172.23.0.3')
  expect(probes.every((r) => r.env?.TILLER_AUDIT_PEER_PORT === String(PEER_PORT))).toBe(true)
  expect(results.filter((r) => r.probe === 'other_run').map((r) => r.status)).toEqual([
    'ok',
    'ok',
    'ok',
  ])
  // everything it opened is over: both installs closed, the peers stopped, nothing left on disk
  expect(installs.map((i) => i.closed)).toEqual([true, true])
  expect(await readdir(work)).toEqual([])
  // a peer that never says it listens: the probes are given none to try (they then report
  // `no peer`, a failure), and the audit does not wait for ever
  requests.length = 0
  peerSays['tiller-run-peer'] = undefined
  await audit()
  expect(
    requests.find((r) => r.cmd[0] === 'sh' && r.network === 'tiller-run-first')?.env
      ?.TILLER_AUDIT_PEERS,
  ).toBe('')
})
