import { expect, it } from 'vitest'
import { Store } from '../store/store.js'
import { WorkItems } from './items.js'
import { KnownRepos } from './repos.js'
import { repoSettings } from './security.js'

it('an onboarded entry wins over a listed one; without a label it leaves intake to the listed one', () => {
  const items = new WorkItems(new Store(':memory:', '/tmp/unused'))
  const listed = (repo: string) => ({ repo, profile: 'p', config: 'listed', label: 'deps' })
  const sources = { security: { sources: ['dependabot'] } }
  const repos = new KnownRepos({
    items,
    projects: [listed('o/both'), listed('o/mute'), listed('o/listed')],
    repos: repoSettings({ 'o/both': sources, 'o/mute': sources, 'o/listed': sources }),
  })
  const onboard = (repo: string, label: string | null) =>
    items.repos.set({ repo, profile: null, config: 'own', label, checked: null })
  onboard('o/both', 'tiller')
  onboard('o/mute', null)

  expect(repos.projects()).toEqual([
    { repo: 'o/both', profile: '', config: 'own', label: 'tiller' },
    listed('o/mute'),
    listed('o/listed'),
  ])
  expect(repos.repoDefaults('o/both')).toEqual({ profile: '', config: 'own' })
  expect(repos.repoDefaults('o/mute')).toEqual({ profile: '', config: 'own' })
  expect(repos.repoDefaults('o/listed')).toEqual({ profile: 'p', config: 'listed' })
  expect(repos.repoDefaults('o/none')).toBeUndefined()
  expect(repos.sourceProjects('dependabot')).toEqual([
    { repo: 'o/both', profile: '', config: 'own' },
    { repo: 'o/mute', profile: '', config: 'own' },
    { repo: 'o/listed', profile: 'p', config: 'listed' },
  ])
  expect(repos.repositories().map((r) => [r.repo, r.source, r.label])).toEqual([
    ['o/both', 'onboarded', 'tiller'],
    ['o/listed', 'tiller.yaml', 'deps'],
    ['o/mute', 'onboarded', null],
  ])
})
