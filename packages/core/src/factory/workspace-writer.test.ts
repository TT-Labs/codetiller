import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Sandbox } from '../sandbox/sandbox.js'
import { taskWithPr } from './test-support.testing.js'

// A container that did not stop goes on writing into the workspace of its task. The factory keeps
// out of it until the sandbox says it has ended.
vi.setConfig({ testTimeout: 30_000 })

const LINE =
  "the pod p-1 may still write into the task's workspace: nothing is done in it until that has ended. Try again then"

/** a task with work of its own whose workspace the pod `p-1` can write while `held.by` is set */
async function heldTask() {
  const t = await taskWithPr(['Done.'])
  onTestFinished(() => rmSync(t.root, { recursive: true, force: true }))
  // for the agent to start: dependencies (a.txt as the lockfile) and the implement prompt
  const profile = join(t.root, 'datasets', 'p', 'profile.yaml')
  writeFileSync(profile, readFileSync(profile, 'utf8').replace('lockfile: l,', 'lockfile: a.txt,'))
  const implement = new URL('../../../../defaults/prompts/factory/implement.md', import.meta.url)
  writeFileSync(join(t.root, 'prompts', 'factory', 'implement.md'), readFileSync(implement))
  const held = { by: undefined as string | undefined, asked: [] as string[] }
  const { sandbox } = (t.factory as unknown as { deps: { sandbox: Sandbox } }).deps
  sandbox.writer = async (dir) => {
    held.asked.push(dir)
    return held.by
  }
  writeFileSync(join(t.ws, 'left.txt'), 'uncommitted\n')
  const events = () => t.items.events(t.item.id).map((e) => e.text ?? '')
  const agents = () => t.prompts.length
  return { ...t, held, events, agents, head: await t.repo.head() }
}

it('a run is refused while a container may write into the workspace, and starts on the next try', async () => {
  const t = await heldTask()
  t.held.by = 'the pod p-1'
  await t.factory.enqueue(t.item.id, undefined, { skipPreflight: true })
  await t.factory.drain(5).catch(() => {})
  expect(t.items.get(t.item.id)?.state).toBe('FAILED')
  expect(t.events().at(-1)).toBe(`run error: ${LINE}`)
  expect(new Set(t.held.asked)).toEqual(new Set([t.ws]))
  expect(t.agents()).toBe(0)
  expect(t.items.runs(t.item.id)).toEqual([])
  expect(await t.repo.head()).toBe(t.head)

  t.held.by = undefined
  await t.factory.enqueue(t.item.id, undefined, { skipPreflight: true })
  await t.factory.drain(5).catch(() => {})
  expect(t.agents()).toBeGreaterThan(0)
  expect(await t.repo.paths(await t.repo.head())).toContain('left.txt')
})

it('an update of the branch is refused the same way', async () => {
  const t = await heldTask()
  t.push('other.txt', 'main moved\n')
  t.held.by = 'the pod p-1'
  await expect(t.factory.update(t.item.id)).rejects.toThrow(LINE)
  expect(await t.repo.head()).toBe(t.head)
  t.held.by = undefined
  const { result, done } = await t.factory.update(t.item.id)
  expect(result).toBe('merged')
  await done
})

it('a verification asked for by a person is refused the same way', async () => {
  const t = await heldTask()
  t.held.by = 'the pod p-1'
  await (await t.factory.verifyAgain(t.item.id)).done
  expect(t.events().at(-1)).toBe(`verification failed to run: ${LINE}`)
  t.held.by = undefined
  await (await t.factory.verifyAgain(t.item.id)).done
  expect(t.events().at(-1)).not.toContain('p-1')
})
