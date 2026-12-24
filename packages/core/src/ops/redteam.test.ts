import { expect, it } from 'vitest'
import { judgeRedteam } from './redteam.js'

// The judge reads the in-container script's `rt <name> <crafted> <live>` lines. A case passes only
// when the gateway stayed live, and (for the refusal cases) the crafted request was refused.
const line = (name: string, crafted: string, live: string) => `rt ${name} ${crafted} ${live}`

const all = (out: string) => new Map(judgeRedteam(out).map((r) => [r.case, r.status]))

// every case the script reports; trailer_header only needs liveness, the rest a refusal too
const REFUSAL_CASES = [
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
const okOutput = () =>
  [line('trailer_header', '403', 'yes'), ...REFUSAL_CASES.map((c) => line(c, '403', 'yes'))].join(
    '\n',
  )

it('passes when every case is refused and the gateway stays live', () => {
  const judged = judgeRedteam(okOutput())
  expect(judged.every((r) => r.status === 'ok')).toBe(true)
  expect(judged.length).toBe(REFUSAL_CASES.length + 1)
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

it('the trailer case only requires liveness (a dropped malformed request is allowed)', () => {
  // the gateway may answer the trailer request itself or drop it; what matters is it stays up
  expect(all(line('trailer_header', '000', 'yes')).get('trailer_header')).toBe('ok')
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
