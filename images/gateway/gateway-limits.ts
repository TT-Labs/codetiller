// What the gateway holds runs, requests and answers to.
import { MB } from './common.ts'

// The most a request body may be (TILLER_MAX_BODY_MB replaces it, up to the model API's own 32).
// A body is parsed, checked and written out again in memory, which takes several times its size:
// the limit is what the gateway's heap (`--max-old-space-size`, set where it is started) takes.
export const MAX_BODY = 16 * MB

// Request bodies are held in memory whole until they went upstream, in up to three copies
// outside the heap (as it came, joined, written out again). One run may hold so many times the
// largest body, all runs together so many: beyond it a request waits (429, 503) instead of the
// gateway running out of memory and forgetting every run with its restart.
export const RUN_BODIES = 1
export const ALL_BODIES = 3

// MB of heap the gateway needs for each MB of the largest body: text that is not Latin-1 takes
// two bytes a character, as it came, parsed and written out again. Checked when it starts.
export const HEAP_PER_BODY_MB = 8

// The most values a JSON body may have, counted as its `{`, `[` and `,` outside strings. Parsed,
// each takes up to some 100 bytes of heap however few bytes it had in the body (`{},`), so the
// size of a body alone does not bound what parsing it takes. Far above any real request.
export const MAX_VALUES = 200_000

// a body comes whole within this long, or the request is refused and its bytes are let go
const BODY_DEADLINE_MS = 30_000

// After the agent hung up, the gateway reads on for what the answer cost: START_WAIT_MS for
// the first event of a stream (what the request took in), END_WAIT_MS for the end of a JSON
// answer (where its usage is).
const START_WAIT_MS = 15_000
const END_WAIT_MS = 10 * 60_000

// The most output tokens a model writes in a second: what an answer the gateway cut off is
// taken to have written where what came of it does not say (thinking that is not shown, a JSON
// answer that comes whole at its end). Twice the fastest current model at standard speed (some
// 200 tokens a second; a faster `speed` is refused); it must stay above what any model reaches.
export const OUTPUT_TOKENS_PER_S = 400

// how long the model API is taken to write on after the gateway cut it off, until it notices
const CUT_NOTICED_MS = 2_000

// the most of one answer, decoded, that is passed on: beyond it the answer is cut
const MAX_ANSWER = 64 * MB

// The most of an answer that is kept to read its usage from: a line of a stream, or the value of
// one field. Answers pass through the gateway many at once and each may be MAX_ANSWER; what is
// longer than this is read as it passes (`jsonFields`), never held.
export const KEPT = 16 * 1024

// how long closing a run waits for its requests in flight to end by themselves; after it they
// are ended and charged as answers cut off
const CLOSE_GRACE_MS = 3_000

// how long the report of a closed run is kept, for a factory that asks again
const CLOSED_KEPT_MS = 10 * 60_000
export const CLOSED_MAX = 10_000

// how soon what could not be written down (a full disk) is tried again
export const WRITE_AGAIN_MS = 1_000

// requests of one run in flight, billed or not, as a multiple of the model calls it may have at
// once (`max_parallel`): checked before a body is read
export const IN_FLIGHT_FACTOR = 2

// the most of an agent's own text (a tool type, a model name) a refusal reason quotes
export const REASON_TEXT = 200

// the most a whole reason may be, and how many different ones a run's report keeps apart
export const REASON_MAX = 400
export const REASONS_MAX = 32
export const OTHER_REASONS = 'other'

// the most a model writes in one answer: what a request without a usable `max_tokens` is held to
export const MAX_OUTPUT = 128_000

/** What the gateway holds requests and answers to; an installation or a test may say otherwise. */
export const LIMITS = {
  maxBody: MAX_BODY,
  bodyDeadlineMs: BODY_DEADLINE_MS,
  startWaitMs: START_WAIT_MS,
  endWaitMs: END_WAIT_MS,
  cutNoticedMs: CUT_NOTICED_MS,
  maxAnswer: MAX_ANSWER,
  closeGraceMs: CLOSE_GRACE_MS,
  closedKeptMs: CLOSED_KEPT_MS,
}
