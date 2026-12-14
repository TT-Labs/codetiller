import { priceFor } from '../sandbox/prices.js'
import { UserError } from '../util/errors.js'
import type { FactoryDeps, ModelChoice } from './deps.js'
import type { WorkItems } from './items.js'
import type { WorkItem } from './model.js'

/** settings key: the model tasks run on unless one is chosen for the task */
const DEFAULT_MODEL = 'default_model'

/** Which model a task runs on: the task's own choice, the factory default, or its config file. */
export class Models {
  constructor(private readonly deps: Pick<FactoryDeps, 'items' | 'models' | 'prices'>) {}

  private get items(): WorkItems {
    return this.deps.items
  }

  /** the factory default; undefined = each task's config decides */
  standard() {
    return this.items.settings.get(DEFAULT_MODEL)
  }

  /** Models a human may choose from (tiller.yaml `factory.models`), and the default if one is set. */
  settings(): { models: string[]; default_model: string | null } {
    return {
      models: this.deps.models ?? [],
      default_model: this.standard() ?? null,
    }
  }

  /** A model outside the offered list is refused here, before anything is queued. */
  check(model: string) {
    if (!(this.deps.models ?? []).includes(model))
      throw new UserError(
        `model ${model.slice(0, 80)} is not offered: add it to factory.models in tiller.yaml`,
      )
    if (!priceFor(model, this.deps.prices))
      throw new UserError(`model ${model} has no price: add it under prices in tiller.yaml`)
  }

  /** The model tasks run on unless one is chosen for the task; null = each task's config decides. */
  setDefault(model: string | null) {
    if (model !== null) this.check(model)
    this.items.settings.set(DEFAULT_MODEL, model)
    return this.settings()
  }

  /** Choose the model of one task; applies from its next run. null = back to the default. */
  set(item: WorkItem, model: string | null) {
    const id = item.id
    if (model !== null) this.check(model)
    if ((this.items.model(id) ?? null) === model) return item
    this.items.setModel(id, model)
    const text = model ? `model for the next runs: ${model}` : 'model for the next runs: default'
    this.items.event(id, 'human', 'state', text)
    return item
  }

  /** Task's choice, then the factory default, then the config file. */
  choice(itemId: string, configModel: string): ModelChoice {
    const own = this.items.model(itemId)
    if (own) return { model: own, source: 'task' }
    const standard = this.standard()
    if (standard) return { model: standard, source: 'default' }
    return { model: configModel, source: 'config' }
  }
}
