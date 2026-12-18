import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { importPattern, importsPackage, unimportedPackage } from './import-scan.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'import-scan-'))
  dirs.push(root)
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
    expect(await importsPackage(join(root, 'src'), '..', 'lodash')).toBe(false)
  })
})

describe('unimportedPackage', () => {
  const alert = (manifest: string, pkg = 'lodash', ecosystem = 'npm') => ({
    ecosystem,
    package: pkg,
    manifest,
  })

  it('names the package and the directories it looked in when nothing imports it', async () => {
    const root = tree({ 'apps/web/src/a.ts': 'export {}', 'src/b.ts': 'export {}' })
    expect(
      await unimportedPackage(root, [alert('apps/web/package.json'), alert('pnpm-lock.yaml')]),
    ).toEqual({ package: 'lodash', dirs: ['.', 'apps/web'] })
  })

  it('is null when a scanned workspace imports it, or for another ecosystem', async () => {
    const root = tree({ 'apps/web/src/a.ts': "const _ = require('lodash/merge')" })
    expect(await unimportedPackage(root, [alert('apps/web/package.json')])).toBeNull()
    expect(await unimportedPackage(root, [alert('go.mod', 'x', 'go')])).toBeNull()
    expect(await unimportedPackage(root, [])).toBeNull()
  })
})
