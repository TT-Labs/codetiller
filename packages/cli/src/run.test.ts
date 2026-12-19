import { UserError } from '@codetiller/core'
import { Command } from 'commander'
import { afterEach, expect, it } from 'vitest'
import { run } from './run.js'

const failing = (error: Error) => {
  const p = new Command('tiller').exitOverride()
  p.command('task')
    .command('cancel <id>')
    .action(async () => {
      throw error
    })
  return p
}

afterEach(() => {
  process.exitCode = undefined
})

it('a UserError from a command prints one line without a stack, exit code 1', async () => {
  const lines: string[] = []
  await run(
    failing(new UserError("can't move RUNNING task to CANCELLED")),
    ['task', 'cancel', 'T-1'],
    { from: 'user' },
    (l) => lines.push(l),
  )
  expect(lines).toEqual(["error: can't move RUNNING task to CANCELLED"])
  expect(process.exitCode).toBe(1)
})

it('any other error keeps its stack', async () => {
  const lines: string[] = []
  const bug = new TypeError('x is undefined')
  await expect(
    run(failing(bug), ['task', 'cancel', 'T-1'], { from: 'user' }, (l) => lines.push(l)),
  ).rejects.toBe(bug)
  expect(lines).toEqual([])
  expect(process.exitCode).toBeUndefined()
})
