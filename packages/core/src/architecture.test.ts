import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DIAGRAMS = join(ROOT, 'docs', 'architecture')

const diagrams = readdirSync(DIAGRAMS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)

interface Source {
  path: string
  line?: number
  end_line?: number
}

/** every entry of the `sources` lists in `value`, whatever the diagram's type calls its parts */
function cited(value: unknown): Source[] {
  if (Array.isArray(value)) return value.flatMap(cited)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, v]) =>
    key === 'sources' ? (v as Source[]) : cited(v),
  )
}

/** the text of `path` at `commit`; null = the commit has no such file */
const at = (commit: string, path: string) => {
  try {
    return execFileSync('git', ['show', `${commit}:${path}`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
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
    const paths = cited(JSON.parse(readFileSync(file, 'utf8'))).map((s) => s.path)
    expect(paths.length).toBeGreaterThan(0)
    expect([...new Set(paths)].filter((p) => !isFile(p))).toEqual([])
  })
  // the site links each source at the pinned commit; a shallow clone may not have it
  it.each(diagrams)('%s links to files and lines its pinned commit has', (name, ctx) => {
    const diagram = JSON.parse(readFileSync(join(DIAGRAMS, name, 'candidate.json'), 'utf8'))
    const { revision } = diagram.meta.repository
    if (at(revision, 'package.json') === null)
      return ctx.skip('the pinned commit is not in this clone')
    const broken = cited(diagram).filter((s) => {
      const text = at(revision, s.path)
      const from = s.line ?? 1
      const to = s.end_line ?? from
      return text === null || from > to || to > text.trimEnd().split('\n').length
    })
    expect(broken).toEqual([])
  })
})
