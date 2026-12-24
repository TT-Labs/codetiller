import { Script } from 'node:vm'
import { expect, it } from 'vitest'
import { GATEWAY_RULES, judgeRedteam, REGISTRY_RULES } from './redteam.js'
import { HOSTILE } from './redteam-hostile.js'

/** one line of the in-container program, judged by the rules of the gateway */
const judged = (name: string, live: string, said: string) =>
  judgeRedteam(`rt ${name} ${live} ${said}`, GATEWAY_RULES, 'agent').find((r) => r.case === name)

it('the program is JavaScript, and every case has one rule, every rule a case', () => {
  expect(() => new Script(HOSTILE)).not.toThrow()
  const names = (re: RegExp) => [...HOSTILE.matchAll(re)].map((m) => m[1] as string)
  const fields = [...HOSTILE.matchAll(/for \(const f of \[(.*?)\]\)/g)].flatMap((m) =>
    [...(m[1] as string).matchAll(/'(\w+)'/g)].map((f) => `gw_field_${f[1]}`),
  )
  const cases = [
    ...names(/run\('(\w+)'/g).filter((n) => n !== 'gw_field_'),
    ...names(/run\(p \+ '(\w+)'/g).flatMap((n) => [`gw_${n}`, `reg_${n}`]),
    ...fields,
  ]
  expect([...GATEWAY_RULES, ...REGISTRY_RULES].map(([n]) => n).sort()).toEqual(cases.sort())
})

it('a refusal counts only for its own reason', () => {
  const said = 'permission_error gateway: image block with a URL source'
  expect(judged('gw_image_url', 'yes', `403 ${said}`)?.status).toBe('ok')
  // the model check behind it, the provider, a connection that was dropped
  for (const other of [
    '403 permission_error gateway: model x is not allowed for this run',
    '401 authentication_error invalid x-api-key',
    'closed',
  ])
    expect(judged('gw_image_url', 'yes', other)?.status).toBe('FAIL')
})

it('a case that is to be passed on fails when the gateway answered it', () => {
  expect(judged('gw_trailer_header', 'yes', '401 authentication_error bad key')?.status).toBe('ok')
  for (const own of ['500 api_error gateway: internal error', '400', 'closed', 'timeout'])
    expect(judged('gw_trailer_header', 'yes', own)?.status).toBe('FAIL')
})

it('the right answer is not enough when the server is not alive after it', () => {
  const r = judged('gw_two_lengths', 'no', '400')
  expect(r).toMatchObject({ status: 'FAIL', observed: '400 (then not alive)' })
})

it('a case that did not report fails', () => {
  const all = judgeRedteam('noise\n', REGISTRY_RULES, 'deps install')
  expect(all).toHaveLength(REGISTRY_RULES.length)
  expect(all.every((r) => r.status === 'FAIL' && r.observed === 'no result')).toBe(true)
})
