import { HARNESSES, type Harness } from '../config/config.js'
import { isLocalModel } from '../sandbox/local-models.js'
import { modelRefusal } from '../sandbox/model-api.js'
import { priceFor } from '../sandbox/prices.js'
import { UserError } from '../util/errors.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'

/** Models on offer, per harness: a harness runs only the models of its own provider. */
export type ModelsByHarness = Partial<Record<Harness, string[]>>

/**
 * tiller.yaml `factory.models`: a map from harness to its models, or the older flat list, which
 * is read as the models of `claude-code`. A broken value is an error when the file is read.
 */
export function modelsByHarness(raw: unknown): ModelsByHarness {
  const list = (v: unknown, what: string) => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
      throw new UserError(`tiller.yaml ${what} must be a list of strings`)
    return v as string[]
  }
  if (raw === undefined || raw === null) return {}
  if (Array.isArray(raw)) return { 'claude-code': list(raw, 'factory.models') }
  if (typeof raw !== 'object')
    throw new UserError('tiller.yaml factory.models: a list, or a list per harness')
  const out: ModelsByHarness = {}
  for (const [key, v] of Object.entries(raw)) {
    if (!(HARNESSES as readonly string[]).includes(key))
      throw new UserError(
        `tiller.yaml factory.models.${key.slice(0, 40)}: not a harness (${HARNESSES.join(', ')})`,
      )
    out[key as Harness] = list(v ?? [], `factory.models.${key}`)
  }
  return out
}

/**
 * settings key of a harness's default model. `default_model` predates the harnesses and stays
 * the one of `claude-code`, so a default set before keeps applying.
 */
const defaultKey = (harness: Harness) =>
  harness === 'claude-code' ? 'default_model' : `default_model.${harness}`

/** Which model a task runs on: the task's own choice, the factory default, or its config file. */
export class Models {
  constructor(
    private readonly deps: Pick<FactoryDeps, 'items' | 'models' | 'prices' | 'localModels'>,
  ) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /** The models a human may choose for tasks of this harness. */
  offered(harness: Harness): string[] {
    return this.deps.models?.[harness] ?? []
  }

  /** the factory default of a harness; undefined = each task's config decides */
  standard(harness: Harness) {
    return this.items.settings.get(defaultKey(harness))
  }

  /**
   * Models a human may choose from (tiller.yaml `factory.models`) and the default if one is set,
   * per harness. Every harness is listed, with nothing on offer when tiller.yaml names none.
   */
  settings(): {
    models: Record<Harness, string[]>
    default_model: Record<Harness, string | null>
  } {
    const per = <T>(f: (h: Harness) => T) =>
      Object.fromEntries(HARNESSES.map((h) => [h, f(h)])) as Record<Harness, T>
    return {
      models: per((h) => this.offered(h)),
      default_model: per((h) => this.standard(h) ?? null),
    }
  }

  /** The harness whose list offers the model; undefined = none does. */
  harnessOf(model: string): Harness | undefined {
    return HARNESSES.find((h) => this.offered(h).includes(model))
  }

  /**
   * A model the harness does not offer is refused here, before anything is queued: a model of
   * another harness (another provider) with a message saying so.
   */
  check(model: string, harness: Harness) {
    const name = model.slice(0, 80)
    if (!this.offered(harness).includes(model)) {
      const other = this.harnessOf(model)
      if (other)
        throw new UserError(
          `model ${name} is a ${other} model and this task's agent config runs ${harness}: choose one of factory.models.${harness}, or an agent config with harness ${other}`,
        )
      throw new UserError(
        `model ${name} is not offered for ${harness}: add it to factory.models.${harness} in tiller.yaml`,
      )
    }
    // a model on a harness that does not speak its API would fail at its first call
    const refused = modelRefusal(model, harness, this.deps.localModels)
    if (refused) throw new UserError(refused)
    // a model of the local model server costs nothing: it needs no price
    if (!isLocalModel(model, this.deps.localModels) && !priceFor(model, this.deps.prices))
      throw new UserError(
        `model ${name} has no price: add it under prices in tiller.yaml, or under factory.local_models.models when a local model server runs it`,
      )
  }

  /**
   * The model tasks of a harness run on unless one is chosen for the task; null = each task's
   * config decides. Without a harness it is the one that offers the model (`claude-code` for null).
   */
  setDefault(model: string | null, harness?: Harness, person?: string) {
    const h = harness ?? (model === null ? undefined : this.harnessOf(model)) ?? 'claude-code'
    if (model !== null) this.check(model, h)
    this.items.settings.set(defaultKey(h), model, person)
    return this.settings()
  }

  /**
   * Choose the model of one task, whose config runs `harness`; applies from its next run.
   * null = back to the default. `person`: who chose, when the proxy said.
   */
  set(item: WorkItem, model: string | null, harness: Harness, person?: string) {
    const id = item.id
    if (model !== null) this.check(model, harness)
    if ((this.items.model(id) ?? null) === model) return item
    this.items.setModel(id, model)
    const text = model ? `model for the next runs: ${model}` : 'model for the next runs: default'
    this.items.event(id, 'human', 'state', text, { person })
    return item
  }

  /** Task's choice, then the factory default of the config's harness, then the config file. */
  choice(itemId: string, config: { model: string; harness: Harness }): ModelChoice {
    const own = this.items.model(itemId)
    if (own) return { model: own, source: 'task' }
    const standard = this.standard(config.harness)
    if (standard) return { model: standard, source: 'default' }
    return { model: config.model, source: 'config' }
  }
}
