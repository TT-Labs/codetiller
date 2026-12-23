import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DIAGRAMS = join(ROOT, 'docs', 'architecture')

const diagrams = readdirSync(DIAGRAMS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)

/** the paths of every `sources` list in `value`, whatever the diagram's type calls its parts */
function cited(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(cited)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, v]) =>
    key === 'sources' ? (v as { path: string }[]).map((s) => s.path) : cited(v),
  )
}

const isFile = (path: string) =>
  statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile() ?? false

// Archify checks the references too, but only when a person rebuilds a diagram, and at the commit
// the diagram pins. Lines may drift until then; a file that moved is said here.
describe('the architecture diagrams', () => {
  it('are found', () => {
    expect(diagrams).toEqual(expect.arrayContaining(['architecture', 'pipeline', 'states']))
  })

  it.each(diagrams)('%s cites only files that exist', (name) => {
    const file = join(DIAGRAMS, name, 'candidate.json')
    const paths = cited(JSON.parse(readFileSync(file, 'utf8')))
    expect(paths.length).toBeGreaterThan(0)
    expect([...new Set(paths)].filter((p) => !isFile(p))).toEqual([])
  })
})
