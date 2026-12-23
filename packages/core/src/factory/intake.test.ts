import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RepoProfileSchema } from '../profile/profile.js'
import { DockerSandbox } from '../sandbox/sandbox.js'
import { Store } from '../store/store.js'
import { GitWorkspaces } from '../workspace/git.js'
import { AUTO_QUEUED } from './auto-queue.js'
import { FactoryBase } from './base.js'
import {
  type CodeScanningAlert,
  type CodeScanningState,
  codeScanningTask,
} from './code-scanning.js'
import { type AlertGroup, alertTask, type DependabotAlert, groupAlerts } from './dependabot.js'
import type { FactoryDeps } from './deps.js'
import { checkEventRows, reword } from './event-rows.testing.js'
import { Factory } from './factory.js'
import { WorkItems } from './items.js'
import type { WorkItem } from './model.js'
import { repoSettings } from './security.js'
import { seedState } from './state.testing.js'
import { alertIntake, alertOf, intakeRoot, notes, spend, taskOf } from './test-support.testing.js'

checkEventRows()

it('intake imports each labelled issue once and never queues it', async () => {
  const { root, remote, g } = intakeRoot()
  const issues = [
    { number: 3, title: 'First', body: 'b3', url: 'https://github.com/o/r/issues/3' },
    { number: 5, title: 'Second', body: 'b5', url: 'https://github.com/o/r/issues/5' },
  ]
  const asked: string[] = []
  const items = new WorkItems(new Store(':memory:', join(root, 'artifacts')))
  const factory = new Factory({
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    tracker: {
      ready: async (repo, label) => {
        asked.push(`${repo}:${label}`)
        if (repo === 'o/broken') throw new Error('403')
        return issues
      },
    },
    projects: [
      { repo: 'o/broken', profile: 'p', config: 'c', label: 'tiller' },
      { repo: 'o/r', profile: 'p', config: 'c', label: 'tiller' },
    ],
  })
  expect(factory.canImport).toBe(true)
  const { created, errors } = await factory.importIssues()
  expect(errors).toEqual(['o/broken: 403'])
  expect(asked).toEqual(['o/broken:tiller', 'o/r:tiller'])
  expect(created.map((i) => [i.title, i.state, i.source, i.external_url])).toEqual([
    ['First', 'IMPORTED', 'github', 'https://github.com/o/r/issues/3'],
    ['Second', 'IMPORTED', 'github', 'https://github.com/o/r/issues/5'],
  ])
  expect(created[0]?.base_commit).toBe(g(remote, 'rev-parse', 'HEAD').trim())
  // imported by the factory itself: the timeline carries no mark
  expect(items.events(created[0]?.id as string)[0]).toMatchObject({ kind: 'created', via: null })
  // second poll: nothing new
  expect((await factory.importIssues()).created).toEqual([])
  expect(items.list()).toHaveLength(2)
  // asked for through an MCP client: the tasks it creates say so
  issues.push({ number: 7, title: 'Third', body: 'c', url: 'https://github.com/o/r/issues/7' })
  const [third] = (await factory.importIssues('mcp')).created
  expect(items.events(third?.id as string)[0]).toMatchObject({ kind: 'created', via: 'mcp' })
})

it('create_task of an MCP client opens an issue with the label and imports it at once, once', async () => {
  const { root } = intakeRoot()
  const store = new Store(':memory:', join(root, 'artifacts'))
  const items = new WorkItems(store)
  // a fake tracker: what was opened is what intake then lists
  const opened: { repo: string; title: string; body: string; labels: string[] }[] = []
  const tracker = {
    ready: async (repo: string, label: string) =>
      opened
        .filter((o) => o.repo === repo && o.labels.includes(label))
        .map((o, i) => ({
          number: i + 1,
          title: o.title,
          body: o.body,
          url: `https://github.com/${repo}/issues/${i + 1}`,
        })),
    open: async (repo: string, issue: { title: string; body: string; labels: string[] }) => {
      // only these keys reach the tracker
      expect(Object.keys(issue).sort()).toEqual(['body', 'labels', 'title'])
      opened.push({ repo, ...issue })
      const number = opened.length
      return { number, ...issue, url: `https://github.com/${repo}/issues/${number}` }
    },
  }
  const deps: FactoryDeps = {
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    tracker,
    projects: [{ repo: 'o/r', profile: 'p', config: 'c', label: 'ready for ai' }],
  }
  const factory = new Factory(deps)
  // an import asked for at the same time waits for the issue's task: no second task of it
  const [item, intake] = await Promise.all([
    factory.openIssue({ title: ' Add a flag ', body: 'so that x', repo: 'o/r', via: 'mcp' }),
    factory.importIssues(),
  ])
  expect(opened).toEqual([
    {
      repo: 'o/r',
      title: 'Add a flag',
      body: 'so that x\n\n---\n_Opened through MCP (`create_task`) by the codetiller factory._',
      labels: ['ready for ai'],
    },
  ])
  expect(item).toMatchObject({
    title: 'Add a flag',
    state: 'IMPORTED',
    source: 'github',
    external_url: 'https://github.com/o/r/issues/1',
    dataset: 'p',
    config: 'c',
  })
  expect(item.body).toMatch(/Opened through MCP/)
  expect(intake.created).toEqual([])
  expect(items.list()).toHaveLength(1)
  expect(items.events(item.id)[0]).toMatchObject({ kind: 'created', via: 'mcp' })
  expect((await factory.importIssues()).created).toEqual([])

  // the client's text is posted as the factory: mentions, images, HTML and references are inert
  const loud = await factory.openIssue({
    title: 'Tell them',
    body: 'cc @octocat and @org/team ![x](https://evil.example/p.png?d=1) <img src="https://evil.example/q"> fixes #12\n`@kept`',
    repo: 'o/r',
    via: 'mcp',
  })
  const posted = opened.at(-1)?.body ?? ''
  // each is broken by a zero-width space; the text reads as the client wrote it
  expect(posted).not.toMatch(/!\[|<img|@octocat|@org|#12|@kept/)
  expect(posted.replaceAll('\u200B', '')).toContain(
    'cc @octocat and @org/team ![x](https://evil.example/p.png?d=1) <img src="https://evil.example/q"> fixes #12\n`@kept`',
  )
  // the task keeps the client's words: the agent reads them, the forge does not
  expect(loud.body).toBe(posted.replaceAll('\u200B', ''))
  expect(loud.body).not.toBe(posted)

  // a repository without a label: refused with the next step, nothing opened
  items.repos.set({ repo: 'o/n', profile: null, config: 'c', label: null, checked: null })
  await expect(factory.openIssue({ title: 't', body: 'b', repo: 'o/n' })).rejects.toThrow(
    /o\/n has no issue label.*tiller repo add o\/n --label tiller.*server\.mcp\.create_task: local/,
  )
  expect(factory.status().repos).toEqual([
    { repo: 'o/n', label: null },
    { repo: 'o/r', label: 'ready for ai' },
  ])
  // a tracker that cannot open issues, and none at all
  for (const t of [{ ready: tracker.ready }, undefined]) {
    const f = new Factory({
      ...deps,
      items: new WorkItems(new Store(':memory:', root)),
      tracker: t,
    })
    await expect(f.openIssue({ title: 't', body: 'b', repo: 'o/r' })).rejects.toThrow(
      /no tracker that can open issues.*create_task: local/,
    )
  }
  expect(opened).toHaveLength(2)
})

it('dependabot intake: one task per package, each alert once, never queued', async () => {
  const alert = alertOf
  const { items, factory, live, asked, opened, stated, numbers, ran } = alertIntake([
    alert(1, 'lodash'),
    alert(2, 'minimist'),
    alert(3, 'lodash'),
    alert(5, 'qs'),
    alert(6, 'qs'),
  ])
  live.problems = ['Dependabot alert 9 is not imported: unexpected dependency.package.name']
  expect(factory.canImport).toBe(true)

  const first = await factory.importIssues()
  expect(asked).toEqual(['o/other:tiller'])
  expect(opened).toEqual(['o/r'])
  expect(first.errors).toEqual([
    'o/r: Dependabot alert 9 is not imported: unexpected dependency.package.name',
  ])
  // `queue: manual`: importing queues nothing
  expect(first.created.map((i) => [i.id, i.title, i.state, i.source, i.external_url])).toEqual([
    [
      'T-1',
      'Update vulnerable lodash (npm)',
      'IMPORTED',
      'dependabot',
      'https://github.com/o/r/security/dependabot/1',
    ],
    [
      'T-2',
      'Update vulnerable minimist (npm)',
      'IMPORTED',
      'dependabot',
      'https://github.com/o/r/security/dependabot/2',
    ],
    [
      'T-3',
      'Update vulnerable qs (npm)',
      'IMPORTED',
      'dependabot',
      'https://github.com/o/r/security/dependabot/5',
    ],
  ])
  expect(items.get('T-1')?.body).toBe(
    alertTask(groupAlerts([alert(1, 'lodash'), alert(3, 'lodash')])[0] as AlertGroup).body,
  )
  expect([numbers('T-1'), numbers('T-2'), numbers('T-3')]).toEqual([[1, 3], [2], [5, 6]])
  expect(items.queued()).toEqual([])

  // the same alerts again: nothing new
  expect(await factory.importIssues()).toMatchObject({ created: [], closed: [] })
  expect(items.list()).toHaveLength(3)

  // a new alert of a package whose task is only imported joins it, and its text is made again
  live.open = [...live.open, alert(4, 'lodash')]
  expect((await factory.importIssues()).created).toEqual([])
  expect(numbers('T-1')).toEqual([1, 3, 4])
  expect(items.get('T-1')?.body).toContain('- Alert 4: GHSA-aaaa-bbbb-cccc, severity high;')
  expect(items.events('T-1').at(-1)?.text).toBe('Dependabot alert 4 added to this task')

  // T-1 has run, T-2 is queued and has not: only T-2 is cancelled when its alert is gone
  seedState(items, 'T-1', ['IMPORTED'], 'QUEUED')
  ran('T-1')
  seedState(items, 'T-2', ['IMPORTED'], 'QUEUED')
  live.open = [alert(6, 'qs')]
  live.states = { 1: 'fixed', 2: 'dismissed', 3: 'fixed', 4: 'fixed', 5: 'fixed' }
  const gone = await factory.importIssues()
  expect(gone.closed).toEqual(['T-2'])
  expect(items.get('T-2')?.state).toBe('CANCELLED')
  expect(items.events('T-2').at(-1)?.text).toBe('Dependabot alert 2 dismissed → CANCELLED')
  expect(items.get('T-1')?.state).toBe('QUEUED')
  // T-3 still has an open alert; nobody asked about T-1's, it ran
  expect(items.get('T-3')?.state).toBe('IMPORTED')
  expect(stated).toEqual([2])

  // the list no longer shows alert 6, and GitHub says it is open: the task stays
  live.open = []
  expect((await factory.importIssues()).closed).toEqual([])
  expect(stated).toEqual([2, 5, 6])
  expect(items.get('T-3')?.state).toBe('IMPORTED')
  live.states[6] = 'auto_dismissed'
  expect((await factory.importIssues()).closed).toEqual(['T-3'])
  expect(items.events('T-3').at(-1)?.text).toBe(
    'Dependabot alert 5 fixed, 6 auto dismissed → CANCELLED',
  )

  // a new alert of a package whose task is cancelled is a task of its own
  live.open = [alert(7, 'minimist')]
  expect((await factory.importIssues()).created.map((i) => [i.id, i.state])).toEqual([
    ['T-4', 'IMPORTED'],
  ])
  expect(numbers('T-4')).toEqual([7])
})

it('security.queue: auto queues a task from alerts, never one from an issue', async () => {
  const t = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')], undefined, { queue: 'auto' })
  // an issue of the same repository, imported earlier: its text is untrusted input
  const issue = taskOf(t, 'github')
  const r = await t.factory.importIssues()
  expect(r.created.map((i) => i.id)).toEqual(['T-2', 'T-3'])
  expect(r.queued).toEqual(['T-2', 'T-3'])
  expect(t.items.queued().map((i) => i.id)).toEqual(['T-2', 'T-3'])
  expect(t.items.get(issue)?.state).toBe('IMPORTED')
  expect(t.items.events(issue).map((e) => e.kind)).toEqual(['created'])
  // the timeline names the setting that queued it
  expect(t.items.events('T-2').at(-1)).toMatchObject({
    actor: 'factory',
    kind: 'enqueued',
    text: 'queued automatically: tiller.yaml factory.repos.o/r.security.queue is auto',
  })
  // queued as a human would: the preflight is not skipped
  expect(t.items.preflight('T-2')).toBeUndefined()
  // an issue is not queued whatever the settings say, on a later pass either
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(t.items.get(issue)?.state).toBe('IMPORTED')
})

it('security.queue: auto with an issue source still never queues the issue', async () => {
  const { root } = intakeRoot()
  const items = new WorkItems(new Store(':memory:', join(root, 'artifacts')))
  const factory = new Factory({
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    tracker: {
      ready: async () => [
        { number: 3, title: 'Bump it', body: 'b', url: 'https://github.com/o/r/issues/3' },
      ],
    },
    projects: [{ repo: 'o/r', profile: 'p', config: 'c', label: 'tiller' }],
    repos: repoSettings({ 'o/r': { security: { sources: ['issues'], queue: 'auto' } } }),
  })
  const r = await factory.importIssues()
  expect(r.created.map((i) => [i.id, i.state])).toEqual([['T-1', 'IMPORTED']])
  expect(r.queued).toEqual([])
  expect(items.queued()).toEqual([])
})

it('security.max_per_day: over it a task stays imported, says why once, and is queued the next UTC day', async () => {
  const t = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')], undefined, {
    queue: 'auto',
    max_per_day: 1,
  })
  expect((await t.factory.importIssues()).queued).toEqual(['T-1'])
  expect(t.items.get('T-2')?.state).toBe('IMPORTED')
  const why =
    'not queued automatically: tiller.yaml factory.repos.o/r.security.max_per_day (1) reached: 1 task(s) queued automatically on 2026-12-19 (UTC); stays IMPORTED'
  expect(notes(t, 'T-2')).toEqual([why])
  // the last moment of the day: still over, and said once only
  t.clock.at = '2026-12-19T23:59:59.999Z'
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(notes(t, 'T-2')).toEqual([why])
  // a new UTC day starts the count again
  t.clock.at = '2026-12-20T00:00:00.000Z'
  expect((await t.factory.importIssues()).queued).toEqual(['T-2'])
  expect(t.items.get('T-2')?.state).toBe('QUEUED')
})

it('the daily limits count and say once by the cause of an entry, whatever its words', async () => {
  const t = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')], undefined, {
    queue: 'auto',
    max_per_day: 1,
  })
  expect((await t.factory.importIssues()).queued).toEqual(['T-1'])
  expect(t.items.events('T-1').at(-1)).toMatchObject({ cause: 'auto_queued', detail: null })
  expect(t.items.events('T-2').at(-1)).toMatchObject({
    cause: 'not_auto_queued',
    detail: { reason: 'daily_limit', setting: 'max_per_day', day: '2026-12-19', limit: 1, used: 1 },
  })
  reword(t.items)
  // still one queued today, and the note on the other task is there already
  const { securityDay } = new FactoryBase(t.deps, () => {})
  expect(securityDay.queued('o/r', '2026-12-19')).toBe(1)
  expect(securityDay.startedByFactory(t.items.get('T-1') as WorkItem)).toBe(true)
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(notes(t, 'T-2')).toHaveLength(1)
  // nor is a task of alerts whose earlier task ended told twice why a human queues it
  seedState(t.items, 'T-1', ['QUEUED'], 'FAILED')
  const again = (await t.factory.importIssues()).created[0]?.id as string
  expect(t.items.events(again).at(-1)).toMatchObject({
    cause: 'not_auto_queued',
    detail: { reason: 'ended_before', ended: 'alert 1 in T-1 (FAILED)' },
  })
  reword(t.items)
  await t.factory.importIssues()
  expect(notes(t, again)).toHaveLength(1)
})

it('a run that did not start for the cost limit counts as the note of the day, whatever its words', async () => {
  const t = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')], undefined, {
    queue: 'auto',
    max_cost_usd_per_day: 1.5,
  })
  await t.factory.importIssues()
  spend(t, 'T-1', 'preflight', 1.5)
  await t.factory.execute('T-2')
  expect(t.items.events('T-2').at(-1)).toMatchObject({
    cause: 'run_not_started',
    detail: { reason: 'daily_limit', setting: 'max_cost_usd_per_day', to: 'IMPORTED' },
  })
  reword(t.items)
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(notes(t, 'T-2')).toHaveLength(1)
  // another day is said again
  t.clock.at = '2026-12-20T10:00:00.000Z'
  t.store.sql.run('UPDATE work_preflights SET created_at = ?', t.clock.at)
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(t.items.events('T-2').at(-1)?.cause).toBe('not_auto_queued')
  expect(notes(t, 'T-2')).toHaveLength(2)
})

it("security.max_cost_usd_per_day counts the runs, preflights and reviews of the day's security tasks", async () => {
  const t = alertIntake([alertOf(1, 'lodash')], undefined, {
    queue: 'auto',
    max_cost_usd_per_day: 5,
  })
  // yesterday's spending is yesterday's
  t.clock.at = '2026-12-18T22:00:00.000Z'
  const old = taskOf(t, 'dependabot')
  spend(t, old, 'run', 10)
  seedState(t.items, old, ['IMPORTED'], 'COMPLETED')
  t.clock.at = '2026-12-19T10:00:00.000Z'
  // an issue's task is no security task
  const issue = taskOf(t, 'github')
  spend(t, issue, 'run', 100)
  const d = taskOf(t, 'dependabot')
  seedState(t.items, d, ['IMPORTED'], 'COMPLETED')
  spend(t, d, 'preflight', 1.5)
  spend(t, d, 'review', 1.5)
  spend(t, d, 'run', 1.99)
  // $4.99 of $5: queued
  const first = await t.factory.importIssues()
  expect(first.queued).toEqual(first.created.map((i) => i.id))
  expect(first.queued).toHaveLength(1)
  // $5 of $5: the next one stays imported
  t.store.sql.run('UPDATE work_runs SET cost_usd = 2 WHERE id = ?', `run-${d}`)
  t.live.open = [alertOf(1, 'lodash'), alertOf(2, 'qs')]
  const second = await t.factory.importIssues()
  const qs = second.created[0]?.id as string
  expect(second.queued).toEqual([])
  expect(t.items.get(qs)?.state).toBe('IMPORTED')
  expect(notes(t, qs)).toEqual([
    'not queued automatically: tiller.yaml factory.repos.o/r.security.max_cost_usd_per_day ($5.00) spent: $5.00 on 2026-12-19 (UTC); stays IMPORTED',
  ])
})

it('security.queue: auto never queues again a task of alerts whose earlier task failed or was cancelled', async () => {
  const t = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')], undefined, { queue: 'auto' })
  expect((await t.factory.importIssues()).queued).toEqual(['T-1', 'T-2'])
  seedState(t.items, 'T-1', ['QUEUED'], 'FAILED')
  t.factory.cancel('T-2')
  const again = await t.factory.importIssues()
  expect(again.created.map((i) => [i.id, i.state])).toEqual([
    ['T-3', 'IMPORTED'],
    ['T-4', 'IMPORTED'],
  ])
  expect(again.queued).toEqual([])
  expect(t.items.get('T-1')?.state).toBe('FAILED')
  expect(notes(t, 'T-3')).toEqual([
    'not queued automatically: an earlier task of its alerts ended without a change (alert 1 in T-1 (FAILED)); a human queues it',
  ])
  expect(notes(t, 'T-4')).toEqual([
    'not queued automatically: an earlier task of its alerts ended without a change (alert 2 in T-2 (CANCELLED)); a human queues it',
  ])
  // on the next day as well, and said once
  t.clock.at = '2026-12-20T08:00:00.000Z'
  expect((await t.factory.importIssues()).queued).toEqual([])
  expect(notes(t, 'T-3')).toHaveLength(1)
  // a human queues it: from there it is the human's
  await t.factory.enqueue('T-3')
  expect(t.items.events('T-3').at(-1)).toMatchObject({ actor: 'human', kind: 'enqueued' })
})

it('the note of a daily limit is said once per limit and UTC day, whatever the amount', async () => {
  const t = alertIntake([alertOf(1, 'lodash')], undefined, {
    queue: 'auto',
    max_cost_usd_per_day: 5,
  })
  const d = taskOf(t, 'dependabot')
  seedState(t.items, d, ['IMPORTED'], 'COMPLETED')
  spend(t, d, 'preflight', 5)
  await t.factory.importIssues()
  const id = t.items.list().find((i) => i.title.includes('lodash'))?.id as string
  expect(t.items.get(id)?.state).toBe('IMPORTED')
  expect(notes(t, id)).toEqual([
    'not queued automatically: tiller.yaml factory.repos.o/r.security.max_cost_usd_per_day ($5.00) spent: $5.00 on 2026-12-19 (UTC); stays IMPORTED',
  ])
  // more spent the same day: the amount differs, the note is not said again
  spend(t, d, 'review', 2)
  await t.factory.importIssues()
  expect(notes(t, id)).toHaveLength(1)
  // the next day, spent again: one note for that day
  t.clock.at = '2026-12-20T09:00:00.000Z'
  spend(t, d, 'review', 6)
  await t.factory.importIssues()
  await t.factory.importIssues()
  expect(notes(t, id)).toEqual([
    'not queued automatically: tiller.yaml factory.repos.o/r.security.max_cost_usd_per_day ($5.00) spent: $5.00 on 2026-12-19 (UTC); stays IMPORTED',
    'not queued automatically: tiller.yaml factory.repos.o/r.security.max_cost_usd_per_day ($5.00) spent: $6.00 on 2026-12-20 (UTC); stays IMPORTED',
  ])
})

it('dependabot intake: alerts for the manifest and the lockfile of a package make one task (tiller-sandbox)', async () => {
  const at = (number: number, pkg: string, manifest: string) => ({
    ...alertOf(number, pkg),
    manifest,
  })
  const { items, factory, live, numbers } = alertIntake([
    at(17, 'lodash', 'apps/web/package.json'),
    at(18, 'lodash', 'pnpm-lock.yaml'),
    at(19, 'minimist', 'apps/web/package.json'),
    at(20, 'minimist', 'pnpm-lock.yaml'),
  ])
  const first = await factory.importIssues()
  expect(first.created.map((i) => [i.id, i.title])).toEqual([
    ['T-1', 'Update vulnerable lodash (npm)'],
    ['T-2', 'Update vulnerable minimist (npm)'],
  ])
  expect([numbers('T-1'), numbers('T-2')]).toEqual([
    [17, 18],
    [19, 20],
  ])
  for (const id of ['T-1', 'T-2'])
    expect(items.get(id)?.body).toContain(
      'as required by `apps/web/package.json` and `pnpm-lock.yaml`.',
    )

  // a new advisory for lodash, raised for both files, joins T-1
  live.open = [
    ...live.open,
    at(21, 'lodash', 'apps/web/package.json'),
    at(22, 'lodash', 'pnpm-lock.yaml'),
  ]
  expect((await factory.importIssues()).created).toEqual([])
  expect(numbers('T-1')).toEqual([17, 18, 21, 22])
  expect(items.get('T-1')?.body).toContain(
    '- Alert 22: GHSA-aaaa-bbbb-cccc, severity high, in `pnpm-lock.yaml`;',
  )

  // lodash fixed in both files: T-1 is cancelled, T-2 stays
  live.open = live.open.filter((a) => a.package !== 'lodash')
  live.states = { 17: 'fixed', 18: 'fixed', 21: 'fixed', 22: 'fixed' }
  expect((await factory.importIssues()).closed).toEqual(['T-1'])
  expect(items.get('T-2')?.state).toBe('IMPORTED')
})

it('dependabot intake: tasks imported per manifest before keep working', async () => {
  const at = (number: number, manifest: string) => ({ ...alertOf(number, 'lodash'), manifest })
  const { items, factory, live, numbers } = alertIntake([])
  // as the earlier intake left them: one task for the manifest, one for the lockfile
  const old = (manifest: string, n: number) => {
    const item = items.create({
      title: `Update vulnerable lodash (npm) in \`${manifest}\``,
      body: 'old text',
      repo: 'o/r',
      dataset: 'p',
      config: 'c',
      base_commit: 'abc',
      source: 'dependabot',
      external_url: null,
    })
    items.alerts.add(item.id, 'o/r', 'dependabot', [at(n, manifest)])
    return item.id
  }
  expect([old('package.json', 1), old('pnpm-lock.yaml', 2)]).toEqual(['T-1', 'T-2'])

  // their alerts are known: nothing new
  live.open = [at(1, 'package.json'), at(2, 'pnpm-lock.yaml')]
  expect((await factory.importIssues()).created).toEqual([])
  expect(items.list()).toHaveLength(2)

  // a new alert of the package joins an open task of it, whichever file it names
  live.open = [...live.open, at(3, 'pnpm-lock.yaml')]
  expect((await factory.importIssues()).created).toEqual([])
  expect(numbers('T-1')).toEqual([1, 3])
  expect(items.get('T-1')?.body).toContain('as required by `package.json` and `pnpm-lock.yaml`.')

  // fixed: each is cancelled on its own alerts
  live.open = [at(2, 'pnpm-lock.yaml')]
  live.states = { 1: 'fixed', 3: 'fixed' }
  expect((await factory.importIssues()).closed).toEqual(['T-1'])
  expect(items.get('T-2')?.state).toBe('IMPORTED')

  // cancelled: its alert, still open, comes in again as a task of the new kind
  factory.cancel('T-2')
  const again = await factory.importIssues()
  expect(again.created.map((i) => [i.id, i.title])).toEqual([
    ['T-3', 'Update vulnerable lodash (npm)'],
  ])
  expect(numbers('T-3')).toEqual([2])
})

it('dependabot intake: an alert that just joined a task keeps it from being cancelled', async () => {
  const { items, factory, live, numbers } = alertIntake([alertOf(1, 'lodash')])
  await factory.importIssues()
  // in one pass: alert 1 is fixed and alert 4 of the same package comes in
  live.open = [alertOf(4, 'lodash')]
  live.states = { 1: 'fixed' }
  expect((await factory.importIssues()).closed).toEqual([])
  expect(numbers('T-1')).toEqual([1, 4])
  expect(items.get('T-1')?.state).toBe('IMPORTED')
})

it('dependabot intake: an open alert whose task was cancelled or failed comes in again', async () => {
  const { items, factory, numbers } = alertIntake([alertOf(1, 'lodash'), alertOf(2, 'qs')])
  await factory.importIssues()
  factory.cancel('T-1')
  seedState(items, 'T-2', ['IMPORTED'], 'FAILED')
  const again = await factory.importIssues()
  expect(again.created.map((i) => [i.id, i.title, i.state])).toEqual([
    ['T-3', 'Update vulnerable lodash (npm)', 'IMPORTED'],
    ['T-4', 'Update vulnerable qs (npm)', 'IMPORTED'],
  ])
  expect([numbers('T-3'), numbers('T-4')]).toEqual([[1], [2]])
  // and once only
  expect((await factory.importIssues()).created).toEqual([])
})

it('dependabot intake: while the task of a package is queued or further, a new alert waits for it to end', async () => {
  const { items, factory, live, numbers } = alertIntake([alertOf(1, 'lodash')])
  await factory.importIssues()
  for (const state of ['QUEUED', 'RUNNING', 'PR_OPEN'] as const) {
    seedState(items, 'T-1', ['IMPORTED', 'QUEUED', 'RUNNING'], state)
    live.open = [alertOf(1, 'lodash'), alertOf(4, 'lodash')]
    expect((await factory.importIssues()).created).toEqual([])
    expect(items.list()).toHaveLength(1)
    // not part of T-1 either: its text and its run stay as they were
    expect(numbers('T-1')).toEqual([1])
  }
  // merged: alert 1 is fixed by it, alert 4 is still open and becomes a task of its own
  seedState(items, 'T-1', ['PR_OPEN'], 'COMPLETED')
  live.open = [alertOf(4, 'lodash')]
  expect((await factory.importIssues()).created.map((i) => i.id)).toEqual(['T-2'])
  expect(numbers('T-2')).toEqual([4])
})

it('dependabot intake: a task and its alerts are written together or not at all', async () => {
  const { items, factory, numbers } = alertIntake([alertOf(1, 'lodash')])
  const add = items.alerts.add.bind(items.alerts)
  items.alerts.add = () => {
    throw new Error('disk full')
  }
  expect((await factory.importIssues()).errors).toEqual(['o/r: Dependabot alerts: disk full'])
  expect(items.list()).toEqual([])
  items.alerts.add = add
  expect((await factory.importIssues()).created).toHaveLength(1)
  expect(items.list()).toHaveLength(1)
  expect(numbers(items.list()[0]?.id as string)).toEqual([1])
})

it('dependabot intake: a task that ran while its alerts were asked about is not cancelled', async () => {
  let ranMeanwhile = () => {}
  const { items, factory, live, ran } = alertIntake([alertOf(1, 'lodash')], () => ranMeanwhile())
  await factory.importIssues()
  seedState(items, 'T-1', ['IMPORTED'], 'QUEUED')
  // while GitHub is asked, the worker runs T-1 and a human queues it again
  ranMeanwhile = () => {
    if (!items.runs('T-1').length) ran('T-1')
  }
  live.open = []
  live.states = { 1: 'fixed' }
  expect((await factory.importIssues()).closed).toEqual([])
  expect(items.get('T-1')?.state).toBe('QUEUED')
})

it('dependabot intake is off without the source, whatever the label', async () => {
  const items = new WorkItems(new Store(':memory:', '/tmp/unused'))
  items.repos.set({ repo: 'o/r', profile: null, config: 'c', label: null, checked: null })
  const tracker = {
    ready: async () => [],
    dependabot: {
      open: async () => {
        throw new Error('not asked')
      },
      state: async () => 'open' as const,
    },
  }
  const deps = {
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces('/tmp/unused-cache'),
    root: '/tmp/unused-root',
    tracker,
  }
  // no label, no dependabot: nothing to import from
  expect(new Factory(deps).canImport).toBe(false)
  const off = new Factory({
    ...deps,
    repos: repoSettings({ 'o/r': { security: { sources: ['code-scanning'] } } }),
  })
  expect(off.canImport).toBe(false)
  await expect(off.importIssues()).rejects.toThrow(/no tracker configured/)
  const on = new Factory({
    ...deps,
    repos: repoSettings({ 'o/r': { security: { sources: ['dependabot'] } } }),
  })
  expect(on.canImport).toBe(true)
  expect(await on.importIssues()).toEqual({
    created: [],
    closed: [],
    queued: [],
    errors: ['o/r: Dependabot alerts: not asked'],
  })
})

const scanOf = (number: number, more: Partial<CodeScanningAlert> = {}): CodeScanningAlert => ({
  number,
  state: 'open',
  rule: 'js/sql-injection',
  severity: 'high',
  tool: 'CodeQL',
  path: 'src/db.ts',
  startLine: 10,
  endLine: 12,
  message: 'This query depends on a user-provided value.',
  url: `https://github.com/o/r/security/code-scanning/${number}`,
  ...more,
})

/** A factory whose o/r takes code scanning alerts from a fake tracker: `live` is what GitHub says. */
function scanIntake(
  open: CodeScanningAlert[],
  security: Record<string, unknown> = {},
  /** the repository takes Dependabot alerts too, read by this */
  dependabot?: () => Promise<{ alerts: DependabotAlert[]; problems: string[] }>,
) {
  const { root, remote, g } = intakeRoot()
  // the files the alerts name, on the default branch
  mkdirSync(join(remote, 'src'))
  for (const f of ['src/db.ts', 'src/view.ts']) writeFileSync(join(remote, f), 'x')
  g(remote, 'add', '-A')
  g(remote, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'src')
  const store = new Store(':memory:', join(root, 'artifacts'))
  const items = new WorkItems(store)
  const profile = RepoProfileSchema.parse({
    image: 'i',
    toolchains: [{ lockfile: 'l', setup: 's', test: 't', cache: { volume: 'v', path: '/p' } }],
    parser: 'vitest-json',
  })
  items.repos.set({ repo: 'o/r', profile, config: 'c', label: null, checked: null })
  const live: {
    open: CodeScanningAlert[]
    problems: string[]
    states: Record<number, CodeScanningState>
  } = { open, problems: [], states: {} }
  const stated: number[] = []
  const tools: (readonly string[])[] = []
  const factory = new Factory({
    items,
    sandbox: new DockerSandbox(),
    workspaces: new GitWorkspaces(join(root, 'cache')),
    root,
    tracker: {
      ready: async () => [],
      codeScanning: {
        open: async (_repo, t) => {
          tools.push(t)
          return { alerts: live.open, problems: live.problems }
        },
        state: async (_repo, n) => {
          stated.push(n)
          return live.states[n] ?? 'open'
        },
      },
      ...(dependabot
        ? { dependabot: { open: dependabot, state: async () => 'open' as const } }
        : {}),
    },
    repos: repoSettings({
      'o/r': {
        security: {
          sources: dependabot ? ['dependabot', 'code-scanning'] : ['code-scanning'],
          ...security,
        },
      },
    }),
  })
  const ran = (id: string) => {
    if (!store.getConfig('cfg'))
      store.sql.run(
        `INSERT INTO configs (id, harness, model, skills, prompt_template_hash, limits, created_at)
         VALUES ('cfg', 'claude-code', 'm', '[]', 'h', '{}', 't')`,
      )
    items.startRun({ id: `run-${id}`, item_id: id, config_id: 'cfg', session_id: null })
  }
  return { items, factory, live, stated, ran, tools }
}

it('code scanning intake: one alert, one task, once; of the listed tools, at the minimum severity', async () => {
  const { items, factory, live, tools } = scanIntake([
    scanOf(1),
    scanOf(2, { severity: 'low', rule: 'js/unused' }),
    scanOf(3, { tool: 'Semgrep', rule: 'semgrep.rule' }),
    scanOf(4, { rule: 'js/xss', path: 'src/view.ts', startLine: 5, endLine: 5 }),
  ])
  live.problems = ['Code scanning alert 9 is not imported: unexpected rule.id']
  expect(factory.canImport).toBe(true)
  const first = await factory.importIssues()
  expect(tools).toEqual([['CodeQL']])
  expect(first.errors).toEqual(['o/r: Code scanning alert 9 is not imported: unexpected rule.id'])
  expect(first.created.map((i) => [i.id, i.title, i.state, i.source, i.external_url])).toEqual([
    [
      'T-1',
      'Fix `js/sql-injection` in `db.ts`',
      'IMPORTED',
      'code-scanning',
      'https://github.com/o/r/security/code-scanning/1',
    ],
    [
      'T-2',
      'Fix `js/xss` in `view.ts`',
      'IMPORTED',
      'code-scanning',
      'https://github.com/o/r/security/code-scanning/4',
    ],
  ])
  expect(items.get('T-1')?.body).toBe(codeScanningTask(scanOf(1)).body)
  // rule id in `package`, tool in `ecosystem`, path in `manifest`
  expect(items.alerts.forItem('T-2')).toMatchObject([
    {
      source: 'code-scanning',
      number: 4,
      package: 'js/xss',
      ecosystem: 'CodeQL',
      manifest: 'src/view.ts',
    },
  ])
  expect(items.queued()).toEqual([])
  // the same alerts again: nothing new
  expect((await factory.importIssues()).created).toEqual([])
  expect(items.list()).toHaveLength(2)
})

it('code scanning intake: an alert fixed or dismissed elsewhere cancels its task that has not run', async () => {
  const { items, factory, live, stated, ran } = scanIntake([scanOf(1), scanOf(2), scanOf(3)])
  await factory.importIssues()
  // T-1 has run: it stays whatever its alert does
  seedState(items, 'T-1', ['IMPORTED'], 'QUEUED')
  ran('T-1')
  live.open = [scanOf(3)]
  live.states = { 1: 'fixed', 2: 'dismissed' }
  const r = await factory.importIssues()
  expect(r.closed).toEqual(['T-2'])
  expect(stated).toEqual([2])
  expect(items.get('T-2')?.state).toBe('CANCELLED')
  expect(items.events('T-2').at(-1)?.text).toBe('Code scanning alert 2 dismissed → CANCELLED')
  expect(items.get('T-1')?.state).toBe('QUEUED')
  // gone from the list and still open (say, below the minimum severity now): the task stays
  live.open = []
  expect((await factory.importIssues()).closed).toEqual([])
  expect(items.get('T-3')?.state).toBe('IMPORTED')
  // the alert of a cancelled task, open again, is a task of its own
  live.open = [scanOf(2)]
  expect((await factory.importIssues()).created.map((i) => i.id)).toEqual(['T-4'])
})

it('code scanning intake: an alert whose path is no file of the repository is not imported', async () => {
  const { items, factory } = scanIntake([
    scanOf(1, { path: 'src/missing.ts' }),
    scanOf(2, { path: 'src' }),
    scanOf(3),
  ])
  const r = await factory.importIssues()
  expect(r.created.map((i) => i.title)).toEqual(['Fix `js/sql-injection` in `db.ts`'])
  expect(r.errors).toHaveLength(2)
  expect(r.errors[0]).toMatch(
    /^o\/r: Code scanning alert 1 is not imported: its path is not a file of the repository at [0-9a-f]{8}$/,
  )
  expect(r.errors[1]).toMatch(/alert 2 is not imported/)
  expect(items.alerts.of('o/r', 'code-scanning').map((a) => a.number)).toEqual([3])
})

it('code scanning intake: queued automatically with security.queue: auto', async () => {
  const { items, factory } = scanIntake([scanOf(1)], { queue: 'auto' })
  const r = await factory.importIssues()
  expect(r.queued).toEqual(['T-1'])
  expect(items.get('T-1')?.state).toBe('QUEUED')
  expect(items.events('T-1').at(-1)?.text).toContain(AUTO_QUEUED)
})

// a source not read this pass has not had its fixed or dismissed alerts cancel their tasks
it('security.queue: auto queues only the tasks of a source read this pass', async () => {
  const { items, factory } = scanIntake([scanOf(1)], { queue: 'auto' }, async () => {
    throw new Error('GitHub 502')
  })
  const d = items.create({
    title: 'Update vulnerable lodash (npm)',
    body: 'b',
    repo: 'o/r',
    dataset: 'p',
    config: 'c',
    base_commit: 'abc',
    source: 'dependabot',
    external_url: null,
  }).id
  const r = await factory.importIssues()
  expect(r.errors).toEqual(['o/r: Dependabot alerts: GitHub 502'])
  expect(r.queued).toEqual(['T-2'])
  expect(items.get('T-2')?.source).toBe('code-scanning')
  expect(items.get(d)?.state).toBe('IMPORTED')
})

it('code scanning intake is off without the source or without the tracker reading them', async () => {
  const off = scanIntake([scanOf(1)], { sources: ['dependabot'] })
  // the tracker reads no Dependabot alerts here: nothing to import from
  expect(off.factory.canImport).toBe(false)
})
