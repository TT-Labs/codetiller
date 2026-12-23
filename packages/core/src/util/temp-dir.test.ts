import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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

it('a directory without write permission is removed too, and nothing a link in it points at', () => {
  let dir = ''
  const kept = tempDir('tiller-temp-')
  writeFileSync(join(kept, 'f'), '')
  chmodSync(kept, 0o500)
  onTestFinished(() => {
    expect(existsSync(dir)).toBe(false)
    expect(statSync(kept).mode & 0o777).toBe(0o500)
    expect(existsSync(join(kept, 'f'))).toBe(true)
  })
  dir = tempDir('tiller-temp-')
  mkdirSync(join(dir, 'a', 'b'), { recursive: true })
  writeFileSync(join(dir, 'a', 'b', 'f'), '')
  symlinkSync(kept, join(dir, 'a', 'link'))
  chmodSync(join(dir, 'a', 'b'), 0o000)
  chmodSync(join(dir, 'a'), 0o500)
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
