import { z } from 'zod'
import type { Config } from '../config/config.js'
import { UserError } from '../util/errors.js'

/**
 * tiller.yaml `factory.model_limits.<model>`: how big a task one run of this model can take
 * (`max_files`, `max_concepts`, for the preflight) and how far one run may go (`max_turns`,
 * `timeout_s`, `budget_usd`). A small model loses track over many files; a large one finishes
 * more in one run. What an entry leaves out comes from the level below it.
 */
export const ModelLimitsSchema = z
  .object({
    max_files: z.number().int().positive().optional(),
    max_concepts: z.number().int().positive().optional(),
    max_turns: z.number().int().positive().optional(),
    timeout_s: z.number().positive().optional(),
    budget_usd: z.number().positive().optional(),
  })
  .strict()

export type ModelLimits = z.infer<typeof ModelLimitsSchema>
export type ModelLimitsByModel = Record<string, ModelLimits>

/** tiller.yaml `factory.model_limits`: a map from model id to its limits; absent = none. */
export function modelLimitsSetting(raw: unknown): ModelLimitsByModel {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new UserError('tiller.yaml factory.model_limits: a map from model id to its limits')
  const out: ModelLimitsByModel = {}
  for (const [model, v] of Object.entries(raw)) {
    const parsed = ModelLimitsSchema.safeParse(v ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue?.path.length ? `.${issue.path.join('.')}` : ''
      throw new UserError(
        `tiller.yaml factory.model_limits.${model.slice(0, 80)}${where}: ${issue?.message ?? 'invalid'}`,
      )
    }
    out[model] = parsed.data
  }
  return out
}

type RunLimitKey = keyof Config['limits']

/**
 * Where one run limit came from: the model's entry in `factory.model_limits`, the agent config,
 * the factory itself (the fixed, lower turns and time of a read-only run), or what was left of
 * the repository's `security.max_cost_usd_per_day` (`daily`, the budget of a run the factory
 * started on its own).
 */
export type RunLimitSource = 'model' | 'config' | 'factory' | 'daily'
export type RunLimitSources = Record<RunLimitKey, RunLimitSource>

/** Where each run limit of a run on a model with this entry comes from. */
export function runLimitSources(entry: ModelLimits | undefined): RunLimitSources {
  const from = (k: RunLimitKey): RunLimitSource => (entry?.[k] !== undefined ? 'model' : 'config')
  return {
    max_turns: from('max_turns'),
    timeout_s: from('timeout_s'),
    budget_usd: from('budget_usd'),
  }
}

/**
 * The run limits of a run on a model with this entry: the entry over the agent config, field by
 * field. A model without an entry runs with the config's limits.
 */
export function runLimits(
  config: Pick<Config, 'limits'>,
  entry: ModelLimits | undefined,
): Config['limits'] {
  return {
    max_turns: entry?.max_turns ?? config.limits.max_turns,
    timeout_s: entry?.timeout_s ?? config.limits.timeout_s,
    budget_usd: entry?.budget_usd ?? config.limits.budget_usd,
  }
}

/** One line for `tiller task show`: each run limit with where it came from, when that is known. */
export function describeRunLimits(limits: Config['limits'], from?: RunLimitSources): string {
  const at = (k: RunLimitKey) => (from ? ` (${from[k]})` : '')
  return [
    `${limits.max_turns} turns${at('max_turns')}`,
    `${limits.timeout_s} s${at('timeout_s')}`,
    `$${limits.budget_usd.toFixed(2)}${at('budget_usd')}`,
  ].join(' · ')
}
