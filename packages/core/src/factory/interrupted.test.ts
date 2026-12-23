import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { endedEarly, INTERRUPTED_FRESH, INTERRUPTED_RESUME } from './followup.js'
import { interruptible, type Started } from './interrupted.testing.js'
import { readManifest } from './manifest.js'

// several runs of a task each, with real git
vi.setConfig({ testTimeout: 60_000 })

const FRESH = { followup: { continue: 'fresh', cache_ttl: '5m' } } as const

/** the part of a fresh prompt that says what is new */
const since = (r: Started) => r.prompt.slice(r.prompt.indexOf('## Since the last run'))
const task = (r: Started) => r.prompt.slice(0, r.prompt.indexOf('## The work so far'))

/** the ids of the task's messages with one of `texts`, and those the last run's manifest names */
async function carried(fx: Awaited<ReturnType<typeof interruptible>>, ...texts: string[]) {
  const { items, item, root } = fx
  const ids = items
    .events(item.id)
    .filter((e) => e.kind === 'message' && texts.includes(e.text as string))
    .map((e) => e.id)
  const run = items.runs(item.id).at(-1)?.id as string
  return { ids, manifest: (await readManifest(join(root, 'artifacts', run))).human_messages }
}

it('a first run killed with the factory: the next one gets the answers to the preflight and the work left in the tree', async () => {
  const fx = await interruptible({}, true)
  await fx.round('done')
  expect(fx.items.preflight(fx.item.id)?.report?.questions).toHaveLength(1)
  await fx.round('killed', 'by title, please')
  expect(fx.items.get(fx.item.id)).toMatchObject({ state: 'FAILED', session_id: null })
  const next = await fx.round('done')
  expect(next.resumed).toBeUndefined()
  // the answer under the questions, as the first run read it
  expect(task(next)).toMatch(
    /1\. By date or title\?[\s\S]*## Additional instructions from the human\n\nby title, please/,
  )
  expect(next.prompt.match(/by title, please/g)).toHaveLength(1)
  expect(next.prompt).toContain('### Not committed yet')
  expect(next.prompt).toContain('- b.txt')
  expect(since(next)).toContain(INTERRUPTED_FRESH)
  const { ids, manifest } = await carried(fx, 'by title, please')
  expect(manifest).toEqual(ids)
})

it("a killed first run keeps the setting's answer to the preflight's questions with the task", async () => {
  const preflight = {
    enabled: true,
    max_files: 15,
    max_concepts: 5,
    tolerance: 0,
    accept_recommendations: true,
  }
  const fx = await interruptible({ preflight }, true)
  await fx.round('killed')
  const next = await fx.round('done')
  expect(task(next)).toMatch(/1\. By date or title\?[\s\S]*## From the factory\n\n/)
  expect(fx.items.preflight(fx.item.id)?.verdict).toBe('answered')
})

it('a run that reached its time limit is resumed: its session has what it was told', async () => {
  const fx = await interruptible()
  await fx.round('timeout', 'mind the edge cases')
  expect(fx.items.get(fx.item.id)).toMatchObject({ state: 'FAILED', session_id: 'sess-1' })
  const next = await fx.round('done', 'go on')
  expect(next.resumed).toBe('sess-1')
  expect(next.prompt).toContain('The human replied:\n\ngo on\n')
})

it('a resumed run killed with the factory: the session goes on and is told again what that run was', async () => {
  const fx = await interruptible()
  await fx.round('done', 'one')
  await fx.round('killed', 'two')
  await fx.round('killed', 'three')
  const next = await fx.round('done', 'four')
  expect(next.resumed).toBe('sess-1')
  expect(next.prompt).toContain(
    `The human replied:\n\n${INTERRUPTED_RESUME}\n\n---\n\nThe factory's verification of your last commit did not pass`,
  )
  expect(next.prompt).toContain('\n\n---\n\ntwo\n\n---\n\nthree\n\n---\n\nfour\n')
  const { ids, manifest } = await carried(fx, 'two', 'three', 'four')
  expect(manifest).toEqual(ids)
  // once a run ended by itself, nothing is repeated
  const later = (await fx.round('done', 'five')).prompt
  expect(later).toContain('\n\n---\n\nfive\n')
  expect(later).not.toMatch(/interrupted|four/)
})

it('the retry of a cut-off run after a killed one is still told what the killed one was', async () => {
  const fx = await interruptible()
  await fx.round('done', 'one')
  await fx.round('killed', 'two')
  await fx.round('cut')
  const retry = await fx.round('done', undefined, false)
  expect(retry.resumed).toBe('sess-1')
  expect(retry.prompt).toContain('cut off by the model API')
  expect(retry.prompt).toContain('\n\n---\n\ntwo\n')
})

it.each(['killed', 'timeout'] as const)(
  'factory.followup.continue: fresh: a message of the factory that a %s run did not answer is repeated',
  async (how) => {
    const fx = await interruptible(FRESH)
    await fx.round('done', 'one')
    fx.items.event(fx.item.id, 'factory', 'message', 'CI failed: lint')
    await fx.round(how, 'two')
    const next = await fx.round('done', 'three')
    expect(next.resumed).toBeUndefined()
    expect(since(next)).toContain(`${INTERRUPTED_FRESH}\n\n---\n\n`)
    expect(since(next)).toContain('\n\n---\n\nCI failed: lint\n\n---\n\ntwo\n\n---\n\nthree')
    // the verdict on the first run's commit still stands when the killed run committed nothing
    expect(since(next).includes('did not pass, and nothing was pushed')).toBe(how === 'killed')
    // the first run ended by itself: what it was told stays with the task
    expect(task(next)).toContain('## Additional instructions from the human\n\none\n')
    expect(next.prompt.match(/\btwo\b/g)).toHaveLength(1)
    const { ids, manifest } = await carried(fx, 'CI failed: lint', 'two', 'three')
    expect(manifest).toEqual(ids)
  },
)

it('a session that cannot be resumed costs one run: the next starts fresh with what it was told', async () => {
  const fx = await interruptible()
  await fx.round('done', 'one')
  fx.items.setSession(fx.item.id, 'gone')
  expect((await fx.round('done', 'two')).resumed).toBe('gone')
  expect(fx.items.get(fx.item.id)).toMatchObject({ state: 'FAILED', session_id: null })
  const next = await fx.round('done')
  expect(next.resumed).toBeUndefined()
  expect(since(next)).toContain('two')
  expect(fx.items.get(fx.item.id)?.session_id).toBe('sess-2')
  expect((await fx.round('done', 'three')).resumed).toBe('sess-2')
})

it('a run whose agent never said a word leaves no session: the next one is told the same', async () => {
  const fx = await interruptible()
  await fx.round('dead', 'one')
  const next = await fx.round('done', 'two')
  expect(next.resumed).toBeUndefined()
  expect(task(next)).toContain('## Additional instructions from the human\n\none\n')
  expect(since(next)).toContain('two')
})

it('endedEarly: back to the last run that ended by itself, past the ones the rate limit cut off', () => {
  const run = (id: string, over: object = {}) => ({
    id,
    finished_at: 'x',
    agent_exit: 'ok' as const,
    session_id: 's',
    commit_sha: null,
    ...over,
  })
  const killed = { finished_at: null, agent_exit: null }
  const runs = [
    run('1', killed),
    run('2'),
    run('3', { agent_exit: 'timeout' }),
    run('4', killed),
    run('5', { agent_exit: 'error' }),
    run('6', { agent_exit: 'error', session_id: null }),
  ]
  const ids = (fresh: boolean, n = 6) =>
    endedEarly(runs.slice(0, n), new Set(['5']), fresh).map((r) => r.id)
  expect(ids(false)).toEqual(['6', '4'])
  expect(ids(true)).toEqual(['6', '4', '3'])
  expect(ids(true, 2)).toEqual([])
})
