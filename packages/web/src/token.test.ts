// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'

const load = () => import('./token')

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  history.replaceState(null, '', '/')
})

it('takes the token from the link once, keeps it, and removes it from the address', async () => {
  history.replaceState(null, '', '/tasks/T-1?tab=diff#token=s3cret')
  const { authHeaders } = await load()
  expect(authHeaders()).toEqual({ 'x-tiller-token': 's3cret' })
  expect(localStorage.getItem('tiller-token')).toBe('s3cret')
  expect(location.pathname + location.search + location.hash).toBe('/tasks/T-1?tab=diff')
})

it("a token in the query is not read (it would be in a proxy's log); another fragment stays", async () => {
  history.replaceState(null, '', '/tasks/T-1?token=s3cret#run-2')
  const { authHeaders } = await load()
  expect(authHeaders()).toEqual({})
  expect(localStorage.getItem('tiller-token')).toBeNull()
  expect(location.hash).toBe('#run-2')
})

it('uses the stored token on a later visit; without one it sends no header', async () => {
  expect((await load()).authHeaders()).toEqual({})
  vi.resetModules()
  localStorage.setItem('tiller-token', 'kept')
  expect((await load()).authHeaders()).toEqual({ 'x-tiller-token': 'kept' })
})

it('a token typed by hand is trimmed and stored', async () => {
  const { authHeaders, setToken } = await load()
  setToken('  pasted \n')
  expect(authHeaders()).toEqual({ 'x-tiller-token': 'pasted' })
  expect(localStorage.getItem('tiller-token')).toBe('pasted')
})

it('works where storage is refused (private mode): the token lives as long as the page', async () => {
  const refuse = () => {
    throw new Error('denied')
  }
  const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse)
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse)
  history.replaceState(null, '', '/#token=once')
  const { authHeaders } = await load()
  expect(authHeaders()).toEqual({ 'x-tiller-token': 'once' })
  get.mockRestore()
  set.mockRestore()
})
