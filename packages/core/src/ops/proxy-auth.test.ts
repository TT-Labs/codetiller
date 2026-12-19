import { expect, it } from 'vitest'
import { listenOutsideTrusted, personOf, proxyAuthSetting, trustedPeer } from './proxy-auth.js'

it('reads server.auth.proxy; absent is off, the header has a default', () => {
  expect(proxyAuthSetting(undefined)).toBeUndefined()
  expect(proxyAuthSetting({ trusted: ['127.0.0.1'] })).toEqual({
    header: 'X-Forwarded-User',
    trusted: ['127.0.0.1'],
  })
  expect(
    proxyAuthSetting({ header: 'X-Forwarded-Email', trusted: ['10.0.0.0/8', 'fd00::/8'] }),
  ).toEqual({ header: 'X-Forwarded-Email', trusted: ['10.0.0.0/8', 'fd00::/8'] })
})

it('a setting that could sign strangers in is refused, not guessed at', () => {
  expect(() => proxyAuthSetting({ header: 'X-Forwarded-User' })).toThrow(/trusted must list/)
  expect(() => proxyAuthSetting({ trusted: [] })).toThrow(/trusted must list/)
  expect(() => proxyAuthSetting({ trusted: ['0.0.0.0/0'] })).toThrow(/every address/)
  expect(() => proxyAuthSetting({ trusted: ['::/0'] })).toThrow(/every address/)
  expect(() => proxyAuthSetting({ trusted: ['proxy.lan'] })).toThrow(/not an IP address/)
  expect(() => proxyAuthSetting({ trusted: ['10.0.0.0/33'] })).toThrow(/not an IP address/)
  expect(() => proxyAuthSetting({ trusted: [10] })).toThrow(/not an IP address/)
  expect(() => proxyAuthSetting({ header: 'x-tiller-token', trusted: ['::1'] })).toThrow(
    /read by the factory itself/,
  )
  expect(() => proxyAuthSetting({ header: 'X User', trusted: ['::1'] })).toThrow(/header name/)
  expect(() => proxyAuthSetting({ trusted: ['::1'], groups: 'X-Groups' })).toThrow(/unknown key/)
  expect(() => proxyAuthSetting('X-Forwarded-User')).toThrow(/must be a map/)
})

it('trusted peers: addresses, ranges, IPv4 as a dual-stack socket reports it', () => {
  const trusted = trustedPeer(['127.0.0.1', '10.0.0.0/8', 'fd00::/8'])
  for (const a of ['127.0.0.1', '::ffff:127.0.0.1', '10.255.0.1', 'fd12::1'])
    expect([a, trusted(a)]).toEqual([a, true])
  for (const a of ['127.0.0.2', '11.0.0.1', '::1', 'fe80::1', 'localhost', '', undefined])
    expect([a, trusted(a)]).toEqual([a, false])
})

it('a listen address outside trusted is named; every interface always is', () => {
  const trusted = ['127.0.0.1', '10.0.0.0/8']
  expect(listenOutsideTrusted('127.0.0.1', trusted)).toBeUndefined()
  expect(listenOutsideTrusted('localhost', trusted)).toBeUndefined()
  expect(listenOutsideTrusted('10.0.0.2', trusted)).toBeUndefined()
  expect(listenOutsideTrusted('0.0.0.0', trusted)).toMatch(/every interface/)
  expect(listenOutsideTrusted('::', trusted)).toMatch(/every interface/)
  expect(listenOutsideTrusted('192.168.0.2', trusted)).toBe('it listens on 192.168.0.2')
  expect(listenOutsideTrusted('tiller.lan', trusted)).toMatch(/a name/)
})

it('a person is a printable name of reasonable length', () => {
  expect(personOf(' alice@example.com ')).toBe('alice@example.com')
  expect(personOf('Jan Smrčka')).toBe('Jan Smrčka')
  for (const v of [undefined, '', '  ', 'a\nb', 'a\u0000', 'x'.repeat(201)])
    expect(personOf(v)).toBeUndefined()
})
