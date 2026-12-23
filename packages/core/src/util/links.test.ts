import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { linkFree } from './links.js'
import { tempDir } from './temp-dir.testing.js'

it('a path is link-free when no part of it, the last included, is a link', async () => {
  const root = tempDir('tiller-links-')
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, 'a', 'b', 'f'), '')
  symlinkSync(tmpdir(), join(root, 'out'))
  symlinkSync(join(root, 'a', 'b', 'f'), join(root, 'a', 'l'))
  expect(await linkFree(root, 'a/b/f')).toBe(true)
  // parts that do not exist are no link
  expect(await linkFree(root, 'a/new/f')).toBe(true)
  expect(await linkFree(root, 'out/f')).toBe(false)
  expect(await linkFree(root, 'a/l')).toBe(false)
  for (const bad of ['', 'a/../out', './a', 'a//b']) expect(await linkFree(root, bad)).toBe(false)
})
