import { expect, it } from 'vitest'
import { type AgentRunInput, versionProbe } from './agent.js'
import {
  ClaudeCodeAdapter,
  claudeSession,
  NO_PROJECT_CONFIG,
  OFFLINE_PRELUDE,
  parseClaudeStream,
} from './claude-code.js'

it('finds final result event', () => {
  const t = [
    '{"type":"system"}',
    'noise',
    '{"type":"result","total_cost_usd":1.23,"num_turns":7,"is_error":false}',
  ].join('\n')
  expect(parseClaudeStream(t)).toMatchObject({ total_cost_usd: 1.23, num_turns: 7 })
})

it('offline agents get the pnpm wrapper before the agent starts; others do not', () => {
  const input = {
    sandbox: {
      exec: async () => ({ exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }),
    },
    image: 'img',
    workspace: '/ws',
    promptFile: '/p.md',
    config: {
      name: 'c',
      harness: 'claude-code' as const,
      model: 'm',
      skills: [],
      prompt_template: 'p',
      limits: { max_turns: 5, timeout_s: 60, budget_usd: 1 },
    },
    env: {},
  }
  const adapter = new ClaudeCodeAdapter()
  const online = adapter.request(input).cmd[2] as string
  expect(online.startsWith(versionProbe('claude'))).toBe(true)
  expect(online.trimEnd().split('\n').at(-1)?.startsWith('claude -p')).toBe(true)
  const offline = adapter.request({ ...input, offline: true, network: 'tiller-agents' })
    .cmd[2] as string
  expect(offline.startsWith(OFFLINE_PRELUDE)).toBe(true)
  expect(offline).toContain('--pm-on-fail=ignore --config.verify-deps-before-run=false "$@"')
  expect(offline.trimEnd().split('\n').at(-1)?.startsWith('claude -p')).toBe(true)
})

it('reports the CLI version the probe wrote, and leaves its line out of stderr', async () => {
  const stdout = '{"type":"result","subtype":"success","result":"done","num_turns":1}'
  const run = (stderr: string) =>
    new ClaudeCodeAdapter().run({
      sandbox: {
        exec: async () => ({ exitCode: 0, timedOut: false, stdout, stderr, duration_s: 1 }),
      },
      image: 'img',
      workspace: '/ws',
      promptFile: '/p.md',
      config: {
        name: 'c',
        harness: 'claude-code' as const,
        model: 'm',
        skills: [],
        prompt_template: 'p',
        limits: { max_turns: 5, timeout_s: 60, budget_usd: 1 },
      },
      env: {},
    })
  const r = await run('tiller-harness-version: 2.1.325 (Claude Code)\nwarning: x\n')
  expect(r.harness_version).toBe('2.1.325')
  expect(r.stderr).toBe('warning: x\n')
  // an image whose CLI could not say: no version, the run is not affected
  const unknown = await run('tiller-harness-version: \n')
  expect(unknown.harness_version).toBeUndefined()
  expect(unknown.exit).toBe('ok')
})

it('a run on a tree under review loads no project configuration; a run on the task tree does', () => {
  const input = {
    sandbox: {
      exec: async () => ({ exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 0 }),
    },
    image: 'img',
    workspace: '/ws',
    promptFile: '/p.md',
    config: {
      name: 'c',
      harness: 'claude-code' as const,
      model: 'm',
      skills: [],
      prompt_template: 'p',
      limits: { max_turns: 5, timeout_s: 60, budget_usd: 1 },
    },
    env: {},
  }
  const claudeLine = (more: object) =>
    (new ClaudeCodeAdapter().request({ ...input, ...more }).cmd[2] as string)
      .trimEnd()
      .split('\n')
      .at(-1) as string
  // the tree's .claude/settings.json (hooks), .mcp.json, skills and CLAUDE.md stay unread, for
  // a reader with a shell as for one without
  expect(NO_PROJECT_CONFIG).toBe('--setting-sources user --strict-mcp-config')
  for (const reader of [{ readOnly: true }, { readOnly: false }]) {
    const line = claudeLine({ ...reader, untrustedTree: true })
    expect(line.startsWith('claude -p')).toBe(true)
    expect(line).toContain(` ${NO_PROJECT_CONFIG}`)
    // no MCP server is named on the command line, so strict leaves none
    expect(line).not.toContain('--mcp-config')
  }
  // a write run, and a read-only run on the task's own tree (preflight, approach): the context
  // file carries the skills, so project sources stay on
  for (const own of [{}, { readOnly: true }, { resumeSession: 'abc-123' }]) {
    const line = claudeLine(own)
    expect(line).not.toContain('--setting-sources')
    expect(line).not.toContain('--strict-mcp-config')
  }
})

it("the session is the result event's, else the init event's: a run stopped at its time limit has one", () => {
  const init = '{"type":"system","subtype":"init","session_id":"abc-1"}'
  const said = '{"type":"assistant","message":{"content":[{"type":"text","text":"\\"init\\""}]}}'
  const id = (...lines: string[]) =>
    claudeSession(lines.join('\n'), parseClaudeStream(lines.join('\n')))
  expect(id('noise "init"', init, said, '{"type":"assi')).toBe('abc-1')
  expect(id(init, '{"type":"result","session_id":"abc-2"}')).toBe('abc-2')
  expect(id(said)).toBeUndefined()
  expect(id('')).toBeUndefined()
  // an id that `--resume` would be refused with is none: the next run must not fail on it
  expect(id('{"type":"system","subtype":"init","session_id":"--fork x"}')).toBeUndefined()
})

it('a session is lost only when Claude Code says so: an error before the first turn, without an init', async () => {
  const run = (stdout: string, resumeSession?: string) =>
    new ClaudeCodeAdapter().run({
      config: { model: 'm', limits: {} },
      env: {},
      resumeSession,
      sandbox: {
        exec: async () => ({ exitCode: 1, timedOut: false, stdout, stderr: '', duration_s: 1 }),
      },
    } as unknown as AgentRunInput)
  const init = '{"type":"system","subtype":"init","session_id":"abc-1"}'
  const failed = '{"type":"result","is_error":true,"num_turns":0,"session_id":"abc-1"}'
  const lost = await run(failed, 'abc-1')
  expect(lost).toMatchObject({ exit: 'error', session_lost: true })
  expect(lost.session_id).toBeUndefined()
  for (const other of [await run(`${init}\n${failed}`, 'abc-1'), await run('', 'abc-1')])
    expect(other).not.toHaveProperty('session_lost')
})
