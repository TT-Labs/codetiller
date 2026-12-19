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
const RESERVED = new Set(['host', 'origin', 'content-type', 'cookie', 'x-tiller-token'])

/** One `trusted` entry: an address or `address/prefix`; undefined = not one. */
function entry(
  text: string,
): { address: string; prefix?: number; family: 'ipv4' | 'ipv6' } | undefined {
  const [address = '', prefix, ...rest] = text.trim().split('/')
  const v = isIP(address)
  if (!v || rest.length) return undefined
  const family = v === 4 ? 'ipv4' : 'ipv6'
  if (prefix === undefined) return { address, family }
  const n = Number(prefix)
  if (!/^\d+$/.test(prefix) || n > (v === 4 ? 32 : 128)) return undefined
  return { address, prefix: n, family }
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

/** `::ffff:10.0.0.1`, as a dual-stack socket reports an IPv4 peer, is `10.0.0.1` */
const plain = (address: string) => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  return mapped?.[1] ?? address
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
    const a = plain(address)
    const v = isIP(a)
    return v !== 0 && list.check(a, v === 4 ? 'ipv4' : 'ipv6')
  }
}

/**
 * The address the server listens on, when it lies outside `trusted`: a reason to say so (the port
 * may be reachable around the proxy); undefined = inside. `0.0.0.0` and `::` are every interface.
 */
export function listenOutsideTrusted(host: string, trusted: string[]): string | undefined {
  const h = host.replace(/^\[|\]$/g, '')
  if (h === '' || h === '0.0.0.0' || h === '::')
    return `it listens on ${host || 'every interface'} (every interface)`
  const address = h === 'localhost' ? '127.0.0.1' : h
  if (!isIP(address))
    return `it listens on ${host}, a name: which addresses that is was not checked`
  return trustedPeer(trusted)(address) ? undefined : `it listens on ${host}`
}

/** What a person is called: the header's value, when it is one a timeline can show. */
export function personOf(value: string | undefined): string | undefined {
  const v = value?.trim()
  // printable, no control characters; a proxy's identity is a login or an e-mail address
  if (!v || v.length > 200 || /[\p{Cc}]/u.test(v)) return undefined
  return v
}
