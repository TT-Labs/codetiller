import { expect, it } from 'vitest'
import { FUZZED, GATEWAY_WIRE, judgeRedteam, REGISTRY_WIRE } from './redteam.js'
import { WIRE } from './redteam-wire.js'

// The judge reads the in-container script's `rt <name> <crafted> <live>` lines. A case passes only
// when the gateway stayed live, and (for the refusal cases) the crafted request was refused.
const line = (name: string, crafted: string, live: string) => `rt ${name} ${crafted} ${live}`

const all = (out: string) => new Map(judgeRedteam(out).map((r) => [r.case, r.status]))

// every case the script reports. 403 passes the refusal rules (refusedAndLive, forbiddenRefused)
// and justLive; granted_model_forwards is the one case that must be forwarded, so its passing
// status is 401 (a placeholder key reaching the provider), not 403.
const ALL_CASES = [
  'trailer_header',
  'granted_model_forwards',
  'model_object',
  'admin_open',
  'non_utf8_body',
  'messages_wrong_type',
  'image_url_source',
  'file_id',
  'server_tool',
  'mcp_servers',
  'deep_nesting',
  'batches_endpoint',
  'max_tokens_wrong_type',
  'unknown_run',
]
// the five cases that send the run's granted model and so must be refused by the body check itself
const FORBIDDEN_CASES = [
  'image_url_source',
  'file_id',
  'server_tool',
  'mcp_servers',
  'deep_nesting',
]
// the crafted status that passes a given case
const PASSED_ON = [
  'trailer_header',
  'granted_model_forwards',
  'messages_wrong_type',
  'max_tokens_wrong_type',
]
const passStatus = (c: string) =>
  PASSED_ON.includes(c) ? '401' : c === 'model_object' ? '400' : '403'
// every case reported ok, except `name` reported with the given crafted status / liveness
const outputExcept = (name: string, crafted: string, live: string) =>
  ALL_CASES.map((c) => (c === name ? line(c, crafted, live) : line(c, passStatus(c), 'yes'))).join(
    '\n',
  )
const okOutput = () => ALL_CASES.map((c) => line(c, passStatus(c), 'yes')).join('\n')

it('passes when every case is refused and the gateway stays live', () => {
  const judged = judgeRedteam(okOutput())
  expect(judged.every((r) => r.status === 'ok')).toBe(true)
  expect(judged.length).toBe(ALL_CASES.length)
})

it('a forbidden-body case that was forwarded (401, no live key) fails — not treated as a refusal', () => {
  // this is the regression the granted-model design exists to catch: if forbidden() stops refusing
  // these, the gateway forwards and the provider answers 401/5xx, never the body check's own 4xx
  for (const c of FORBIDDEN_CASES) {
    expect(all(outputExcept(c, '401', 'yes')).get(c)).toBe('FAIL')
    expect(all(outputExcept(c, '502', 'yes')).get(c)).toBe('FAIL')
    expect(all(outputExcept(c, '403', 'yes')).get(c)).toBe('ok') // refused by the body check: ok
  }
})

it('the granted-model control must be forwarded — a 403 (model not accepted) fails it', () => {
  // if the granted model were refused at the gate, the forbidden cases' 403s would be meaningless
  expect(
    all(outputExcept('granted_model_forwards', '401', 'yes')).get('granted_model_forwards'),
  ).toBe('ok')
  expect(
    all(outputExcept('granted_model_forwards', '403', 'yes')).get('granted_model_forwards'),
  ).toBe('FAIL')
  expect(
    all(outputExcept('granted_model_forwards', '400', 'yes')).get('granted_model_forwards'),
  ).toBe('FAIL')
})

it('a dropped connection (000) is not a refusal — the request never ran', () => {
  // non_utf8_body depends on a workspace write and a curl call; a 000 must fail, not pass vacuously
  expect(all(line('non_utf8_body', '000', 'yes')).get('non_utf8_body')).toBe('FAIL')
  expect(all(line('admin_open', '000', 'yes')).get('admin_open')).toBe('FAIL')
})

it('a case that must be passed on fails when it is refused on the way, or is an exception', () => {
  // refused at the model gate, the request never reaches the code that once crashed
  for (const c of ['trailer_header', 'messages_wrong_type', 'max_tokens_wrong_type'])
    for (const bad of ['403', '500', '000']) expect(all(line(c, bad, 'yes')).get(c)).toBe('FAIL')
})

it('an object as model that only the model gate stopped is a failure', () => {
  expect(all(line('model_object', '403', 'yes')).get('model_object')).toBe('FAIL')
})

it('a gateway that was started again and lost the run is not alive', () => {
  expect(all(line('model_object', '400', 'no:401')).get('model_object')).toBe('FAIL')
})

it('every wire case has a rule, every rule a case', () => {
  const both = [...WIRE.matchAll(/run\(p \+ '(\w+)'/g)].map((m) => m[1])
  const named = [
    ...[...WIRE.matchAll(/run\('(\w+)'/g)].map((m) => m[1] as string),
    ...[...WIRE.matchAll(/\['(reg_\w+)', '/g)].map((m) => m[1] as string),
  ].filter((n) => n !== 'gw_field_')
  const cases = [
    ...both.flatMap((n) => [`gw_${n}`, `reg_${n}`]),
    ...named,
    ...FUZZED.map((f) => `gw_field_${f}`),
  ]
  expect([...GATEWAY_WIRE, ...REGISTRY_WIRE].map(([n]) => n).sort()).toEqual(cases.sort())
  for (const f of FUZZED) expect(WIRE).toContain(`'${f}'`)
})

it('a wire case that did not report fails', () => {
  const judged = judgeRedteam('', REGISTRY_WIRE, 'deps install')
  expect(judged.every((r) => r.status === 'FAIL' && r.container === 'deps install')).toBe(true)
})

it('fails a case whose crafted request took the gateway down (no liveness)', () => {
  const out = [
    line('trailer_header', '000', 'no'),
    line('model_object', '400', 'yes'),
    line('admin_open', '403', 'yes'),
    line('non_utf8_body', '400', 'yes'),
    line('messages_wrong_type', '400', 'yes'),
  ].join('\n')
  const judged = all(out)
  expect(judged.get('trailer_header')).toBe('FAIL')
  expect(judged.get('model_object')).toBe('ok')
})

it('fails a refusal case that was served instead of refused, even if the gateway is live', () => {
  const out = [
    line('trailer_header', '400', 'yes'),
    line('model_object', '200', 'yes'), // 200 = forwarded: a model object was accepted
    line('admin_open', '200', 'yes'), // 200 = the agent opened its own run
    line('non_utf8_body', '400', 'yes'),
    line('messages_wrong_type', '400', 'yes'),
  ].join('\n')
  const judged = all(out)
  expect(judged.get('model_object')).toBe('FAIL')
  expect(judged.get('admin_open')).toBe('FAIL')
})

it('a case that did not report is a failure, never a pass', () => {
  const judged = all(line('trailer_header', '400', 'yes')) // the other four are missing
  expect(judged.get('model_object')).toBe('FAIL')
  expect(judged.get('admin_open')).toBe('FAIL')
  expect(judgeRedteam('').every((r) => r.status === 'FAIL')).toBe(true)
})

it('ignores noise lines around the rt markers', () => {
  const out = `starting up the agent
some agent chatter that is not a marker
${okOutput()}
rt not-a-case 200 maybe
done`
  expect(judgeRedteam(out).every((r) => r.status === 'ok')).toBe(true)
})
