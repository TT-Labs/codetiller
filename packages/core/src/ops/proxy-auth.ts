import { BlockList, isIP } from 'node:net'

/**
 * Sign-in through an authenticating reverse proxy (tiller.yaml `server.auth.proxy`): the proxy
 * (oauth2-proxy, Authelia, Cloudflare Access, Tailscale Serve, forward auth) signs the person in
 * and names them in a request header. The header is believed only on a connection from a
 * `trusted` address; from anywhere else it is ignored.
 */
export interface ProxyAuth {
  /** request header with the person's identity, e.g. `X-Forwarded-User` */
  header: string
  /** addresses and CIDR ranges the header is accepted from (the proxy's) */
  trusted: string[]
}

export const DEFAULT_PROXY_HEADER = 'X-Forwarded-User'

/** headers the factory reads for itself: naming one of them as the identity would mix the two */
const RESERVED = new Set([
  'host',
  'origin',
  'content-type',
  'cookie',
  'x-tiller-token',
  'x-tiller-via',
])

/**
 * An IPv4 address written as IPv4-mapped IPv6 (`::ffff:10.0.0.1`, `::ffff:a00:1`), as a
 * dual-stack socket reports an IPv4 peer, is that IPv4 address; anything else is as written.
 */
export function plainAddress(address: string): string {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (dotted?.[1] && isIP(dotted[1]) === 4) return dotted[1]
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
  if (hex?.[1] && hex[2]) {
    const [a, b] = [Number.parseInt(hex[1], 16), Number.parseInt(hex[2], 16)]
    return [a >> 8, a & 255, b >> 8, b & 255].join('.')
  }
  return address
}

interface Entry {
  address: string
  /** absent = one address */
  prefix?: number
  family: 'ipv4' | 'ipv6'
}

/** One `trusted` entry: an address or `address/prefix`; undefined = not one. */
function entry(text: string): Entry | undefined {
  const [written = '', prefix, ...rest] = text.trim().split('/')
  if (!isIP(written) || rest.length) return undefined
  // an IPv4-mapped range (`::ffff:10.0.0.0/104`) is the IPv4 range, as peers are compared as IPv4
  const address = plainAddress(written)
  const mapped = address !== written
  const v = isIP(address)
  const family = v === 4 ? 'ipv4' : 'ipv6'
  if (prefix === undefined) return { address, family }
  if (!/^\d+$/.test(prefix)) return undefined
  const n = Number(prefix) - (mapped ? 96 : 0)
  if (n < 0 || n > (v === 4 ? 32 : 128)) return undefined
  return { address, prefix: n, family }
}

/** one host: no prefix, or the full length */
const single = (e: Entry) => e.prefix === undefined || e.prefix === (e.family === 'ipv4' ? 32 : 128)

const LOOPBACK = trustedPeer(['127.0.0.0/8', '::1'])
/** a trusted entry within loopback: only processes on the same network stack come from it */
const isLoopback = (e: Entry) =>
  LOOPBACK(e.address) && (e.family === 'ipv6' ? single(e) : (e.prefix ?? 32) >= 8)

/**
 * `tiller audit`'s `api_proxy_header`: the identity header sent from the factory's host without
 * the proxy was `accepted` or not. Accepted with loopback in `trusted` (as written, IPv4-mapped
 * too) is a known gap (`open`), right only in a network namespace of the proxy and the factory
 * alone; accepted otherwise, the boundary does not hold.
 */
export function proxyHeaderAudit(accepted: boolean, trusted: string[]): 'ok' | 'open' | 'FAIL' {
  if (!accepted) return 'ok'
  return trusted.some((t) => {
    const e = entry(t)
    return e !== undefined && isLoopback(e)
  })
    ? 'open'
    : 'FAIL'
}

/**
 * tiller.yaml `server.auth.proxy`; undefined = off. A setting that would accept the header from
 * anyone, or that cannot be read, is an error: a guess here signs strangers in.
 */
export function proxyAuthSetting(raw: unknown): ProxyAuth | undefined {
  if (raw === undefined || raw === null) return undefined
  const where = 'server.auth.proxy'
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${where} must be a map with header and trusted`)
  const { header = DEFAULT_PROXY_HEADER, trusted, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length) throw new Error(`${where}: unknown key ${unknown.join(', ')}`)
  if (typeof header !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(header))
    throw new Error(`${where}.header must be a header name, e.g. ${DEFAULT_PROXY_HEADER}`)
  if (RESERVED.has(header.toLowerCase()))
    throw new Error(`${where}.header: ${header} is read by the factory itself, name another one`)
  if (!Array.isArray(trusted) || trusted.length === 0)
    throw new Error(
      `${where}.trusted must list the proxy's addresses (e.g. [127.0.0.1]): the header is accepted from these only`,
    )
  for (const t of trusted) {
    const e = typeof t === 'string' ? entry(t) : undefined
    if (!e)
      throw new Error(
        `${where}.trusted: ${JSON.stringify(t)} is not an IP address or a CIDR range (10.0.0.0/8)`,
      )
    if (e.prefix === 0)
      throw new Error(
        `${where}.trusted: ${t} is every address, so anyone could name themselves; list the proxy's`,
      )
  }
  return { header, trusted: (trusted as string[]).map((t) => t.trim()) }
}

/** Is this peer address one of `trusted`? An address that is not an IP (or none) is not. */
export function trustedPeer(trusted: string[]): (address: string | undefined) => boolean {
  const list = new BlockList()
  for (const t of trusted) {
    const e = entry(t)
    if (!e) continue
    if (e.prefix === undefined) list.addAddress(e.address, e.family)
    else list.addSubnet(e.address, e.prefix, e.family)
  }
  return (address) => {
    if (!address) return false
    const a = plainAddress(address)
    const v = isIP(a)
    return v !== 0 && list.check(a, v === 4 ? 'ipv4' : 'ipv6')
  }
}

/**
 * Who can reach the server's port from a trusted address without passing the proxy, for
 * `tiller doctor`. `listen` = the address `tiller ui` listens on (`--host`); null = it has not
 * run in this working dir. A client outside `trusted` needs the token, so a server listening
 * outside `trusted` is not itself a risk; one listening inside a trusted range is, as is loopback
 * on a host that others share.
 */
export function listenExposure(
  listen: string | null,
  trusted: string[],
): { status: 'ok' | 'warn'; detail: string } {
  if (listen === null)
    return {
      status: 'warn',
      detail:
        'tiller ui has not run in this working dir, so where it listens is not known: run doctor again once it has',
    }
  const h = listen.replace(/^\[|\]$/g, '')
  const every = h === '' || h === '0.0.0.0' || h === '::'
  const address = h === 'localhost' ? '127.0.0.1' : plainAddress(h)
  if (!every && !isIP(address))
    return {
      status: 'warn',
      detail: `tiller ui listens on ${listen}, a name: which addresses that is was not checked`,
    }
  const where = every ? `every interface (${listen || '0.0.0.0'})` : listen
  const entries = trusted.map(entry).filter((e): e is Entry => e !== undefined)
  // a trusted range the port is reachable in: every host in it can name itself anyone
  const ranges = entries.filter(
    (e) => !single(e) && !isLoopback(e) && (every || trustedPeer([toText(e)])(address)),
  )
  if (ranges.length)
    return {
      status: 'warn',
      detail: `tiller ui listens on ${where}, inside the trusted ${ranges.map(toText).join(', ')}: every host there can reach the port without the proxy and name itself anyone`,
    }
  // the server's own address is trusted: processes next to it connect from it
  const local =
    (entries.some(isLoopback) && (every || LOOPBACK(address))) ||
    (!every && !LOOPBACK(address) && trustedPeer(trusted)(address))
  const others = every
    ? 'a client from an address outside trusted needs the token'
    : trustedPeer(trusted)(address)
      ? 'a trusted address'
      : 'outside trusted: a client that reaches it directly is not trusted and needs the token'
  return {
    status: 'ok',
    detail: `tiller ui listens on ${where}; ${others}${local ? '. Processes on the same network stack connect from a trusted address: safe only in a network namespace of the proxy and the factory alone (the compose example), not on a host shared with others' : ''}`,
  }
}

const toText = (e: Entry) => (e.prefix === undefined ? e.address : `${e.address}/${e.prefix}`)

/**
 * The identity in the proxy's header. `values` = each occurrence of the header as it arrived;
 * Node reads header bytes as latin1, so they are decoded as the UTF-8 a proxy sends. Absent or
 * blank = nobody named (undefined). Refused: more than one occurrence or a list (`,`), bytes
 * that are not UTF-8, and what a timeline could not show honestly (see {@link personOf}).
 */
export function identityOf(values: string[]): { person: string } | { refused: string } | undefined {
  if (values.length === 0) return undefined
  if (values.length > 1) return { refused: 'the identity header occurs more than once' }
  const raw = values[0] ?? ''
  // ASCII is the same either way
  const decoded = Buffer.from(raw, 'latin1').toString('utf8')
  if (decoded.includes('\uFFFD')) return { refused: 'the identity header is not UTF-8' }
  if (!decoded.trim()) return undefined
  if (decoded.includes(',')) return { refused: 'the identity header names more than one' }
  const person = personOf(decoded)
  return person ? { person } : { refused: 'the identity header is not a name the factory records' }
}

/**
 * What a person is called: the header's value, when it is one a timeline can show. No control
 * characters, no invisible or format ones (bidi overrides, zero-width joiners make look-alike
 * names), no line breaks or spaces other than the plain one; at most 200 characters.
 */
export function personOf(value: string | undefined): string | undefined {
  const v = value?.trim()
  if (!v || v.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]|[^\P{Zs} ]/u.test(v))
    return undefined
  return v
}
