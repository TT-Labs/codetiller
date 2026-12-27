// Model gateway: the only thing an agent container can reach. It forwards the model API calls an
// agent needs to one fixed upstream and adds the API key itself, so the agent holds no credential
// and has no other way out. Optionally a second upstream, a local model server with an
// OpenAI-compatible API (Ollama, llama.cpp), is served under /local/v1, keyless, and the OpenAI
// Responses API under /openai/v1, with the gateway's OpenAI key. Each of the three is there only when
// it is configured, and one is enough. It also holds what the agent must
// not be able to change: which models a run may call and how much it may spend. Runs in its own
// container; no dependencies.
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import { ADMIN_TOKEN_MIN, keepServing, MB, withAdminToken } from './common.ts'
import { HEAP_PER_BODY_MB, MAX_BODY } from './gateway-limits.ts'
import { OPENAI_UPSTREAM } from './gateway-providers.ts'
import { createGateway, localUpstream } from './gateway-server.ts'
import { thrown } from './gateway-text.ts'

export { ADMIN_HEADER, ADMIN_TOKEN_MIN, fromLoopback, withAdminToken } from './common.ts'
export { valueCounter } from './gateway-body.ts'
export { isRateLimit, noteRateLimit, retryAfterSeconds } from './gateway-call.ts'
export { forbidden, localForbidden, MAX_DEPTH, responsesForbidden } from './gateway-checks.ts'
export { answerHeaders, bodyDecoder, credential, requestHeaders } from './gateway-headers.ts'
export {
  HEAP_PER_BODY_MB,
  MAX_BODY,
  MAX_VALUES,
  OTHER_REASONS,
  OUTPUT_TOKENS_PER_S,
} from './gateway-limits.ts'
export { cost, IMAGE_TOKENS, inputFields, mayThink, priceOf } from './gateway-prices.ts'
export {
  ANTHROPIC_NOT_CONFIGURED,
  LOCAL_NOT_CONFIGURED,
  OPENAI_NOT_CONFIGURED,
  OPENAI_UPSTREAM,
  withCacheTtl,
} from './gateway-providers.ts'
export { runFrom } from './gateway-runs.ts'
export { createGateway, localUpstream } from './gateway-server.ts'
export { said, thrown } from './gateway-text.ts'
export { jsonFields, responsesUsage, usageTap } from './gateway-usage.ts'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.ANTHROPIC_API_KEY || undefined
  const upstream = process.env.TILLER_UPSTREAM ?? 'https://api.anthropic.com'
  const local = process.env.TILLER_LOCAL_UPSTREAM || undefined
  try {
    if (local) localUpstream(local)
  } catch (e) {
    console.error(`gateway: TILLER_LOCAL_UPSTREAM: ${e instanceof Error ? e.message : 'not a URL'}`)
    process.exit(1)
  }
  const openai = {
    key: process.env.OPENAI_API_KEY || undefined,
    upstream: process.env.TILLER_OPENAI_UPSTREAM || OPENAI_UPSTREAM,
  }
  if (!URL.canParse(openai.upstream)) {
    console.error('gateway: TILLER_OPENAI_UPSTREAM is not a URL')
    process.exit(1)
  }
  // any one will do; with none every call would be refused
  if (!key && !local && !openai.key) {
    console.error(
      'gateway: no model API to serve: set ANTHROPIC_API_KEY, OPENAI_API_KEY or TILLER_LOCAL_UPSTREAM',
    )
    process.exit(1)
  }
  const port = Number(process.env.PORT ?? 8080)
  const mb = process.env.TILLER_MAX_BODY_MB
  if (mb !== undefined && !(Number(mb) >= 1 && Number(mb) <= 32)) {
    console.error('gateway: TILLER_MAX_BODY_MB must be a number from 1 to 32')
    process.exit(1)
  }
  // a body this large must fit the heap, or one request ends the gateway and every run with it
  const bodyMb = mb === undefined ? MAX_BODY / MB : Number(mb)
  // the heap it was started with (`--max-old-space-size`); without one, what node took for
  // itself, less the part of it that is not for long-lived data
  const flag = /--max-old-space-size=(\d+)/.exec(
    `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS ?? ''}`,
  )
  const heapMb = flag
    ? Number(flag[1])
    : Math.floor(v8.getHeapStatistics().heap_size_limit / MB) - 192
  if (heapMb < bodyMb * HEAP_PER_BODY_MB) {
    console.error(
      `gateway: bodies of ${bodyMb} MB need a heap of ${bodyMb * HEAP_PER_BODY_MB} MB, this one has ${heapMb} MB: start node with --max-old-space-size=${bodyMb * HEAP_PER_BODY_MB} (and give the container ${bodyMb * 48} MB), or lower TILLER_MAX_BODY_MB`,
    )
    process.exit(1)
  }
  const adminToken = process.env.TILLER_ADMIN_TOKEN
  if (adminToken && adminToken.length < ADMIN_TOKEN_MIN)
    console.error(
      `gateway: TILLER_ADMIN_TOKEN is shorter than ${ADMIN_TOKEN_MIN} characters and is not used: runs can be opened from inside this container only`,
    )
  const start = () => {
    try {
      return createGateway({
        upstream,
        key,
        local,
        openai,
        maxBody: mb === undefined ? MAX_BODY : Math.floor(Number(mb) * MB),
        admin: withAdminToken(adminToken),
        stateDir: process.env.TILLER_STATE_DIR || undefined,
      })
    } catch (e) {
      console.error(`gateway: TILLER_STATE_DIR cannot be used: ${thrown(e)}`)
      process.exit(1)
    }
  }
  const server = start()
  server.listen(port, '0.0.0.0', () => {
    keepServing('gateway', thrown)
    const served = [
      ...(key ? [`/v1 → ${new URL(upstream).host}`] : []),
      ...(local ? [`/local/v1 → ${new URL(local).host}`] : []),
      ...(openai.key ? [`/openai/v1 → ${new URL(openai.upstream).host}`] : []),
    ]
    console.log(`gateway: :${port} serves ${served.join(', ')}`)
  })
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => process.exit(0)))
}
