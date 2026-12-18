import { describe, expect, it } from 'vitest'
import { factoryBuild, factoryVersion } from './version.js'

const checkout = async () => ({ commit: 'abc123', dirty: true })

describe('factory version', () => {
  it('is the version a release stamps, the one `tiller --version` prints', () => {
    expect(factoryVersion({ TILLER_VERSION: '0.1.17' })).toBe('0.1.17')
    expect(factoryVersion({})).toBe('dev')
    expect(factoryVersion({ TILLER_VERSION: '' })).toBe('dev')
  })

  it('a release image records its stamped version and commit, not package.json or git', async () => {
    expect(
      await factoryBuild(checkout, { TILLER_VERSION: '0.1.17', TILLER_COMMIT: 'f00d' }),
    ).toEqual({ version: '0.1.17', commit: 'f00d', dirty: false })
  })

  it('a release without a stamped commit records none (no .git in the image)', async () => {
    expect(await factoryBuild(async () => null, { TILLER_VERSION: '0.1.17' })).toEqual({
      version: '0.1.17',
      commit: null,
      dirty: false,
    })
    const broken = async () => {
      throw new Error('not a git repository')
    }
    expect(await factoryBuild(broken, { TILLER_VERSION: '0.1.17' })).toEqual({
      version: '0.1.17',
      commit: null,
      dirty: false,
    })
  })

  it('a checkout records dev with its own commit and dirt', async () => {
    expect(await factoryBuild(checkout, {})).toEqual({
      version: 'dev',
      commit: 'abc123',
      dirty: true,
    })
  })
})
