import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { mcpToken } from './mcp.js'

it('the token comes from TILLER_TOKEN, else from the file of `tiller ui`; none is made', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tiller-mcp-token-'))
  const file = join(dir, 'ui-token')
  expect(() => mcpToken(file, {})).toThrow(/no API token: .*ui-token is missing.*TILLER_TOKEN/)
  await writeFile(file, 'abc123\n')
  expect(mcpToken(file, {})).toBe('abc123')
  expect(mcpToken(file, { TILLER_TOKEN: ' from-env ' })).toBe('from-env')
})

it('every install block of docs/mcp.md creates the directory it writes the skill into', () => {
  const doc = readFileSync(
    fileURLToPath(new URL('../../../../docs/mcp.md', import.meta.url)),
    'utf8',
  )
  const blocks = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1] as string)
  const writes = blocks.filter((b) => /--skill > /.test(b))
  expect(writes.length).toBeGreaterThanOrEqual(3)
  for (const b of writes)
    for (const [, dir] of b.matchAll(/--skill > (\S+)\/SKILL\.md/g))
      expect([dir, b]).toEqual([dir, expect.stringContaining(`mkdir -p ${dir}\n`)])
})
