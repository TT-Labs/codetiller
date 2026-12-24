import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { parseYaml, yamlDocuments } from './yaml.js'

it('reads what the parser reads, and refuses what it refuses', () => {
  for (const text of ['', '# only a comment\n', 'a: 1\nb: [x, {c: 2}]\n', '- &a {k: v}\n- *a\n'])
    expect(parseYaml(text), text).toEqual(parse(text))
  for (const text of ['a: 1\na: 2\n', 'x: {b: 1, b: 2}\n', 'a: [\n', '---\na: 1\n---\nb: 1\n']) {
    expect(() => parse(text), text).toThrow()
    expect(() => parseYaml(text), text).toThrow()
  }
  // the same key in two documents is no key given twice
  expect(yamlDocuments('a: 1\n---\na: 2\n').map((d) => d.toJS())).toEqual([{ a: 1 }, { a: 2 }])
})

it('takes no quadratic time on a map of many keys, and refuses a file full of aliases', () => {
  const keys = Array.from({ length: 200_000 }, (_, i) => `k${i}`).join(',')
  // the parser's own search for a key given twice takes minutes on this one
  const started = Date.now()
  expect(Object.keys(parseYaml(`{${keys}}`) as object)).toHaveLength(200_000)
  expect(Date.now() - started).toBeLessThan(10_000)
  // a list as a key, made a string again at every level: 8 KB took seconds, 32 KB a minute
  const deep = `x: ${'{'.repeat(90)}[${'1,'.repeat(20_000)}1]${': 1}'.repeat(90)}`
  expect(() => parseYaml(deep)).toThrow('a key is not a plain value')
  expect(() => parseYaml(`${'['.repeat(100)}1${']'.repeat(100)}`)).not.toThrow()
  expect(() => parseYaml(`${'['.repeat(101)}1${']'.repeat(101)}`)).toThrow('nested too deep')
  expect(() => parseYaml(`- &a 1\n${'- *a\n'.repeat(1001)}`)).toThrow('too many YAML aliases')
})
