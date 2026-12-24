// Which headers pass, and the credential the gateway adds.
import type http from 'node:http'
import type { Transform } from 'node:stream'
import zlib from 'node:zlib'

// the only agent headers a local server and OpenAI get: nothing that names a client, a route or a
// session to a server behind a proxy that trusts such headers (cookie, forwarded, x-forwarded-*),
// and nothing that picks an organization, a project or a beta
export const PLAIN_HEADERS = ['content-type', 'accept', 'user-agent']

// The only agent headers the Anthropic API gets: how the body is to be read (the API's version and
// betas), and what Claude Code and Anthropic's SDK say of themselves and of a request. Everything
// else stays behind: what picks a credential, an organization or a workspace, cookies, and what
// describes the agent's own connection to the gateway (`transfer-encoding`, `trailer`, `te`).
export const ANTHROPIC_HEADERS = new Set([
  'content-type',
  'accept',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'anthropic-dangerous-direct-browser-access',
  'x-app',
  'x-client-request-id',
])
export const ANTHROPIC_PREFIXES = ['x-stainless-', 'x-claude-code-']

/** the headers of an agent's request that are passed on: those the upstream's API takes */
export function requestHeaders(
  headers: http.IncomingHttpHeaders,
  takes: (name: string) => boolean,
) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => takes(name.toLowerCase())))
}

// The only headers of an answer an agent gets, from any upstream: what a client reads the body
// with, which request it was, and what it waits by before the next try. Not passed: cookies,
// what names the account behind the key (`anthropic-organization-id`, `openai-organization`,
// `openai-project`), what names the servers on the way (`server`, `via`, `cf-ray`), and whatever
// an upstream adds later. `content-encoding` and `content-length` are the gateway's own to say:
// the body goes on decoded and in chunks.
const ANSWER_HEADERS = new Set([
  'content-type',
  'cache-control',
  'request-id',
  'x-request-id',
  'retry-after',
  'retry-after-ms',
  'x-should-retry',
])
const ANSWER_PREFIXES = ['anthropic-ratelimit-', 'x-ratelimit-']

/** the headers of an upstream answer that are passed on to the agent */
export function answerHeaders(headers: http.IncomingHttpHeaders) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase()
      return ANSWER_HEADERS.has(lower) || ANSWER_PREFIXES.some((p) => lower.startsWith(p))
    }),
  )
}

/**
 * What turns an answer's body back into its plain bytes: null when it is plain, a stream for an
 * encoding node reads, undefined for any other (a list of encodings, a name it does not know).
 * Upstream is asked for a plain body (`accept-encoding: identity`); one that encodes it anyway is
 * decoded here, since the usage is counted from the plain body and the agent is given no
 * `content-encoding`.
 */
export function bodyDecoder(encoding: string | string[] | undefined): Transform | null | undefined {
  const name = String(Array.isArray(encoding) ? encoding.join(',') : (encoding ?? ''))
    .trim()
    .toLowerCase()
  if (name === '' || name === 'identity') return null
  if (name === 'gzip' || name === 'x-gzip') return zlib.createGunzip()
  if (name === 'deflate') return zlib.createInflate()
  if (name === 'br') return zlib.createBrotliDecompress()
  if (name === 'zstd' && typeof zlib.createZstdDecompress === 'function')
    return zlib.createZstdDecompress()
  return undefined
}

// a Claude subscription token (`claude setup-token`) is OAuth: a bearer and its beta flag
const OAUTH_BETA = 'oauth-2025-04-20'

/** headers that carry the factory's credential upstream: an API key, or a subscription token */
export function credential(key: string, beta?: string | string[]): Record<string, string> {
  if (!key.startsWith('sk-ant-oat')) return { 'x-api-key': key }
  const betas = String(beta ?? '')
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean)
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA)
  return { authorization: `Bearer ${key}`, 'anthropic-beta': betas.join(',') }
}
