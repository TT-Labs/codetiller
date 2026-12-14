import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

/**
 * The directories of this package, lowest first: a file imports from its own directory and
 * from the ones above it in this list, never from one below. A new directory is added here.
 */
const LAYERS = [
  'util',
  'config',
  'profile',
  'score',
  'sandbox',
  'agents',
  'workspace',
  'transcript',
  'verify',
  'context',
  'store',
  'factory',
  'evals',
  'ops',
]

const SRC = fileURLToPath(new URL('.', import.meta.url))

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')
        ? [join(dir, e.name)]
        : [],
  )

it('imports inside core go one way', () => {
  const dirs = readdirSync(SRC, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  expect(dirs.sort()).toEqual([...LAYERS].sort())

  const upward: string[] = []
  for (const layer of LAYERS) {
    for (const file of sources(join(SRC, layer))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/from '((?:\.\.\/)+)([a-z]+)\//g)) {
        const target = m[2] as string
        // `../` inside a nested directory (evals/report → evals/dataset) stays in the layer
        const depth = relative(SRC, file).split('/').length - 1
        if ((m[1] as string).length / 3 !== depth) continue
        if (LAYERS.indexOf(target) > LAYERS.indexOf(layer))
          upward.push(`${relative(SRC, file)} → ${target}`)
      }
    }
  }
  expect(upward).toEqual([])
})
