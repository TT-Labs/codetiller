import { expect, it } from 'vitest'
import {
  identityOf,
  listenExposure,
  personOf,
  proxyAuthSetting,
  proxyHeaderAudit,
  trustedPeer,
} from './proxy-auth.js'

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
  expect(() => proxyAuthSetting({ header: 'X-Tiller-Via', trusted: ['::1'] })).toThrow(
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

it('trusted entries written as IPv4-mapped IPv6 are the IPv4 ones', () => {
  const trusted = trustedPeer(['::ffff:10.0.0.1', '::ffff:192.168.0.0/120', '::ffff:a00:2'])
  for (const a of ['10.0.0.1', '::ffff:10.0.0.1', '192.168.0.77', '10.0.0.2'])
    expect([a, trusted(a)]).toEqual([a, true])
  for (const a of ['10.0.0.3', '192.168.1.1']) expect([a, trusted(a)]).toEqual([a, false])
  // a mapped range of every IPv4 address is every address
  expect(() => proxyAuthSetting({ trusted: ['::ffff:0.0.0.0/96'] })).toThrow(/every address/)
  expect(() => proxyAuthSetting({ trusted: ['::ffff:10.0.0.0/95'] })).toThrow(/not an IP/)
})

it('exposure: who reaches the port from a trusted address without the proxy', () => {
  const proxyHost = ['10.0.0.5']
  // listening outside trusted: a direct client is untrusted and needs the token
  expect(listenExposure('10.0.0.2', proxyHost)).toMatchObject({
    status: 'ok',
    detail: expect.stringMatching(/needs the token/),
  })
  expect(listenExposure('0.0.0.0', proxyHost).status).toBe('ok')
  // inside a trusted range wider than one host: every host there can name itself anyone
  for (const listen of ['10.0.0.2', '0.0.0.0', '::'])
    expect([listen, listenExposure(listen, ['10.0.0.0/8'])]).toEqual([
      listen,
      { status: 'warn', detail: expect.stringMatching(/inside the trusted 10\.0\.0\.0\/8/) },
    ])
  expect(listenExposure('192.168.0.2', ['10.0.0.0/8']).status).toBe('ok')
  // loopback: fine in a namespace of its own, said so
  for (const listen of ['127.0.0.1', 'localhost', '0.0.0.0'])
    expect([listen, listenExposure(listen, ['127.0.0.1'])]).toEqual([
      listen,
      { status: 'ok', detail: expect.stringMatching(/safe only in a network namespace/) },
    ])
  expect(listenExposure('127.0.0.1', ['127.0.0.0/8']).status).toBe('ok')
  // its own address trusted: processes next to it are trusted too
  expect(listenExposure('10.0.0.5', proxyHost).detail).toMatch(/safe only in a network namespace/)
  expect(listenExposure('10.0.0.2', proxyHost).detail).not.toMatch(/namespace/)
  // not started yet: not known, not assumed
  expect(listenExposure(null, ['127.0.0.1'])).toEqual({
    status: 'warn',
    detail: expect.stringMatching(/has not run in this working dir/),
  })
  expect(listenExposure('tiller.lan', proxyHost).status).toBe('warn')
})

it('the identity arrives once, as UTF-8, naming one person', () => {
  const latin1 = (s: string) => Buffer.from(s, 'utf8').toString('latin1')
  expect(identityOf([])).toBeUndefined()
  expect(identityOf(['  '])).toBeUndefined()
  expect(identityOf(['alice'])).toEqual({ person: 'alice' })
  // Node reads header bytes as latin1: what the proxy sent is UTF-8
  expect(identityOf([latin1('Jan Smrčka')])).toEqual({ person: 'Jan Smrčka' })
  expect(identityOf([latin1('é')])).toEqual({ person: 'é' })
  expect(identityOf(['\xe9'])).toEqual({ refused: expect.stringMatching(/not UTF-8/) })
  expect(identityOf(['alice', 'admin'])).toEqual({
    refused: expect.stringMatching(/more than once/),
  })
  expect(identityOf(['admin, alice'])).toEqual({
    refused: expect.stringMatching(/more than one/),
  })
  expect(identityOf([latin1('ali\u202Eecila')])).toEqual({
    refused: expect.stringMatching(/not a name/),
  })
})

it('a person is a printable name of reasonable length', () => {
  expect(personOf(' alice@example.com ')).toBe('alice@example.com')
  expect(personOf('Jan Smrčka')).toBe('Jan Smrčka')
  for (const v of [
    undefined,
    '',
    '  ',
    'a\nb',
    'a\u0000',
    'a\u0085b',
    'x'.repeat(201),
    'ad\u202Emin', // bidi override
    'ad\u200Bmin', // zero-width space
    'ad\u00A0min', // no-break space
    'ad\u2028min', // line separator
    'ad\u2029min',
  ])
    expect(personOf(v)).toBeUndefined()
})

it('tiller audit: a forged header accepted with loopback trusted is open, written as IPv4-mapped too', () => {
  for (const loopback of [
    '127.0.0.1',
    '127.0.0.0/8',
    '::1',
    '::1/128',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:127.0.0.0/104',
  ])
    expect([loopback, proxyHeaderAudit(true, ['10.0.0.5', loopback])]).toEqual([loopback, 'open'])
  // beyond loopback, or not loopback at all: the boundary does not hold
  for (const other of ['10.0.0.5', '127.0.0.0/4', '::ffff:10.0.0.1', '::/1'])
    expect([other, proxyHeaderAudit(true, [other])]).toEqual([other, 'FAIL'])
  expect(proxyHeaderAudit(false, ['::ffff:127.0.0.1'])).toBe('ok')
  expect(proxyHeaderAudit(false, ['10.0.0.5'])).toBe('ok')
})
