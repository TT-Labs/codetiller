// What one model call is charged: held back when it is made, counted when it ends.
import type { ModelPrice } from '../../packages/core/src/sandbox/prices.ts'
import { OUTPUT_TOKENS_PER_S } from './gateway-limits.ts'
import { cost, num, type Usage } from './gateway-prices.ts'
import type { Provider } from './gateway-providers.ts'
import { countModel } from './gateway-restore.ts'
import type { Run, Runs } from './gateway-runs.ts'
import type { UsageTap } from './gateway-usage.ts'

/**
 * What ended an answer: the model API, properly ('end') or not ('upstream'); the agent, which hung
 * up; the run, closed under it; its size; the gateway itself, which failed.
 */
export type EndedBy = 'end' | 'upstream' | 'agent' | 'closed' | 'limit' | 'failed'

/** What one model call can cost, worked out before it goes upstream. */
export interface Quote {
  model: string
  price: ModelPrice
  cutOff: Provider['cutOff']
  /** the most the call can cost: held back from the run's budget until it is counted */
  reserve: number
  /** the most its input can cost */
  input_reserve: number
  /** the most tokens its answer may be */
  most_output: number
  /** it asks for a stream; its answer may hold thinking that is not sent (`mayThink`) */
  streamed: boolean
  may_think: boolean
  /** bytes of the body that goes upstream */
  sent: number
}

/** An answer as far as it came: whether it succeeded, its usage, and how many bytes of it came. */
export interface Came {
  ok: boolean
  tap: UsageTap
  got: number
}

/** One model call in the run's count: reserved when it is made, counted once. */
export class Charge {
  readonly quote: Quote
  private readonly run: Run
  private readonly runs: Runs
  private readonly held: number
  private readonly cutNoticedMs: number
  private readonly note: (line: string) => void
  private counted = false
  private end: () => void = () => {}
  /** when the request went upstream */
  began = Date.now()

  /** Throws when what is held back cannot be written down: the call must not be made then. */
  constructor(
    runs: Runs,
    run: Run,
    quote: Quote,
    cutNoticedMs: number,
    note: (line: string) => void,
  ) {
    this.held = runs.hold(run, quote.model, quote.reserve)
    this.runs = runs
    this.run = run
    this.quote = quote
    this.cutNoticedMs = cutNoticedMs
    this.note = note
    run.active++
    run.reserved_usd += quote.reserve
  }

  get open() {
    return !this.counted
  }

  /** `end` ends the call and counts it: for a run that is closed under it */
  endWith(end: () => void) {
    this.end = end
    this.run.open.add(end)
  }

  /**
   * Count the call (once): what it cost, or nothing when it never came. `cut`: it was cut off
   * before its final usage, and `atLeast` is what it is charged at least.
   */
  settle(usage?: Usage, atLeast = 0, cut = false) {
    if (this.counted) return
    const { run, quote } = this
    // worked out before anything is changed: should it throw, the call is still to be counted
    const usd = Math.max(usage ? cost(usage, quote.price) : 0, atLeast)
    this.counted = true
    run.open.delete(this.end)
    run.active--
    run.reserved_usd = Math.max(0, run.reserved_usd - quote.reserve)
    if (usage || atLeast > 0) this.add(usd, usage, cut)
    this.runs.counted(run, this.held)
  }

  private add(usd: number, usage: Usage | undefined, cut: boolean) {
    const { run, quote } = this
    run.spent_usd += usd
    run.requests++
    if (cut)
      this.note(`charged [${run.label}]: $${usd.toFixed(4)} for an answer cut off before its usage`)
    run.tokens.input += num(usage?.input_tokens)
    run.tokens.output += num(usage?.output_tokens)
    run.tokens.cache_read += num(usage?.cache_read_input_tokens)
    run.tokens.cache_write += num(usage?.cache_creation_input_tokens)
    countModel(run.by_model, quote.model, usd)
    if (run.spent_usd >= run.budget_usd) run.budget_hit = true
  }

  /** charge what was held back: what the call cost is not known */
  settleReserved(usage?: Usage) {
    this.settle(usage, this.quote.reserve, true)
  }

  /**
   * Count the call by what came of its answer. An answer that is billed but did not reach its
   * final usage is still charged: otherwise cutting every answer short would make every one free.
   */
  count(by: EndedBy, came: Came | undefined) {
    if (this.counted) return
    const { cutOff } = this.quote
    if (!came) {
      if (cutOff === 'free') return this.settle()
      return cutOff === 'reservation' ? this.settleReserved() : this.estimateUnbegun()
    }
    const { ok, tap } = came
    const usage = tap.end()
    if (ok && tap.unread() && cutOff !== 'free') return this.settleReserved(usage)
    if (!ok || tap.finished() || cutOff === 'free') return this.settle(usage)
    // the usage is said only at the end: cut off, its reservation
    if (cutOff === 'reservation') return usage ? this.settle(usage) : this.settleReserved()
    // a JSON answer that came whole and names no usage cost nothing that can be counted
    if (by === 'end' && !tap.stream) return this.settle(usage)
    return this.estimate(by, came, usage)
  }

  /** the most a model can have written since the request went upstream, until it noticed the cut */
  private byTime() {
    return Math.ceil(((Date.now() - this.began + this.cutNoticedMs) / 1000) * OUTPUT_TOKENS_PER_S)
  }

  /**
   * Given up before the answer began: the request's bytes as input. Nothing was written that was
   * sent, and what was written unseen is bounded by time.
   */
  private estimateUnbegun() {
    const { may_think, streamed, most_output } = this.quote
    this.settleInput(may_think || !streamed ? Math.min(this.byTime(), most_output) : 0)
  }

  /**
   * The Anthropic API says what a stream took in at its start and what it wrote at its end. In
   * between: what it took in, and for its output one token for each byte of content that came (no
   * token is less than a byte; never less than the output it named, never more than
   * `max_tokens`). Where the gateway cut the answer off and what came says nothing of what
   * was written (it may think; a JSON answer comes whole at its end), the output is bounded
   * by time instead: no model writes more than OUTPUT_TOKENS_PER_S.
   */
  private estimate(by: EndedBy, { tap, got }: Came, usage: Usage | undefined) {
    const { may_think, most_output } = this.quote
    const given_up = by !== 'end' && by !== 'upstream'
    const came = Math.max(num(usage?.output_tokens), tap.stream ? tap.payload() : got)
    const unseen = given_up && (may_think || !tap.stream)
    const output_tokens = Math.min(unseen ? Math.max(came, this.byTime()) : came, most_output)
    if (usage) return this.settle({ ...usage, output_tokens }, 0, true)
    if (given_up) return this.settleInput(output_tokens)
    // the model API ended it before it said anything of its usage: what came, as output
    if (output_tokens) this.settle({ output_tokens }, 0, true)
    else this.settle()
  }

  /**
   * Nothing was said of the input: every byte of the request a token, at the dearest price the
   * request can be billed at.
   */
  private settleInput(output_tokens: number) {
    const { input_reserve, price, sent } = this.quote
    const usd = input_reserve + cost({ output_tokens }, price)
    this.settle({ input_tokens: sent, output_tokens }, usd, true)
  }
}
