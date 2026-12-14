import { UserError } from '@codetiller/core'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { failed } from './context.js'

it('a mistake of the caller is a 400, anything else a logged 500', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const app = new Hono()
    .get('/user', (c) => failed(c, new UserError("can't enqueue a QUEUED task")))
    .get('/bug', (c) => failed(c, new TypeError('x is undefined')))

  const user = await app.request('/user')
  expect(user.status).toBe(400)
  expect(await user.json()).toEqual({ ok: false, error: "can't enqueue a QUEUED task" })
  expect(log).not.toHaveBeenCalled()

  const bug = await app.request('/bug')
  expect(bug.status).toBe(500)
  expect(await bug.json()).toEqual({ ok: false, error: 'x is undefined' })
  expect(log).toHaveBeenCalledOnce()
  log.mockRestore()
})
