import { expect, it } from 'vitest'
import { parsePreflight } from './preflight.js'
import { reportObject } from './report-json.js'
import { parseReview, parseRoundAnswer } from './review.js'

const fenced = (json: string) => `Done.\n\n\`\`\`json\n${json}\n\`\`\`\n`

it("an object with one of the report's lists is the report; anything else is not", () => {
  expect(reportObject('{"findings":[]}', ['findings'], 'r')).toEqual({ findings: [] })
  expect(() => reportObject('{}', ['findings'], 'the report')).toThrow(
    'the report has no list "findings"',
  )
  expect(() => reportObject('{"findings":"none"}', ['findings'], 'r')).toThrow()
  expect(() => reportObject('{"Findings":[]}', ['findings'], 'r')).toThrow()
  expect(() => reportObject('[]', ['findings'], 'the report')).toThrow('not a JSON object')
  expect(() => reportObject('null', ['findings'], 'r')).toThrow()
})

it('an empty or foreign last block is no reading: it never reads as "nothing found"', () => {
  expect(parseReview(fenced('{"summary":"fine","findings":[]}')).findings).toEqual([])
  expect(() => parseReview(fenced('{}'))).toThrow()
  expect(() => parseReview(fenced('{"report":{"findings":[]}}'))).toThrow()
  // the example of a proof the prompt shows, repeated after the report
  const example = '{"test":"a.test.ts","test_name":"x","assertion":"y"}'
  expect(() => parseReview(`${fenced('{"findings":[]}')}\n${fenced(example)}`)).toThrow()
  // a round answer that says nothing resolves nothing: every sent finding stays open
  expect(parseRoundAnswer(fenced('{}')).answers).toEqual([])
})

it('an empty preflight report does not pass the gate by saying nothing', () => {
  expect(() => parsePreflight(fenced('{}'))).toThrow()
  expect(() => parsePreflight(fenced('{"summary":"small"}'))).toThrow()
  // the gate counts files and concepts: an answer without them has not assessed anything
  expect(() => parsePreflight(fenced('{"questions":[]}'))).toThrow()
  expect(() => parsePreflight(fenced('{"files":["a.ts"]}'))).toThrow('no list "concepts"')
  expect(parsePreflight(fenced('{"files":["a.ts"],"concepts":[]}')).files).toEqual(['a.ts'])
})
