import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../util/temp-dir.testing.js'
import {
  importPattern,
  importsPackage,
  lastSaidNotImported,
  notImportedEvent,
  nowImportedEvent,
  scanImports,
} from './import-scan.js'
import type { Said } from './model.js'

function tree(files: Record<string, string>): string {
  const root = tempDir('import-scan-')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

describe('importPattern', () => {
  it.each([
    "import _ from 'lodash'",
    'import { merge } from "lodash"',
    "import merge from 'lodash/merge'",
    "export * from 'lodash/fp/merge.js'",
    "import 'lodash'",
    "import type { X } from 'lodash'",
    "const _ = require('lodash')",
    'const _ = require ( "lodash/merge" )',
    "const m = await import('lodash')",
    'const m = await import(`lodash/merge`)',
    "import _ = require('lodash')",
    "import {\n  merge,\n} from 'lodash'",
  ])('finds %s', (src) => {
    expect(importPattern('lodash').test(src)).toBe(true)
  })

  it.each([
    "import x from 'lodash-es'",
    "import x from 'lodash.merge'",
    "import x from '@types/lodash'",
    "import x from './lodash'",
    "const lodash = 'lodash'",
    '"lodash": "^4.17.20"',
  ])('does not take %s for it', (src) => {
    expect(importPattern('lodash').test(src)).toBe(false)
  })

  it('reads a scoped name literally', () => {
    const p = importPattern('@babel/core')
    expect(p.test("import { transform } from '@babel/core'")).toBe(true)
    expect(p.test("require('@babel/core/lib/config')")).toBe(true)
    expect(p.test("import x from '@babel/core-js'")).toBe(false)
    expect(p.test("import x from '@babelxcore'")).toBe(false)
  })
})

describe('importsPackage', () => {
  it('finds an import in a nested source file, of each JS/TS kind', async () => {
    for (const file of ['src/a.ts', 'lib/a.mjs', 'a.cjs', 'web/App.tsx', 'x.jsx', 'y.mts']) {
      const root = tree({ 'package.json': '{}', [file]: "import x from 'lodash'\n" })
      expect(await importsPackage(root, '.', 'lodash')).toBe(true)
    }
  })

  it('is false without an import: the manifest, other files and other packages do not count', async () => {
    const root = tree({
      'package.json': '{"dependencies":{"lodash":"4.17.20"}}',
      'README.md': "import _ from 'lodash'",
      'src/a.ts': "import x from 'lodash-es'\n",
    })
    expect(await importsPackage(root, '.', 'lodash')).toBe(false)
  })

  it('ignores node_modules, dist and test fixtures', async () => {
    const root = tree({
      'node_modules/x/index.js': "require('lodash')",
      'dist/index.js': "require('lodash')",
      'test/fixtures/a.ts': "import _ from 'lodash'",
      'src/__fixtures__/a.ts': "import _ from 'lodash'",
      'src/a.ts': 'export {}',
    })
    expect(await importsPackage(root, '.', 'lodash')).toBe(false)
  })

  it("scans the manifest's workspace only", async () => {
    const root = tree({
      'apps/web/package.json': '{}',
      'apps/web/src/a.ts': 'export {}',
      'apps/api/src/a.ts': "import { parse } from '@scope/pkg/sub'",
    })
    expect(await importsPackage(root, 'apps/web', '@scope/pkg')).toBe(false)
    expect(await importsPackage(root, 'apps/api', '@scope/pkg')).toBe(true)
    expect(await importsPackage(root, '.', '@scope/pkg')).toBe(true)
  })

  it('follows no link and reads nothing outside the work tree', async () => {
    const outside = tree({ 'a.ts': "import _ from 'lodash'" })
    const root = tree({ 'src/a.ts': 'export {}' })
    symlinkSync(outside, join(root, 'src', 'linked'))
    symlinkSync(join(outside, 'a.ts'), join(root, 'src', 'b.ts'))
    expect(await importsPackage(root, '.', 'lodash')).toBe(false)
  })

  it('has no answer when the scan cannot run: never "nothing imports it"', async () => {
    const root = tree({ 'src/a.ts': 'export {}', pkg: 'a file' })
    // outside the work tree
    expect(await importsPackage(join(root, 'src'), '..', 'lodash')).toBeNull()
    expect(await importsPackage(root, '/etc', 'lodash')).toBeNull()
    // a directory that is not there, or not a directory
    expect(await importsPackage(root, 'gone', 'lodash')).toBeNull()
    expect(await importsPackage(root, 'pkg', 'lodash')).toBeNull()
    // a name that only starts with dots is inside
    mkdirSync(join(root, '..x'))
    expect(await importsPackage(root, '..x', 'lodash')).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0)(
    'has no answer when a directory below cannot be read',
    async () => {
      const root = tree({ 'src/a.ts': 'export {}', 'lib/b.ts': 'export {}' })
      chmodSync(join(root, 'lib'), 0)
      try {
        expect(await importsPackage(root, '.', 'lodash')).toBeNull()
      } finally {
        chmodSync(join(root, 'lib'), 0o755)
      }
    },
  )
})

describe('scanImports', () => {
  const alert = (manifest: string, pkg = 'lodash', ecosystem = 'npm') => ({
    ecosystem,
    package: pkg,
    manifest,
  })

  it('names the package and the directories it looked in when nothing imports it', async () => {
    const root = tree({ 'apps/web/src/a.ts': 'export {}', 'src/b.ts': 'export {}' })
    expect(
      await scanImports(root, [alert('apps/web/package.json'), alert('pnpm-lock.yaml')]),
    ).toEqual({ package: 'lodash', dirs: ['.', 'apps/web'], imported: false })
  })

  it('says imported when a scanned workspace imports it', async () => {
    const root = tree({ 'apps/web/src/a.ts': "const _ = require('lodash/merge')" })
    expect(await scanImports(root, [alert('apps/web/package.json')])).toEqual({
      package: 'lodash',
      dirs: ['apps/web'],
      imported: true,
    })
  })

  it('has no answer for another ecosystem, no alerts, or a workspace it cannot scan', async () => {
    const root = tree({ 'apps/web/src/a.ts': 'export {}' })
    expect(await scanImports(root, [alert('go.mod', 'x', 'go')])).toBeNull()
    expect(await scanImports(root, [])).toBeNull()
    // one workspace scanned without an import, the other not there: no answer, no note
    expect(
      await scanImports(root, [alert('apps/web/package.json'), alert('apps/gone/package.json')]),
    ).toBeNull()
    expect(await scanImports(root, [alert('../other/package.json')])).toBeNull()
    // an import found in one is an answer whatever the other
    writeFileSync(join(root, 'apps/web/src/a.ts'), "import 'lodash'")
    expect(
      (await scanImports(root, [alert('apps/web/package.json'), alert('apps/gone/package.json')]))
        ?.imported,
    ).toBe(true)
  })
})

describe('lastSaidNotImported', () => {
  const not = (name: string) => notImportedEvent({ package: name, dirs: ['.'] })
  const now = (name: string) => nowImportedEvent({ package: name, dirs: ['.'] })
  // whatever the words
  const e = (said: Said) => ({ cause: said.cause, detail: said.detail ?? null, text: 'x' })
  it('reads the last word of the timeline on the package, by its cause', () => {
    expect(lastSaidNotImported([], 'lodash')).toBeUndefined()
    expect(lastSaidNotImported([e(not('lodash'))], 'lodash')).toBe(true)
    expect(lastSaidNotImported([e(not('lodash')), e(now('lodash'))], 'lodash')).toBe(false)
    expect(lastSaidNotImported([e(not('lodash')), e(now('qs'))], 'lodash')).toBe(true)
    expect(lastSaidNotImported([e(not('lodash-es'))], 'lodash')).toBeUndefined()
    // the text of another entry is not read
    const other = { cause: null, detail: null, text: 'lodash is not imported: x' }
    expect(lastSaidNotImported([other], 'lodash')).toBeUndefined()
  })
})

it('a manifest directory that is a link, or below one, is not scanned', async () => {
  const outside = tempDir('tiller-import-out-')
  mkdirSync(join(outside, 'sub'))
  writeFileSync(join(outside, 'a.ts'), "import 'left-pad'")
  writeFileSync(join(outside, 'sub', 'a.ts'), "import 'left-pad'")
  const ws = tempDir('tiller-import-ws-')
  symlinkSync(outside, join(ws, 'web'))
  expect(await importsPackage(ws, 'web', 'left-pad')).toBeNull()
  expect(await importsPackage(ws, 'web/sub', 'left-pad')).toBeNull()
})
