import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
