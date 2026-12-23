import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { sharedTempDirs, tempDir } from './temp-dir.testing.js'

it('a temporary directory is there for its test and gone after it', () => {
  let dir = ''
  // registered first, so run last: after the directory's own clean-up
  onTestFinished(() => expect(existsSync(dir)).toBe(false))
  dir = tempDir('tiller-temp-')
  writeFileSync(join(dir, 'f'), '')
  expect(existsSync(dir)).toBe(true)
})

describe('shared by the tests of a describe', () => {
  let dir = ''
  // registered first, so run last
  afterAll(() => expect(existsSync(dir)).toBe(false))
  const shared = sharedTempDirs()
  beforeAll(() => {
    dir = shared('tiller-temp-')
  })
  it('is there for the first', () => expect(existsSync(dir)).toBe(true))
  it('and for the next', () => expect(existsSync(dir)).toBe(true))
})
