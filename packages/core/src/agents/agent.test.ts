import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentFailure, limitHit, stderrTail, takeHarnessVersion, versionProbe } from './agent.js'

const LIMITS = { max_turns: 60, timeout_s: 1200, budget_usd: 5 }

it('the stderr tail is the last lines, at most 800 characters, cut at the front', () => {
  // six long lines: 6 × 300 characters, far over the cap
  const lines = Array.from({ length: 6 }, (_, i) => `${String(i).repeat(299)}!`)
  const tail = stderrTail(`${lines.join('\n')}\n`)
  expect(tail).toHaveLength(801)
  expect(tail.startsWith('…')).toBe(true)
  // the end is what is kept: there the cause is
  expect(tail.endsWith(lines[5] as string)).toBe(true)
  expect(tail.slice(1)).toBe(lines.join('\n').slice(-800))

  // under the cap: untouched, and no marker
  expect(stderrTail('a\nb\n')).toBe('a\nb')
  expect(stderrTail('x'.repeat(800))).toBe('x'.repeat(800))
  expect(stderrTail(`${'x'.repeat(801)}`)).toBe(`…${'x'.repeat(800)}`)
  // a smaller cap for a caller that wants one
  expect(stderrTail('abcdef', 6, 3)).toBe('…def')
  expect(stderrTail(undefined)).toBe('')
})

it('a failed run reads as its limit, else its exit and stderr tail', () => {
  expect(agentFailure({ exit: 'error', stderr: 'boom\n' }, LIMITS)).toBe(
    'agent error; agent.stderr.log ends with:\nboom',
  )
  expect(agentFailure({ exit: 'error', stderr: 'noise', limit: 'max_turns' }, LIMITS)).toBe(
    'the run hit its turn limit of 60 turns (limits.max_turns)',
  )
  expect(agentFailure({ exit: 'timeout', stderr: 'noise' }, LIMITS)).toBe(
    'the run hit its time limit of 1200 s (limits.timeout_s)',
  )
  expect(agentFailure({ exit: 'error' }, LIMITS)).toBe('agent error')
})

it('names the limit by the setting it was read from: the model entry or the agent config', () => {
  const origin = {
    model: 'claude-opus-5-5',
    from: { max_turns: 'model', timeout_s: 'config', budget_usd: 'model' },
  }
  expect(limitHit({ exit: 'error', limit: 'max_turns' }, LIMITS, origin)).toBe(
    `the run hit its turn limit of ${LIMITS.max_turns} turns (factory.model_limits.claude-opus-5-5.max_turns)`,
  )
  expect(limitHit({ exit: 'timeout' }, LIMITS, origin)).toBe(
    `the run hit its time limit of ${LIMITS.timeout_s} s (limits.timeout_s)`,
  )
  expect(limitHit({ exit: 'budget' }, LIMITS, origin)).toContain(
    '(factory.model_limits.claude-opus-5-5.budget_usd)',
  )
  // the fixed limits of a read-only run, and no origin at all: the config's name, as before
  expect(
    limitHit({ exit: 'timeout' }, LIMITS, { ...origin, from: { timeout_s: 'factory' } }),
  ).toContain('(limits.timeout_s)')
  expect(limitHit({ exit: 'budget' }, LIMITS)).toContain('(limits.budget_usd)')
  // a budget cut to what was left of the repository's daily cost limit
  expect(
    limitHit({ exit: 'budget' }, LIMITS, { ...origin, from: { budget_usd: 'daily' } }),
  ).toContain('(what was left today of security.max_cost_usd_per_day)')
})

it('the version is the number in what `--version` printed, whatever surrounds it', () => {
  const of = (printed: string) => takeHarnessVersion(`tiller-harness-version: ${printed}`).version
  expect(of('2.1.325 (Claude Code)')).toBe('2.1.325')
  expect(of('codex-cli 0.177.4')).toBe('0.177.4')
  expect(of('opencode v2.2.5')).toBe('2.2.5')
  expect(of('codex-cli 0.178.0-alpha.1')).toBe('0.178.0-alpha.1')
  expect(of('')).toBeUndefined()
  expect(of('command not found')).toBeUndefined()
  // no probe line: stderr as it was
  expect(takeHarnessVersion('boom\n')).toEqual({ stderr: 'boom\n' })
})

it('the probe writes one marked line on stderr, empty when the CLI is missing', () => {
  const bin = mkdtempSync(join(tmpdir(), 'probe-'))
  writeFileSync(join(bin, 'fakecli'), '#!/bin/sh\necho "9.8.7 (Fake CLI)"\necho second\n', {
    mode: 0o755,
  })
  const stderrOf = (cli: string) =>
    spawnSync('sh', ['-c', versionProbe(cli)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    })
  const ok = stderrOf('fakecli')
  expect(ok.stdout).toBe('')
  expect(takeHarnessVersion(ok.stderr)).toEqual({ version: '9.8.7', stderr: '' })
  const missing = stderrOf('tiller-no-such-cli')
  expect(missing.status).toBe(0)
  expect(takeHarnessVersion(missing.stderr)).toEqual({ stderr: '' })
})
