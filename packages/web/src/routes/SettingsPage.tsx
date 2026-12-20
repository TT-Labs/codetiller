import { type FactorySettings, useRepos, useSetDefaultModel, useSettings } from '../api'
import { Badge } from '../components/ui/Badge'
import { Field, Select } from '../components/ui/form'
import { Card, PageHeader } from '../components/ui/layout'
import { ErrorBox, Loading } from '../components/ui/states'
import { usePageTitle } from '../title'

const FROM_CONFIG = ''

/** the agents a config can name, as the settings list them */
type Harness = keyof FactorySettings['models']

/** a harness whose agent has no adapter yet: its models can be listed, a run on it stops */
const NOT_RUNNABLE: ReadonlySet<string> = new Set(['codex'])

const LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
}

/** What a human sets for the whole factory. Per-task choices live on the task. */
export function SettingsPage() {
  usePageTitle('Settings')
  const settings = useSettings()
  const set = useSetDefaultModel()
  const s = settings.data
  // claude-code always, so an installation without any models is told where to list them
  const harnesses = s
    ? (Object.keys(s.models) as Harness[]).filter(
        (h) => h === 'claude-code' || s.models[h].length || s.default_model[h],
      )
    : []
  return (
    <>
      <PageHeader
        title="Settings"
        description="Apply to every task from its next run. A task can have a model of its own; choose it on the task."
      />
      {settings.error ? <ErrorBox error={settings.error} /> : null}
      {!s ? (
        settings.error ? null : (
          <Loading what="settings" />
        )
      ) : (
        <Card className="max-w-xl">
          <div className="space-y-3 px-5 py-4">
            {harnesses.map((h) => {
              const models = s.models[h]
              const current = s.default_model[h]
              return (
                <Field
                  key={h}
                  label={`Default model: ${LABEL[h] ?? h}${NOT_RUNNABLE.has(h) ? ' (not runnable yet)' : ''}`}
                  hint={
                    models.length
                      ? `Tasks whose agent config runs ${h} and that have no model of their own run on this one. Runs already finished keep showing the model they used.`
                      : `No models on offer: list them under factory.models.${h} in tiller.yaml.`
                  }
                >
                  <Select
                    value={current ?? FROM_CONFIG}
                    disabled={set.isPending || !models.length}
                    onChange={(e) =>
                      set.mutate({
                        harness: h,
                        model: e.target.value === FROM_CONFIG ? null : e.target.value,
                      })
                    }
                  >
                    <option value={FROM_CONFIG}>Each task's agent config decides</option>
                    {models.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                    {/* a default that is no longer on offer: shown, so it can be seen and changed */}
                    {current && !models.includes(current) ? (
                      <option value={current}>{current} (no longer offered)</option>
                    ) : null}
                  </Select>
                </Field>
              )
            })}
            {set.error ? <ErrorBox error={set.error} /> : null}
            <p className="text-fg-subtle text-xs leading-relaxed">
              A task offers only the models of its agent config's harness. The model gateway
              forwards only the model a run was started with and stops the run at the budget of its
              agent config. Offered models and prices: tiller.yaml.
            </p>
          </div>
        </Card>
      )}
      <Repositories />
    </>
  )
}

/**
 * What security work each repository may do on its own. Read-only here: the factory's operator
 * grants it in tiller.yaml `factory.repos`, never the repository or the UI.
 */
function Repositories() {
  const repos = useRepos()
  return (
    <Card className="mt-4 max-w-xl">
      <div className="space-y-3 px-5 py-4">
        <div>
          <h2 className="font-medium text-13 text-fg">Repositories</h2>
          <p className="text-fg-subtle text-xs leading-relaxed">
            Security work switched on per repository. Set in tiller.yaml under factory.repos; off
            unless set there.
          </p>
        </div>
        {repos.error ? <ErrorBox error={repos.error} /> : null}
        {!repos.data ? (
          repos.error ? null : (
            <Loading what="repositories" />
          )
        ) : repos.data.repos.length ? (
          <ul className="divide-y divide-line">
            {repos.data.repos.map((r) => (
              <li key={r.repo} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-mono text-13 text-fg">{r.repo}</span>
                {r.on.length ? (
                  r.on.map((o) => (
                    <Badge key={o} tone="warning">
                      {o}
                    </Badge>
                  ))
                ) : (
                  <Badge>security off</Badge>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-fg-muted text-xs">
            No repositories: onboard one with `tiller repo add` or list it in factory.projects.
          </p>
        )}
      </div>
    </Card>
  )
}
