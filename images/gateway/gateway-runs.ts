// The runs the factory opened: what each may do, and what it did.
import type http from 'node:http'
import type { GatewayUsage, RunGrant } from '../../packages/core/src/sandbox/gateway-types.ts'
import type { ModelPrice } from '../../packages/core/src/sandbox/prices.ts'
import {
  isList,
  isObject,
  type Log,
  type Logged,
  MB,
  perMinute,
  REFUSALS_LOGGED,
} from './common.ts'
import { readBody } from './gateway-body.ts'
import { Journal } from './gateway-journal.ts'
import { CLOSED_MAX, WRITE_AGAIN_MS } from './gateway-limits.ts'
import { modelPrice, num } from './gateway-prices.ts'
import {
  ANTHROPIC_NOT_CONFIGURED,
  LOCAL_NOT_CONFIGURED,
  OPENAI_NOT_CONFIGURED,
} from './gateway-providers.ts'
import { countOf, type JournalRecord, restored } from './gateway-restore.ts'
import { thrown } from './gateway-text.ts'
import type { Api } from './gateway-usage.ts'

/** an open run: what it may do, and what it did so far */
export interface Run extends Required<Omit<RunGrant, 'ttl_s'>> {
  token: string
  /** when it was opened, and with what: written down, to be opened with again after a restart */
  opened: number
  grant: unknown
  expires: number
  spent_usd: number
  reserved_usd: number
  /** its model calls that are being served */
  active: number
  /** its requests that are being served, billed or not */
  in_flight: number
  /** its model calls that are not counted yet: each a function that ends and counts it */
  open: Set<() => void>
  /** what is held back for each of them, as it is written down */
  held_back: Map<number, { model: string; usd: number }>
  /** bytes of its requests' bodies held in memory */
  held: number
  logged: Logged
  requests: number
  refused: number
  reasons: Record<string, number>
  budget_hit: boolean
  rate_limited: number
  rate_limited_last: boolean
  retry_after_s: number | undefined
  key_refused: number
  key_refused_last: boolean
  tokens: GatewayUsage['tokens']
  by_model: GatewayUsage['models']
}

/**
 * What the factory may set for a run; throws on anything else. A `local` run is on a model of the
 * local server: it needs no price, and only where that server is configured. An `openai` run is on
 * an OpenAI model, priced as any other, and only where the gateway has an OpenAI key. Any other run
 * is on an Anthropic model, and only where the gateway has an Anthropic key.
 */
export function runFrom(body: unknown, now: number, served: Record<Api, boolean>): Run {
  const fail: (why: string) => never = (why) => {
    throw new Error(why)
  }
  if (!isObject(body)) fail('body is not a JSON object')
  const { token, models } = body
  if (typeof token !== 'string' || !/^[\w-]{24,200}$/.test(token)) fail('bad token')
  const budget = num(body.budget_usd)
  if (!budget) fail('budget_usd must be positive')
  if (!isList(models) || !models.length || !models.every((m) => typeof m === 'string'))
    fail('models must be a list of model ids')
  const local = body.local === true
  if (local && !served.local) fail(LOCAL_NOT_CONFIGURED)
  const openai = body.openai === true
  if (openai && local) fail('a run is local or openai, not both')
  if (openai && !served.openai) fail(OPENAI_NOT_CONFIGURED)
  if (!local && !openai && !served.anthropic) fail(ANTHROPIC_NOT_CONFIGURED)
  // the prompt-cache lifetime of the run's /v1/messages calls: 5m leaves them as sent
  const cacheTtl = body.cache_ttl ?? '5m'
  if (cacheTtl !== '5m' && cacheTtl !== '1h')
    fail(`cache_ttl must be 5m or 1h, not ${String(JSON.stringify(body.cache_ttl)).slice(0, 40)}`)
  if (cacheTtl === '1h' && (local || openai))
    fail('cache_ttl 1h is for runs on the model API (/v1/messages) only')
  const prices: Record<string, ModelPrice> = {}
  for (const model of local ? [] : models) {
    const price = isObject(body.prices) ? modelPrice(body.prices[model]) : undefined
    if (!price) fail(`no complete price for ${model}`)
    prices[model] = price
  }
  const parallel = body.max_parallel
  return {
    token,
    opened: now,
    grant: body,
    label: String(body.label ?? '').slice(0, 80),
    budget_usd: budget,
    models,
    prices,
    local,
    openai,
    cache_ttl: cacheTtl,
    max_parallel:
      typeof parallel === 'number' && Number.isInteger(parallel) && parallel > 0 ? parallel : 8,
    // a run nobody closed (factory died) stops being served
    expires: now + (num(body.ttl_s) || 3600) * 1000,
    spent_usd: 0,
    reserved_usd: 0,
    active: 0,
    // requests of the run being served, billed or not; bytes of their bodies held in memory
    in_flight: 0,
    // its model calls that are not counted yet: each a function that ends and counts it
    open: new Set(),
    held_back: new Map(),
    held: 0,
    logged: perMinute(REFUSALS_LOGGED),
    requests: 0,
    refused: 0,
    reasons: {},
    budget_hit: false,
    rate_limited: 0,
    rate_limited_last: false,
    retry_after_s: undefined,
    key_refused: 0,
    key_refused_last: false,
    tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    by_model: {},
  }
}

export const reportFor = (run: Run): GatewayUsage => ({
  label: run.label,
  ...(run.local ? { local: true } : {}),
  ...(run.openai ? { openai: true } : {}),
  budget_usd: run.budget_usd,
  spent_usd: Math.round(run.spent_usd * 1e6) / 1e6,
  requests: run.requests,
  refused: run.refused,
  reasons: run.reasons,
  budget_hit: run.budget_hit,
  rate_limited: run.rate_limited,
  rate_limited_last: run.rate_limited_last,
  ...(run.retry_after_s !== undefined ? { retry_after_s: run.retry_after_s } : {}),
  key_refused: run.key_refused,
  key_refused_last: run.key_refused_last,
  tokens: run.tokens,
  models: run.by_model,
  // what it holds for the run right now: requests being served, bytes of their bodies in memory
  in_flight: run.in_flight,
  held_bytes: run.held,
  // what it applied: a factory that asked for 1h and reads no 1h here had an older gateway
  cache_ttl: run.cache_ttl,
})

/** how long closing waits for calls in flight, and how long the report of a closed run is kept */
interface ClosingLimits {
  closeGraceMs: number
  closedKeptMs: number
}

/** The open runs, and the reports of those that ended. */
export class Runs {
  /** token → run: the agent's "API key" is the name of its run, nothing more */
  readonly open = new Map<string, Run>()
  /**
   * token → the report of a run that was closed or ran out, and until when it is kept: a factory
   * whose first try to close a run got no answer asks again and gets the same count.
   */
  private readonly closed = new Map<string, { report: unknown; until: number }>()
  /** token → the report a run that is being closed will have, while its last calls are counted */
  private readonly closing = new Map<string, Promise<GatewayUsage>>()
  /** the runs that are being closed */
  private readonly ending = new Set<Run>()
  private readonly limits: ClosingLimits
  private readonly log: Log

  /** where it is written down; absent = in memory only: a restart forgets every run */
  private readonly journal: Journal | undefined
  private holds = 0
  /** set while something waits to be written down again */
  private again: NodeJS.Timeout | undefined

  /** `runOf` makes a run of a grant; `dir` is where the runs are written down. */
  constructor(
    limits: ClosingLimits,
    log: Log,
    runOf: (grant: unknown, at: number) => Run,
    dir?: string,
  ) {
    this.limits = limits
    this.log = log
    if (dir === undefined) return
    this.journal = new Journal(dir, () => this.records())
    this.restore(this.journal, runOf)
    // before anything is served: a directory that cannot be written ends the start
    this.journal.rewrite()
  }

  /**
   * Take up the runs of the process before this one, with every reservation it left charged in
   * full. Records that do not read are no records: a run that is not known is served nothing, and
   * the factory charges it its whole budget.
   */
  private restore(journal: Journal, runOf: (grant: unknown, at: number) => Run) {
    try {
      const { open, closed } = restored(journal.read(), (grant, at) => {
        try {
          return runOf(grant, at)
        } catch (e) {
          // e.g. on the local model server, which is no longer configured
          return void this.log(`run not taken up again: ${thrown(e)}`)
        }
      })
      for (const { token, ...kept } of closed) this.closed.set(token, kept)
      for (const { run, charged_usd } of open) {
        this.open.set(run.token, run)
        this.log(
          `run taken up again [${run.label}]: $${run.spent_usd.toFixed(4)} of $${run.budget_usd} spent${charged_usd ? `, $${charged_usd.toFixed(4)} of it for calls the restart cut off` : ''}`,
        )
      }
      // All of them known as ending before the first is closed: that writes the file anew, and one
      // that is written there as open would be served by the process after a second crash.
      const over = open.filter(({ run, closing }) => closing || run.expires < Date.now())
      for (const { run } of over) this.ending.add(run)
      for (const { run } of over) this.close(run)
    } catch (e) {
      this.open.clear()
      this.closed.clear()
      this.log(`failed to read the runs from before the restart, none is taken up: ${thrown(e)}`)
    }
  }

  /** what is still of use, as the records that lead to it */
  private *records(): Iterable<JournalRecord> {
    for (const [t, { report, until }] of this.closed)
      if (until > Date.now()) yield { did: 'closed', t, report, until }
    for (const run of new Set([...this.open.values(), ...this.ending])) {
      const t = run.token
      yield { did: 'open', t, at: run.opened, grant: run.grant }
      yield { did: 'count', t, count: countOf(run) }
      for (const [id, held] of run.held_back) yield { did: 'hold', t, id, ...held }
      if (this.ending.has(run)) yield { did: 'closing', t }
    }
  }

  /**
   * Write down what happened already. When it cannot be, everything is written anew from memory as
   * soon as it can: the next process would serve a run whose end it does not know.
   */
  private note(record: JournalRecord) {
    try {
      this.journal?.append(record)
    } catch (e) {
      this.log(`failed to write down the count of a run: ${thrown(e)}`)
      this.writeAgain()
    }
  }

  private writeAgain() {
    this.again ??= setTimeout(() => {
      this.again = undefined
      try {
        this.journal?.rewrite()
      } catch {
        this.writeAgain()
      }
    }, WRITE_AGAIN_MS).unref()
  }

  /** Open a run. Throws when it cannot be written down. */
  add(run: Run) {
    this.journal?.append({ did: 'open', t: run.token, at: run.opened, grant: run.grant })
    this.open.set(run.token, run)
  }

  /**
   * Hold back what a model call can cost, before it goes upstream. Throws when it cannot be
   * written down: the call must not be made then.
   */
  hold(run: Run, model: string, usd: number): number {
    const id = ++this.holds
    this.journal?.append({ did: 'hold', t: run.token, id, model, usd })
    run.held_back.set(id, { model, usd })
    return id
  }

  /** the call `id` is counted: nothing is held back for it any more */
  counted(run: Run, id: number) {
    run.held_back.delete(id)
    this.note({ did: 'count', t: run.token, id, count: countOf(run) })
  }

  /** the open run whose key a request carries */
  of(req: http.IncomingMessage): Run | undefined {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const run = this.open.get(String(req.headers['x-api-key'] ?? bearer ?? ''))
    if (run && run.expires < Date.now()) {
      this.close(run)
      return undefined
    }
    return run
  }

  /** the report of a run that is being closed, or was closed a moment ago */
  reportOf(token: string): unknown {
    const kept = this.closed.get(token)
    return this.closing.get(token) ?? (kept && kept.until > Date.now() ? kept.report : undefined)
  }

  /**
   * End a run: its key serves nothing from now on. Its model calls still in flight get
   * `closeGraceMs` to end by themselves; then each is ended and charged as an answer cut off. Only
   * then is the report made, so nothing is counted after it; what is kept is a copy of it.
   */
  close(run: Run): Promise<GatewayUsage> {
    this.open.delete(run.token)
    const made = this.closing.get(run.token)
    if (made) return made
    this.ending.add(run)
    this.note({ did: 'closing', t: run.token })
    const started = Date.now()
    let begin = () => {}
    const final = new Promise<GatewayUsage>((resolve, reject) => {
      const check = () => {
        if (run.open.size > 0 && Date.now() - started < this.limits.closeGraceMs)
          return void setTimeout(check, 20)
        try {
          resolve(this.end(run))
        } catch (e) {
          this.closing.delete(run.token)
          this.ending.delete(run)
          this.log(`failed to close [${run.label}]: ${thrown(e)}`)
          reject(e)
        }
      }
      begin = check
    })
    // a run that ran out is closed with nobody waiting for its report
    final.catch(() => {})
    this.closing.set(run.token, final)
    begin()
    return final
  }

  private end(run: Run): GatewayUsage {
    for (const end of [...run.open]) end()
    const now = Date.now()
    for (const [token, kept] of this.closed) {
      if (kept.until > now && this.closed.size < CLOSED_MAX) break
      this.closed.delete(token)
    }
    const report = structuredClone(reportFor(run))
    const until = now + this.limits.closedKeptMs
    this.closed.set(run.token, { report, until })
    this.closing.delete(run.token)
    this.ending.delete(run)
    this.note({ did: 'closed', t: run.token, report, until })
    return report
  }
}

/** the calls under /admin/: open a run, list them, read one, close one */
export async function adminCall(
  runs: Runs,
  runOf: (grant: unknown, at: number) => Run,
  log: Log,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) {
  const url = req.url ?? ''
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (req.method === 'POST' && url === '/admin/runs') {
    try {
      const body = await readBody(req, { limit: MB })
      const run = runOf(JSON.parse(body.toString('utf8')), Date.now())
      runs.add(run)
      log(
        `run opened [${run.label}]: $${run.budget_usd} on ${run.models.join(', ')}${run.local ? ' (local)' : run.openai ? ' (openai)' : ''}${run.cache_ttl === '1h' ? ' (1h cache)' : ''}`,
      )
      return json(200, { ok: true })
    } catch (e) {
      return json(400, { error: e instanceof Error ? e.message : 'refused' })
    }
  }
  req.resume()
  if (req.method === 'GET' && url === '/admin/runs')
    return json(200, [...runs.open.values()].map(reportFor))
  const token = /^\/admin\/runs\/([\w-]+)$/.exec(url)?.[1] ?? ''
  const run = runs.open.get(token)
  const asks = req.method === 'DELETE' || req.method === 'GET'
  if (!run) {
    // the same report, for a factory that asks again
    const made = asks ? await runs.reportOf(token) : undefined
    return made ? json(200, made) : json(404, { error: 'no such run' })
  }
  if (!asks) return json(405, { error: 'method not allowed' })
  if (req.method === 'GET') return json(200, reportFor(run))
  const final = await runs.close(run)
  log(
    `run closed [${run.label}]: $${final.spent_usd.toFixed(4)} in ${final.requests} requests, ${final.refused} refused${final.key_refused ? `, ${final.key_refused} answered 401: ${run.openai ? 'OpenAI refuses OPENAI_API_KEY' : 'the model API refuses the key'}` : ''}`,
  )
  return json(200, final)
}
