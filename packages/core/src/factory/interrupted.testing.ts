import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import type { ExecRequest, ExecResult, Sandbox } from '../sandbox/sandbox.js'
import type { FactoryBase } from './base.js'
import type { FactoryDeps } from './deps.js'
import { answerWith, preflightFactory, RATE_LIMIT_TEXT } from './test-support.testing.js'

/**
 * How a write run of {@link interruptible} ends: by itself (`done`; `asks` = with questions),
 * at its time limit, on its first request to the model (`refused`: no turn), with the factory's process killed (the container never answers, and a worker
 * that starts recovers the task), cut off by the rate limit, or before Claude Code said a word.
 */
export type Ending = 'done' | 'asks' | 'timeout' | 'killed' | 'cut' | 'dead' | 'refused'

/** what the agent of a run was started with, and what it left */
export interface Started {
  prompt: string
  /** the session it was told to resume */
  resumed: string | undefined
  /** the context file while it ran */
  context: string | undefined
}

const ASSESSMENT = {
  summary: 's',
  files: ['a.txt'],
  concepts: ['x'],
  questions: ['By date or title? Recommended: by date'],
}

/**
 * A task on the shipped prompts whose agents act like Claude Code: sessions are files of the
 * state dir, an `init` event names the session, and `--resume` of one that is not there fails
 * before the first turn as the CLI does. Run `n` appends `run <n>` to b.txt.
 */
export async function interruptible(extra: Partial<FactoryDeps> = {}, assessed = false) {
  const fx = await preflightFactory(answerWith(ASSESSMENT), {}, undefined, undefined, {
    skills: ['house@1'],
    ...extra,
  })
  const { root, factory, items, item } = fx
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'datasets', 'p', 'profile.yaml')
  writeFileSync(profile, readFileSync(profile, 'utf8').replace('lockfile: l,', 'lockfile: a.txt,'))
  for (const name of ['implement.md', 'continue.md', 'continue-fresh.md']) {
    const shipped = new URL(`../../../../defaults/prompts/factory/${name}`, import.meta.url)
    writeFileSync(join(root, 'prompts', 'factory', name), readFileSync(shipped, 'utf8'))
  }
  // a skill for every task, so that each run has a context overlay
  mkdirSync(join(root, 'skills', 'house'), { recursive: true })
  writeFileSync(join(root, 'skills', 'house', 'v1.md'), 'HOUSE SKILL\n')
  const { base, deps } = factory as unknown as { base: FactoryBase; deps: { sandbox: Sandbox } }
  const ws = factory.workspaceDir(item.id)
  const started: Started[] = []
  /** what the containers of the write runs were asked for (`requests` has the others) */
  const sent: ExecRequest[] = []
  let ending: Ending = 'done'
  let sessions = 0
  let onKill = () => {}
  const inner = deps.sandbox
  const agent = async (
    prompt: string,
    cmd: string,
    stateDir: string,
    say: (chunk: string) => void,
  ): Promise<ExecResult> => {
    const resumed = /--resume (\S+)/.exec(cmd)?.[1]
    const contextFile = join(ws, 'CLAUDE.md')
    const context = existsSync(contextFile) ? readFileSync(contextFile, 'utf8') : undefined
    started.push({ prompt, resumed, context })
    const result = { exitCode: 0, timedOut: false, stdout: '', stderr: '', duration_s: 5 }
    if (ending === 'dead') return { ...result, exitCode: 1 }
    const file = (id: string) => join(stateDir, `${id}.jsonl`)
    const last = { type: 'result', subtype: 'success', num_turns: 4, total_cost_usd: 0.1 }
    if (resumed && !existsSync(file(resumed))) {
      const errors = [`No conversation found with session ID: ${resumed}`]
      const failed = { subtype: 'error_during_execution', is_error: true, num_turns: 0, errors }
      const stdout = JSON.stringify({ ...last, ...failed, session_id: resumed })
      return { ...result, exitCode: 1, stdout }
    }
    const session_id = resumed ?? `sess-${++sessions}`
    appendFileSync(file(session_id), `${JSON.stringify({ prompt })}\n`)
    const init = JSON.stringify({ type: 'system', subtype: 'init', session_id })
    say(`${init}\n`)
    appendFileSync(join(ws, 'b.txt'), `run ${started.length}\n`)
    if (ending === 'killed') {
      onKill()
      return new Promise(() => {})
    }
    if (ending === 'timeout') return { ...result, exitCode: 137, timedOut: true, stdout: init }
    const end =
      ending === 'refused'
        ? { is_error: true, num_turns: 0, result: 'API Error: Connection refused' }
        : ending === 'cut'
          ? { is_error: true, result: RATE_LIMIT_TEXT }
          : {
              result:
                ending === 'asks' ? '1. A or B?\nTILLER: NEEDS_HUMAN' : 'Did it.\nTILLER: DONE',
            }
    const stdout = `${init}\n${JSON.stringify({ ...last, ...end, session_id })}`
    return { ...result, exitCode: ending === 'cut' || ending === 'refused' ? 1 : 0, stdout }
  }
  deps.sandbox = {
    ...inner,
    exec: async (req) => {
      const host = (at: string) => req.mounts?.find((m) => m.container === at)
      const promptFile = host('/tiller/prompt.md')?.host
      if (!promptFile || host('/workspace')?.readonly) return inner.exec(req)
      sent.push(req)
      const state = host('/tiller/claude')?.host as string
      const say = (chunk: string) => req.onStdout?.(chunk)
      return agent(readFileSync(promptFile, 'utf8'), req.cmd.join(' '), state, say)
    },
  }
  let now = Date.parse('2026-12-20T02:00:00Z')
  base.rateLimits.now = () => now
  /** the task is queued with `message` and run once, ending so; returns what its agent got */
  const round = async (how: Ending, message?: string, queue = true): Promise<Started> => {
    if (queue) await factory.enqueue(item.id, message, { skipPreflight: !assessed })
    ending = how
    const killed = new Promise<void>((r) => {
      onKill = r
    })
    await Promise.race([factory.execute(item.id), killed])
    // what a worker does first when it starts
    if (how === 'killed') items.recoverInterrupted()
    now += 2 * 3600_000
    return started.at(-1) as Started
  }
  return { ...fx, base, ws, started, sent, round, state: base.paths.stateDir(item.id) }
}
