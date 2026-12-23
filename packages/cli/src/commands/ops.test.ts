import { UserError } from '@codetiller/core'
import { expect, it } from 'vitest'
import { uiPort, uiSite } from './ops.js'

it('`tiller ui --url` and `--port` that cannot be one are user errors, said before anything starts', () => {
  expect(uiSite(undefined)).toBeUndefined()
  expect(uiSite('https://tiller.example.com/')?.host).toBe('tiller.example.com')
  expect(uiSite('http://10.0.0.5:8080')?.origin).toBe('http://10.0.0.5:8080')
  for (const bad of ['tiller.example.com', 'localhost:4317', '', 'ftp://x'])
    expect(() => uiSite(bad)).toThrow(UserError)
  expect(uiPort('4317')).toBe(4317)
  for (const bad of ['', 'http', '-1', '70000', '43.17'])
    expect(() => uiPort(bad)).toThrow(UserError)
})
