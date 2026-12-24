import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { pipeAt } from './pipe.testing.js'
import { readInside, readRegular } from './read.js'

const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 'tiller-read-'))
  onTestFinished(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const text = (r: Awaited<ReturnType<typeof readRegular>>) =>
  'bytes' in r ? r.bytes.toString('utf8') : r

it('reads a regular file whole, up to the limit and never a part of a larger one', async () => {
  const f = join(dir(), 'f')
  writeFileSync(f, '')
  expect(text(await readRegular(f, 10))).toBe('')
  writeFileSync(f, '0123456789')
  expect(text(await readRegular(f, 10))).toBe('0123456789')
  expect(await readRegular(f, 9)).toEqual({ refused: 'larger than 9 bytes' })
  // a sparse file: its length counts, nothing of it is held
  truncateSync(f, 2 ** 40)
  expect(await readRegular(f, 1000)).toEqual({ refused: 'larger than 1000 bytes' })
})

it('refuses what is no regular file, without waiting on it', async () => {
  const d = dir()
  writeFileSync(join(d, 'f'), 'x')
  symlinkSync(join(d, 'f'), join(d, 'link'))
  symlinkSync('/dev/zero', join(d, 'zero'))
  mkdirSync(join(d, 'sub'))
  pipeAt(join(d, 'pipe'))
  expect(await readRegular(join(d, 'link'), 10)).toEqual({ refused: 'a link' })
  expect(await readRegular(join(d, 'zero'), 10)).toEqual({ refused: 'a link' })
  expect(await readRegular('/dev/zero', 10)).toEqual({ refused: 'not a regular file' })
  expect(await readRegular(join(d, 'sub'), 10)).toEqual({ refused: 'not a regular file' })
  expect(await readRegular(join(d, 'pipe'), 10)).toEqual({ refused: 'not a regular file' })
  expect(await readRegular(join(d, 'none'), 10)).toEqual({ refused: 'missing' })
})

it('in a tree, follows a link that stays in it and none that leads out', async () => {
  const outside = dir()
  writeFileSync(join(outside, 'f'), 'secret')
  const tree = dir()
  mkdirSync(join(tree, 'a'))
  writeFileSync(join(tree, 'a', 'f'), 'own')
  symlinkSync('a', join(tree, 'in'))
  symlinkSync('a/f', join(tree, 'l'))
  symlinkSync(outside, join(tree, 'out'))
  symlinkSync(join(outside, 'f'), join(tree, 'o'))
  pipeAt(join(tree, 'a', 'pipe'))
  symlinkSync('a/pipe', join(tree, 'p'))
  for (const own of ['a/f', 'in/f', 'l']) expect(text(await readInside(tree, own, 10))).toBe('own')
  for (const out of ['out/f', 'o', '../x', '..'])
    expect(await readInside(tree, out, 10)).toHaveProperty('refused')
  expect(await readInside(tree, 'out/f', 10)).toEqual({ refused: 'outside the tree' })
  expect(await readInside(tree, 'p', 10)).toEqual({ refused: 'not a regular file' })
})
