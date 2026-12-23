import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type Config,
  HARNESSES,
  mcpSettings,
  parseTranscript,
  recommendsAll,
  UserError,
} from '@codetiller/core'
import { type Context, Hono } from 'hono'
import { type ApiEnv, failed, isSafeId, type ServerContext } from '../context.js'
import { isRunFile, RUN_FILES, type RunFile } from './runs.js'

const str = (v: unknown, max = 20_000) => (typeof v === 'string' && v.length <= max ? v : undefined)

/** the most characters a message, a task body or an approach may have */
export const TEXT_MAX = 20_000

/**
 * A text field of a request body; absent is undefined. One that is not text, or is longer than
 * `max`, is refused with its name: dropping it would do the rest of the request without it.
 */
function field(b: Record<string, unknown>, key: string, max = TEXT_MAX) {
  const v = b[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new UserError(`${key} must be text`)
  if (v.length > max)
    throw new UserError(`${key} has ${v.length} characters; at most ${max} are taken`)
  return v
}

/** a text field that may be left out: `null` says the same as leaving it out */
const optional = (b: Record<string, unknown>, key: string, max = TEXT_MAX) =>
  b[key] === null ? undefined : field(b, key, max)

/** A factory call that answers with the task; a failure goes through `failed`. */
async function attempt<T>(c: Context<ApiEnv>, fn: () => T | Promise<T>) {
  try {
    return c.json({ ok: true as const, item: await fn() })
  } catch (e) {
    return failed(c, e)
  }
}

/** how the call came, for the timeline: `mcp` when through an MCP client (see `mcpGate`) */
const viaOf = (c: Context<ApiEnv>) => (c.get('mcp') ? ('mcp' as const) : undefined)

/** an entry of the factory that concluded nothing (no changes to verify) */
const NO_VERDICT = {
  status: 'none' as const,
  failing: [] as string[],
  removed: [] as string[],
  gone: [] as string[],
  sensitive: [] as string[],
  unproven: [] as string[],
  baseChecks: [] as string[],
  checks: [] as string[],
  more: {} as Record<string, number>,
}

/**
 * Where a task's approach stands: asked for and not written yet, written and waiting for a person,
 * the agent's run failed (a person may write it), approved (as written or corrected).
 */
type ApproachState = 'requested' | 'waiting' | 'failed' | 'approved'

/** Factory tasks. Mutations only queue/close work; nothing starts without a human. */
export const taskRoutes = (ctx: ServerContext) => {
  const factory = () => {
    if (!ctx.factory) throw new UserError('factory not enabled in this server')
    return ctx.factory
  }
  const readRunFile = (runId: string, rel: string) =>
    readFile(join(ctx.store.artifactsDir, runId, rel), 'utf8').catch(() => null)
  /** run (or the preflight's assessment run, or the approach's run) must belong to the task in the URL */
  const ownRun = (id: string, runId: string) => {
    if (!isSafeId(id) || !isSafeId(runId)) return undefined
    const run = factory().items.run(runId)
    if (run) return run.item_id === id ? { id: run.id, config_id: run.config_id } : undefined
    return factory().items.preflight(id)?.run_id === runId ||
      factory().items.approach(id)?.run_id === runId
      ? { id: runId, config_id: '' }
      : undefined
  }

  /** the harness of the task's config; undefined when the config cannot be read any more */
  const taskHarness = (id: string) =>
    factory()
      .modelOf(id)
      .then(
        (m) => m.harness,
        () => undefined,
      )

  /** the task's approach as the page shows it; `state` says where it stands */
  const approachOf = (id: string) => {
    const a = factory().items.approach(id)
    if (!a) return null
    const state: ApproachState =
      a.approved_text !== null
        ? 'approved'
        : a.agent_text !== null
          ? 'waiting'
          : a.run_id !== null
            ? 'failed'
            : 'requested'
    return {
      state,
      requested: a.requested,
      text: a.agent_text,
      approved_text: a.approved_text,
      approved_by: a.approved_by,
      approved_at: a.approved_at,
      corrected: a.corrected,
      run_id: a.run_id,
      cost_usd: a.cost_usd,
      written_at: a.written_at,
    }
  }

  return (
    new Hono<ApiEnv>()
      .get('/', (c) => {
        const items = factory().items
        const totals = items.totals()
        const experiments = items.experiments()
        return c.json({
          items: items.list().map((i) => ({
            ...i,
            /** run to try the factory itself: left out of the metrics */
            experiment: experiments.has(i.id),
            runs: totals.get(i.id)?.runs ?? 0,
            cost_usd: totals.get(i.id)?.cost_usd ?? 0,
          })),
        })
      })
      .get('/options', async (c) => c.json(await factory().options()))
      .get('/status', (c) => c.json(factory().status()))
      // factory settings a human changes from the UI: the default model of each harness
      .get('/settings', (c) => c.json(factory().modelSettings()))
      .put('/settings', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        try {
          const model = b.default_model === null ? null : str(b.default_model, 120)
          if (model === undefined) throw new UserError('default_model must be a model id or null')
          // absent: the harness that offers the model (claude-code for null)
          const harness = HARNESSES.find((h) => h === b.harness)
          if (b.harness !== undefined && !harness)
            throw new UserError(`harness must be one of ${HARNESSES.join(', ')}`)
          return c.json({
            ok: true as const,
            ...factory().setDefaultModel(model, harness, c.get('person')),
          })
        } catch (e) {
          return failed(c, e)
        }
      })
      // repositories the factory knows and what tiller.yaml factory.repos switches on for each
      .get('/repos', (c) => c.json({ repos: factory().repositories() }))
      .get('/metrics', (c) => c.json(factory().metrics()))
      .post('/sync', async (c) => {
        try {
          const { queued, closed, errors } = await factory().syncPrs()
          return c.json({ ok: true as const, queued, closed, errors })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/import', async (c) => {
        try {
          const { created, closed, errors } = await factory().importIssues(viaOf(c))
          // closed = tasks cancelled because their alerts (Dependabot, code scanning) are fixed or dismissed
          return c.json({ ok: true as const, imported: created.map((i) => i.id), closed, errors })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () => {
          const [title, body, repo] = [
            field(b, 'title', 300),
            field(b, 'body'),
            field(b, 'repo', 200),
          ]
          // through MCP the body names title, body and repo only (`mcpGate`): the profile and the
          // config are the repository's own, so a client chooses no model and no prompts
          const defaults = c.get('mcp') && repo ? factory().repoDefaults(repo) : undefined
          if (c.get('mcp') && repo && !defaults)
            throw new UserError(
              `${repo} is not a repository the factory knows (tiller repo add, or factory.projects in tiller.yaml): through MCP a task takes the repository's profile and config`,
            )
          const [dataset, config] = defaults
            ? [defaults.profile, defaults.config]
            : [field(b, 'dataset', 80), field(b, 'config', 80)]
          // no dataset: the sandbox comes from the repository or from its onboarding
          if (!title || body === undefined || !repo || dataset === undefined || !config)
            throw new UserError('title, body, repo and config are required')
          // tiller.yaml server.mcp.create_task: issue = an issue in the tracker, imported at once
          // (`off` never gets here: `mcpGate` refuses it)
          if (c.get('mcp') && (ctx.mcp ?? mcpSettings(undefined)).create_task === 'issue')
            return factory().openIssue({
              title,
              body,
              repo,
              person: c.get('person'),
              via: viaOf(c),
            })
          return factory().create({
            title,
            body,
            repo,
            dataset,
            config,
            ref: optional(b, 'ref', 200) || undefined,
            model: optional(b, 'model', 120) || undefined,
            person: c.get('person'),
            via: viaOf(c),
          })
        })
      })
      .get('/:id', async (c) => {
        const id = c.req.param('id')
        const item = isSafeId(id) ? factory().items.get(id) : undefined
        if (!item) return c.json({ error: 'task not found' }, 404)
        const events = factory().items.events(id)
        // the factory's latest verdict; a human's acceptance of removed tests is not one
        const verified = events.findLast((e) => e.kind === 'verification' && e.actor === 'factory')
        // which artifacts each run has, so the UI offers only views that exist
        const runs = await Promise.all(
          factory()
            .items.runs(id)
            .map(async (run) => {
              const present = await Promise.all(
                Object.entries(RUN_FILES).map(async ([k, rel]) =>
                  (await readRunFile(run.id, rel)) === null ? null : (k as RunFile),
                ),
              )
              return {
                ...run,
                /** the model this run used */
                model: ctx.store.getConfig(run.config_id)?.model ?? null,
                files: present.filter((f): f is RunFile => f !== null),
              }
            }),
        )
        const review = factory().items.pulls.review(id)
        const deepReview = factory().items.pulls.review(id, 'deep')
        const [reviewProofs = [], deepProofs = []] = await factory().readingProofs(
          id,
          review,
          deepReview,
        )
        const deepSend = deepReview
          ? await factory()
              .deepSendable(id)
              .catch(() => false)
          : false
        // a config file that is gone must not take the page down
        const model = await factory()
          .modelOf(id)
          .catch(() => null)
        return c.json({
          item,
          runs,
          events,
          pr: factory().items.pulls.pr(id) ?? null,
          /** how the PR stands against the branch it targets at the last sync: current, behind, conflict */
          prState: factory().items.pulls.state(id) ?? null,
          /** the branch the PR targets, as recorded when it opened; null = the default branch (or no PR) */
          prTarget: factory().items.pulls.target(id) ?? null,
          /** the factory's latest verdict on the branch; null = never verified */
          verification: verified
            ? {
                /** newly failing tests, tests that no longer run, changed files that decide the checks */
                ...(verified.verdict ?? NO_VERDICT),
                text: verified.text ?? '',
                run_id: verified.run_id,
                at: verified.at,
              }
            : null,
          /** the repository's own CI on the pull request, as last seen; null = never looked at */
          ci: factory().items.pulls.ci(id) ?? null,
          /**
           * the second reader's latest reading of the change (advisory); null = none. `proofs`: its
           * tests per finding (proven or claimed, the result on the branch and after the fix, a
           * proven one still open at the branch's head); empty = the reading proved nothing
           */
          review: review ? { ...review, proofs: reviewProofs } : null,
          /** the deep reader's latest reading, of a change to a path of `review.deep`; null = none */
          deepReview: deepReview ? { ...deepReview, proofs: deepProofs } : null,
          /** a person may send the deep reader's findings by hand (`review.deep_send`) */
          deepSend,
          reviewCost: factory().items.pulls.reviewCost(id),
          /**
           * the review loop (`review.fix: auto`): its rounds with their cost, each finding it weighed
           * with its outcome (open and refused first), and why it stopped; null = it never ran
           */
          reviewLoop: factory().items.loops.summary(id) ?? null,
          /** assessment before the first run: verdict, estimates, proposed split; null = none yet */
          preflight: factory().items.preflight(id) ?? null,
          preflightLimits: factory().preflightLimits ?? null,
          /**
           * the approach before the first run: what the agent wrote, what a person approved (and
           * who), and where it stands; null = none asked for or written
           */
          approach: approachOf(id),
          /** the factory writes approaches when asked (`factory.approach.enabled`) */
          approachEnabled: factory().approachEnabled,
          /** every question of the preflight carries a recommendation: Accept recommendations */
          preflightRecommends: recommendsAll(
            factory().items.preflight(id)?.report?.questions ?? [],
          ),
          /** a part of a split: its place in the series and the part it waits for; null = not a part */
          order: factory().orderOf(id),
          /**
           * what the task waits for by its files before its first run (a running task or an open
           * pull request its preflight estimate overlaps with), and why; null = nothing
           */
          hold: factory().heldBy(id),
          attempts: factory().attemptsOf(id),
          /** run to try the factory itself: left out of the metrics */
          experiment: factory().items.experiments().has(id),
          /** the model of the next run, where it comes from, and what a human may choose */
          model,
          models: model ? factory().modelSettings().models[model.harness] : [],
          canRun: factory().canRun,
        })
      })
      .get('/:id/diff', async (c) => {
        const id = c.req.param('id')
        if (!isSafeId(id) || !factory().items.get(id))
          return c.json({ error: 'task not found' }, 404)
        return c.json({ text: await factory().diff(id) })
      })
      .post('/:id/enqueue', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () =>
          factory().enqueue(c.req.param('id'), optional(b, 'message'), {
            skipPreflight: b.skipPreflight === true,
            // absent = keep; null = back to the default
            model: b.model === null ? null : field(b, 'model', 120) || undefined,
            outOfOrder: b.outOfOrder === true,
            asOne: b.asOne === true,
            acceptRecommendations: b.acceptRecommendations === true,
            approach: b.approach === true,
            person: c.get('person'),
            via: viaOf(c),
          }),
        )
      })
      // a person's: never an MCP write (`mcpWriteAllowed` lets neither through)
      .post('/:id/approach/approve', (c) =>
        attempt(c, () => factory().approveApproach(c.req.param('id'), c.get('person'))),
      )
      .post('/:id/approach/correct', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () => {
          const text = field(b, 'text')
          if (text === undefined) throw new UserError('text must be the approach, as text')
          return factory().correctApproach(c.req.param('id'), text, c.get('person'))
        })
      })
      .put('/:id/experiment', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () =>
          factory().setExperiment(c.req.param('id'), b.on === true, c.get('person')),
        )
      })
      .put('/:id/model', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () => {
          const model = b.model === null ? null : str(b.model, 120)
          if (model === undefined) throw new UserError('model must be a model id or null')
          return factory().setModel(c.req.param('id'), model, c.get('person'))
        })
      })
      .post('/:id/update', async (c) => {
        try {
          // answers once the merge is done; verification and push of a clean merge go on in the worker
          const { result } = await factory().update(c.req.param('id'), c.get('person'))
          return c.json({ ok: true as const, result })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/ci', async (c) => {
        try {
          // hand the failing CI checks and the end of their logs to the agent
          await factory().fixCi(c.req.param('id'), 'human', c.get('person'))
          return c.json({ ok: true as const })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/review/send', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        return attempt(c, () => {
          // the findings by number (concerns first), or all / concerns / notes
          const which =
            Array.isArray(b.findings) && b.findings.every((n) => typeof n === 'number')
              ? (b.findings as number[])
              : b.findings === 'all' || b.findings === 'concerns' || b.findings === 'notes'
                ? b.findings
                : undefined
          if (which === undefined)
            throw new UserError('findings must be finding numbers, all, concerns or notes')
          // the reading the person saw: a newer one is never sent unseen
          const reading = str(b.reading, 200)
          if (!reading) throw new UserError('reading (the run id of the reading shown) is required')
          // whose findings: the second reader's unless said (the deep reader's: `review.deep_send`)
          if (b.reader !== undefined && b.reader !== 'second' && b.reader !== 'deep')
            throw new UserError('reader must be second or deep')
          return factory().sendReview(c.req.param('id'), which, {
            reading,
            person: c.get('person'),
            reader: b.reader === 'deep' ? 'deep' : 'second',
          })
        })
      })
      .post('/:id/verify', async (c) => {
        const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
        try {
          // answers once the request is taken; the suite runs in the worker
          const { accepted } = await factory().verifyAgain(c.req.param('id'), {
            acceptRemoved: b.acceptRemoved === true,
            acceptChecks: b.acceptChecks === true,
            person: c.get('person'),
          })
          return c.json({ ok: true as const, accepted: accepted.length })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/split', async (c) => {
        try {
          const created = await factory().split(c.req.param('id'), c.get('person'))
          return c.json({ ok: true as const, created: created.map((i) => i.id) })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/attempts', async (c) => {
        try {
          const body = (await c.req.json().catch(() => ({}))) as {
            models?: unknown
            count?: unknown
          }
          const models = Array.isArray(body.models)
            ? body.models.filter((m): m is string => typeof m === 'string')
            : undefined
          const count = typeof body.count === 'number' ? body.count : undefined
          const group = await factory().attempts(c.req.param('id'), {
            models,
            count,
            person: c.get('person'),
          })
          return c.json({ ok: true as const, attempts: group.map((i) => i.id) })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/pick', async (c) => {
        try {
          const t = await factory().pick(c.req.param('id'), c.get('person'))
          return c.json({ ok: true as const, picked: t.id })
        } catch (e) {
          return failed(c, e)
        }
      })
      .post('/:id/complete', (c) =>
        attempt(c, () => factory().complete(c.req.param('id'), c.get('person'))),
      )
      .post('/:id/cancel', (c) =>
        attempt(c, () => factory().cancel(c.req.param('id'), c.get('person'), viaOf(c))),
      )
      .get('/:id/runs/:runId/transcript', async (c) => {
        const run = ownRun(c.req.param('id'), c.req.param('runId'))
        if (!run) return c.json({ error: 'run not found' }, 404)
        const raw = (await readRunFile(run.id, 'transcript.jsonl')) ?? ''
        // a preflight's or an approach's run records no config of its own: it ran on the task's
        const harness = (ctx.store.getConfig(run.config_id)?.harness ??
          (await taskHarness(c.req.param('id'))) ??
          'claude-code') as Config['harness']
        return c.json({ events: parseTranscript(harness, raw) })
      })
      .get('/:id/runs/:runId/files/:file', async (c) => {
        const run = ownRun(c.req.param('id'), c.req.param('runId'))
        const file = c.req.param('file')
        if (!run || !isRunFile(file)) return c.json({ error: 'not found' }, 404)
        const text = await readRunFile(run.id, RUN_FILES[file])
        if (text === null) return c.json({ error: 'not found' }, 404)
        return c.json({ file, text })
      })
  )
}
