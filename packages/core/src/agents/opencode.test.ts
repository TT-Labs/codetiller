import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../config/config.js'
import type { ExecRequest, ExecResult } from '../sandbox/sandbox.js'
import { parseTranscript } from '../transcript/transcript.js'
import type { AgentRunInput } from './agent.js'
import { adapterFor } from './index.js'
import { launchAgent } from './launch.js'
import {
  OPENCODE_NEEDS_GATEWAY,
  OpenCodeAdapter,
  openCodeExit,
  openCodeVersion,
  parseOpenCodeStream,
} from './opencode.js'

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const RUN = fixture('opencode-run.jsonl')
const RESUME = fixture('opencode-resume.jsonl')
const SESSION = 'ses_d6f7a05b3ffeHaMO6YOqLiXzRz'

const TOKEN = 'tiller-run-0123456789abcdef'
const GATEWAY_ENV = {
  TILLER_MODEL_API: 'local',
  ANTHROPIC_BASE_URL: 'http://10.0.0.2:8080',
  ANTHROPIC_API_KEY: TOKEN,
  DISABLE_AUTOUPDATER: '1',
}

function input(over: Partial<AgentRunInput> = {}, result: Partial<ExecResult> = {}) {
  const requests: ExecRequest[] = []
  const base: AgentRunInput = {
    sandbox: {
      exec: async (req) => {
        requests.push(req)
        return {
          exitCode: 0,
          timedOut: false,
          stdout: RUN,
          stderr: 'tiller-harness-version: opencode v2.2.5\n',
          duration_s: 9,
          ...result,
        }
      },
    },
    image: 'img',
    workspace: '/ws',
    promptFile: '/p.md',
    config: {
      name: 'opencode-local',
      harness: 'opencode',
      model: 'qwen3-coder:30b',
      skills: [],
      prompt_template: 'p',
      limits: { max_turns: 60, timeout_s: 1800, budget_usd: 1 },
    },
    env: GATEWAY_ENV,
    network: 'tiller-agents',
    stateDir: '/state/T-1',
    ...over,
  }
  return { input: base, requests }
}

/** the opencode.json the script writes, parsed */
function configFile(script: string) {
  const m = /<<'TILLER_OPENCODE_JSON'\n([\s\S]*?)\nTILLER_OPENCODE_JSON/.exec(script)
  if (!m?.[1]) throw new Error('no config file in script')
  return JSON.parse(m[1]) as Record<string, unknown>
}

describe('parseOpenCodeStream', () => {
  it('reads a fresh run: session, turns, tokens, final text', () => {
    expect(parseOpenCodeStream(RUN)).toEqual({
      session_id: SESSION,
      turns: 4,
      input_tokens: 5605 + 3711 + 110 + 20,
      output_tokens: 61 + 110 + 171 + 6,
      finalText: 'TILLER: done',
      lastReason: 'stop',
    })
  })

  it('reads a resumed run the same way', () => {
    expect(parseOpenCodeStream(RESUME)).toEqual({
      session_id: SESSION,
      turns: 2,
      input_tokens: 29 + 20,
      output_tokens: 211 + 6,
      finalText: 'TILLER: done',
      lastReason: 'stop',
    })
  })

  it('final text is everything after the last tool call; noise is skipped', () => {
    const ev = (type: string, part: object) => JSON.stringify({ type, sessionID: 'ses_a', part })
    const raw = [
      ev('text', { text: 'before' }),
      ev('tool_use', { tool: 'bash', state: { status: 'completed' } }),
      'not json',
      ev('text', { text: 'one' }),
      ev('text', { text: 'two' }),
      ev('step_finish', { reason: 'stop', tokens: { input: 1, output: 2 } }),
    ].join('\n')
    expect(parseOpenCodeStream(raw)).toMatchObject({ finalText: 'one\n\ntwo', turns: 1 })
    expect(parseOpenCodeStream('')).toEqual({ turns: 0, input_tokens: 0, output_tokens: 0 })
  })

  it('exit: timeout wins; ok needs exit 0 and a last step that stopped', () => {
    expect(openCodeExit({ exitCode: 0, timedOut: true }, { lastReason: 'stop' })).toBe('timeout')
    expect(openCodeExit({ exitCode: 0, timedOut: false }, { lastReason: 'stop' })).toBe('ok')
    expect(openCodeExit({ exitCode: 1, timedOut: false }, { lastReason: 'stop' })).toBe('error')
    expect(openCodeExit({ exitCode: 0, timedOut: false }, { lastReason: 'tool-calls' })).toBe(
      'error',
    )
    expect(openCodeExit({ exitCode: 0, timedOut: false }, {})).toBe('error')
  })
})

describe('OpenCodeAdapter', () => {
  it('the shipped opencode-local config resolves over default', async () => {
    const path = new URL('../../../../defaults/configs/opencode-local.yaml', import.meta.url)
    expect(await loadConfig(fileURLToPath(path))).toEqual({
      name: 'opencode-local',
      harness: 'opencode',
      model: 'qwen3-coder:30b',
      skills: [],
      prompt_template: 'prompts/default.md',
      limits: { max_turns: 60, timeout_s: 1800, budget_usd: 1 },
    })
  })

  it('adapterFor gives it for the opencode harness', () => {
    expect(adapterFor('opencode')).toBeInstanceOf(OpenCodeAdapter)
    expect(adapterFor('opencode').notRunnable).toBeUndefined()
  })

  it('runs opencode headless on the gateway model with per-task state', () => {
    const req = new OpenCodeAdapter().request(input().input)
    const script = req.cmd[2] as string
    expect(req.cmd.slice(0, 2)).toEqual(['sh', '-c'])
    const last = script.trimEnd().split('\n').at(-1)
    expect(last).toBe(
      `opencode run --standalone --auto --format json -m 'tiller/qwen3-coder:30b' "$(cat /tiller/prompt.md)"`,
    )
    expect(script).not.toContain('--session')
    expect(req.mounts).toEqual([
      { host: '/ws', container: '/workspace', readonly: undefined },
      { host: '/p.md', container: '/tiller/prompt.md', readonly: true },
      { host: '/state/T-1', container: '/tiller/opencode' },
    ])
    expect(req.env).toEqual({
      DISABLE_AUTOUPDATER: '1',
      XDG_CONFIG_HOME: '/tiller/opencode/config',
      XDG_DATA_HOME: '/tiller/opencode/data',
      XDG_STATE_HOME: '/tiller/opencode/state',
      XDG_CACHE_HOME: '/tiller/opencode/cache',
      // offline start without lookups, and no project config from the repository
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FREE_MODELS: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      TILLER_RUN_TOKEN: TOKEN,
    })
    expect(req.network).toBe('tiller-agents')
    expect(req.limits).toEqual({ timeout_s: 1800 })
    expect(req.workdir).toBe('/workspace')
  })

  it('writes opencode.json for the gateway local route, the token as an env reference', () => {
    const script = new OpenCodeAdapter().request(input().input).cmd[2] as string
    expect(script).toContain(
      `cat > "$XDG_CONFIG_HOME/opencode/opencode.json" <<'TILLER_OPENCODE_JSON'`,
    )
    expect(configFile(script)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      // project config is off, so OpenCode would not find the context file (skills) by itself
      instructions: ['/workspace/AGENTS.md'],
      provider: {
        tiller: {
          npm: '@ai-sdk/openai-compatible',
          name: 'tiller gateway',
          options: {
            baseURL: 'http://10.0.0.2:8080/local/v1',
            apiKey: '{env:TILLER_RUN_TOKEN}',
          },
          models: { 'qwen3-coder:30b': { name: 'qwen3-coder:30b' } },
        },
      },
      permission: { webfetch: 'deny' },
    })
    // the run token is in the env only, never in the script (and so never in the state dir)
    expect(script).not.toContain(TOKEN)
    // the config is written before opencode starts
    expect(script.indexOf('opencode.json')).toBeLessThan(script.indexOf('opencode run'))
  })

  it('the provider is the client and the gateway route of the API the model is on', () => {
    const provider = (api?: string) => {
      const run = input().input
      const { TILLER_MODEL_API: _, ...env } = run.env
      const req = new OpenCodeAdapter().request({
        ...run,
        env: api ? { ...env, TILLER_MODEL_API: api } : env,
      })
      expect(req.env).not.toHaveProperty('TILLER_MODEL_API')
      const { npm, options } = configFile(req.cmd[2] as string).provider.tiller
      return [npm, options.baseURL]
    }
    expect(provider('openai')).toEqual(['@ai-sdk/openai', 'http://10.0.0.2:8080/openai/v1'])
    expect(provider('anthropic')).toEqual(['@ai-sdk/anthropic', 'http://10.0.0.2:8080/v1'])
    expect(provider()).toEqual(provider('anthropic'))
  })

  it('read-only: workspace mounted read-only, no edits and no shell', () => {
    const req = new OpenCodeAdapter().request(input({ readOnly: true }).input)
    expect(req.mounts?.[0]).toEqual({ host: '/ws', container: '/workspace', readonly: true })
    expect(configFile(req.cmd[2] as string).permission).toEqual({
      webfetch: 'deny',
      edit: 'deny',
      bash: 'deny',
    })
    // a repository's own opencode.json / .opencode/ could re-allow them: never read
    expect(req.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
  })

  it('a run on a tree under review gets none of it as instructions or skills', () => {
    for (const reader of [{ readOnly: true }, {}]) {
      const req = new OpenCodeAdapter().request(input({ ...reader, untrustedTree: true }).input)
      expect(configFile(req.cmd[2] as string)).not.toHaveProperty('instructions')
      expect(req.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
      expect(req.env.OPENCODE_DISABLE_CLAUDE_CODE).toBe('1')
    }
    // a read-only run on the task's own tree (preflight, approach) reads the context file
    const own = new OpenCodeAdapter().request(input({ readOnly: true }).input)
    expect(configFile(own.cmd[2] as string).instructions).toEqual(['/workspace/AGENTS.md'])
    expect(own.env).not.toHaveProperty('OPENCODE_DISABLE_CLAUDE_CODE')
  })

  it('the OpenCode settings win over an env that tries to change them', () => {
    const env = { ...GATEWAY_ENV, OPENCODE_DISABLE_PROJECT_CONFIG: '0', TILLER_RUN_TOKEN: 'x' }
    const req = new OpenCodeAdapter().request(input({ env }).input)
    expect(req.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
    expect(req.env.TILLER_RUN_TOKEN).toBe(TOKEN)
  })

  it('reads the version from what `opencode --version` prints', () => {
    expect(openCodeVersion('opencode v2.2.5')).toBe('2.2.5')
    expect(openCodeVersion(' 2.3.0-beta.1\n')).toBe('2.3.0-beta.1')
    expect(openCodeVersion('')).toBeUndefined()
    expect(openCodeVersion(undefined)).toBeUndefined()
    expect(openCodeVersion('opencode: not found')).toBeUndefined()
  })

  it('continues a session; a session id that is not one is refused', () => {
    const adapter = new OpenCodeAdapter()
    const script = adapter.request(input({ resumeSession: SESSION }).input).cmd[2] as string
    expect(script).toContain(`-m 'tiller/qwen3-coder:30b' --session ${SESSION} "$(cat`)
    for (const bad of ['ses_x; rm -rf /', 'abc', 'ses_', 'ses_a-b', '$(id)'])
      expect(() => adapter.request(input({ resumeSession: bad }).input)).toThrow('bad session id')
  })

  it('offline prelude and setup run before it; without a state dir, scratch space', () => {
    const req = new OpenCodeAdapter().request(
      input({ offline: true, setup: 'pnpm install', stateDir: undefined }).input,
    )
    const script = req.cmd[2] as string
    expect(script.startsWith('tiller_pnpm=')).toBe(true)
    expect(script).toContain('pnpm install >/dev/null 2>&1')
    expect(req.mounts).toHaveLength(2)
    expect(req.env.XDG_DATA_HOME).toBe('/tmp/tiller-opencode/data')
  })

  it('without the gateway env it refuses to build a run', () => {
    expect(() => new OpenCodeAdapter().request(input({ env: {} }).input)).toThrow(
      OPENCODE_NEEDS_GATEWAY,
    )
  })

  it('a run result from the fixture: ok, turns, tokens, cost 0, version', async () => {
    const res = await new OpenCodeAdapter().run(input().input)
    expect(res).toMatchObject({
      exit: 'ok',
      cost_usd: 0,
      turns: 4,
      input_tokens: 9446,
      output_tokens: 348,
      finalText: 'TILLER: done',
      session_id: SESSION,
      harness_version: '2.2.5',
      duration_s: 9,
    })
    const failed = await new OpenCodeAdapter().run(input({}, { exitCode: 1, stderr: '' }).input)
    expect(failed.exit).toBe('error')
    expect(failed.harness_version).toBeUndefined()
    const late = await new OpenCodeAdapter().run(input({}, { timedOut: true }).input)
    expect(late.exit).toBe('timeout')
  })

  it('direct model access (no gateway): stops before the agent starts', async () => {
    const { input: i, requests } = input({ env: { ANTHROPIC_API_KEY: 'sk-real' } })
    await expect(
      launchAgent({ ...i, sandbox: i.sandbox, env: i.env, label: 'T-1 run 1' }),
    ).rejects.toThrow(OPENCODE_NEEDS_GATEWAY)
    expect(requests).toEqual([])
  })
})

describe('opencode transcript', () => {
  it('maps text and tool calls with status and output for the dashboard', () => {
    const events = parseTranscript('opencode', RUN)
    expect(events.filter((e) => e.kind === 'text')).toHaveLength(4)
    expect(events.find((e) => e.kind === 'tool_call')).toEqual({
      kind: 'tool_call',
      id: 'call_52sbnkv1',
      name: 'glob',
      input: { pattern: '**/math.ts' },
      status: 'completed',
    })
    expect(events.find((e) => e.kind === 'tool_result')).toEqual({
      kind: 'tool_result',
      id: 'call_52sbnkv1',
      output: '/workspace/math.ts',
      is_error: false,
    })
    expect(events.filter((e) => e.kind === 'tool_call').map((e) => e.name)).toEqual([
      'glob',
      'read',
      'edit',
    ])
    expect(events.at(-1)).toEqual({
      kind: 'result',
      ok: true,
      text: 'TILLER: done',
      turns: 4,
      usage: { input_tokens: 9446, output_tokens: 348 },
    })
  })

  it('a failed call is an error result; a run still going has no result yet', () => {
    const raw = JSON.stringify({
      type: 'tool_use',
      sessionID: 'ses_a',
      part: { id: 'c1', tool: 'bash', state: { status: 'error', input: {}, error: 'boom' } },
    })
    expect(parseTranscript('opencode', raw)).toEqual([
      { kind: 'tool_call', id: 'c1', name: 'bash', input: {}, status: 'error' },
      { kind: 'tool_result', id: 'c1', output: 'boom', is_error: true },
    ])
  })
})
