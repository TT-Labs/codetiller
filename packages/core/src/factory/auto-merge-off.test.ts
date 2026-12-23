import { expect, it } from 'vitest'
import { enablingEvent } from './auto-merge.js'
import { checkEventRows, oldRow } from './event-rows.testing.js'
import {
  eligibleTask,
  lockfileTask,
  resolvesTo,
  T22_LOCK,
  T22_LODASH,
  t22Alert,
} from './test-support.testing.js'

checkEventRows()

it('a crash while asking GitHub never leaves the factory auto-merge looking like a human one', async () => {
  const asked = await eligibleTask()
  // the factory stopped after asking: GitHub turned it on, no answer was recorded
  asked.items.say(asked.item.id, 'pr', enablingEvent(7, asked.head))
  asked.pr.autoMerge = true
  asked.pr.head = 'f'.repeat(40)
  await asked.factory.syncPrs()
  // still the factory's: turned off once the head moved
  expect(asked.calls).toEqual(['disable #7'])

  // the same, on the same head: GitHub's "on" is recorded, so a later switch-off is someone's
  const seen = await eligibleTask()
  const at2 = seen.head.slice(0, 7)
  seen.items.say(seen.item.id, 'pr', enablingEvent(7, seen.head))
  seen.pr.autoMerge = true
  await seen.factory.syncPrs()
  expect(seen.timeline().at(-1)).toBe(
    `auto-merge enabled on PR #7 at ${at2}: GitHub shows it on; the factory had stopped before its answer was recorded`,
  )
  await seen.factory.syncPrs()
  expect(seen.timeline()).toHaveLength(2)
  seen.pr.autoMerge = false
  await seen.factory.syncPrs()
  expect(seen.timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge turned off on GitHub on PR #7 at ${at2}: someone turned it off`),
  )
  // and it is never turned on again
  await seen.factory.syncPrs()
  expect(seen.calls).toEqual([])
  // GitHub never turned it on: asked again, not taken for a human's switch-off
  const lost = await eligibleTask()
  lost.items.say(lost.item.id, 'pr', enablingEvent(7, lost.head))
  await lost.factory.syncPrs()
  expect(lost.timeline().at(1)).toBe(
    `auto-merge not confirmed on PR #7 at ${lost.head.slice(0, 7)}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`,
  )
  // decided again in the same pass
  expect(lost.calls).toEqual(['gate main', `enable #7 ${lost.head}`])
})

it('no answer to the request for auto-merge keeps the factory the owner: on GitHub it is confirmed, off it is decided again', async () => {
  const { factory, head, calls, timeline, pr, deps } = await eligibleTask()
  const at = head.slice(0, 7)
  const enable = deps.forge.enableAutoMerge
  // the request times out, and GitHub did turn it on
  deps.forge.enableAutoMerge = async () => {
    calls.push('enable (no answer)')
    pr.autoMerge = true
    pr.draft = false
    throw new Error('GitHub POST /graphql: fetch failed')
  }
  await factory.syncPrs()
  // the entry stays open: no "not enabled"
  expect(timeline()).toEqual([`enabling auto-merge on PR #7 at ${at}: asking GitHub`])
  deps.forge.enableAutoMerge = enable
  await factory.syncPrs()
  expect(timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge enabled on PR #7 at ${at}: GitHub shows it on`),
  )
  // a later switch-off is someone's
  pr.autoMerge = false
  await factory.syncPrs()
  expect(timeline().at(-1)).toMatch(
    new RegExp(`^auto-merge turned off on GitHub on PR #7 at ${at}`),
  )
  expect(calls).toEqual(['gate main', 'enable (no answer)'])

  // the request fails with a 502, and GitHub did not turn it on: decided again, and turned on
  const off = await eligibleTask()
  const enableOff = off.deps.forge.enableAutoMerge
  off.deps.forge.enableAutoMerge = async () => {
    off.calls.push('enable (502)')
    throw new Error('GitHub POST /graphql: 502 bad gateway')
  }
  await off.factory.syncPrs()
  off.deps.forge.enableAutoMerge = enableOff
  await off.factory.syncPrs()
  const at2 = off.head.slice(0, 7)
  expect(off.calls).toEqual(['gate main', 'enable (502)', 'gate main', `enable #7 ${off.head}`])
  expect(off.timeline().map((t) => t?.split('\n')[0])).toEqual([
    `enabling auto-merge on PR #7 at ${at2}: asking GitHub`,
    `auto-merge not confirmed on PR #7 at ${at2}: no answer from GitHub was recorded (the factory stopped, or the request failed), and auto-merge is off; decided again`,
    `enabling auto-merge on PR #7 at ${at2}: asking GitHub`,
    `auto-merge enabled on PR #7 at ${at2} (squash): tiller.yaml factory.repos.o/r.security.merge is auto, merge_only allows patch`,
  ])
})

it('an unconfirmed auto-merge GitHub shows off is asked again only when GitHub never turned it on; a person switching it off is recorded', async () => {
  /** the factory asked at `head` a minute ago and no answer was recorded; GitHub shows auto-merge off */
  const asked = async () => {
    const fx = await eligibleTask()
    fx.items.say(fx.item.id, 'pr', enablingEvent(7, fx.head))
    const status = fx.deps.forge.status
    fx.deps.forge.status = async (r, n) => ({ ...(await status(r, n)), author: 'tiller-bot' })
    return fx
  }
  const later = (s: number) => new Date(Date.now() + s * 1000).toISOString()

  // GitHub turned it on and alice turned it off: hers, never on again for this pull request
  const human = await asked()
  const at = human.head.slice(0, 7)
  human.events.push(
    { kind: 'enabled', at: later(1), actor: 'tiller-bot', bot: false },
    { kind: 'disabled', at: later(2), actor: 'alice', bot: false },
  )
  await human.factory.syncPrs()
  expect(human.timeline().at(-1)).toBe(
    `auto-merge turned off on GitHub on PR #7 at ${at}: alice turned it off; the factory does not turn auto-merge on again for this pull request, a human merges`,
  )
  await human.factory.syncPrs()
  expect(human.calls).toEqual([])

  // an earlier switch-off, long before the factory asked, does not count: asked again
  const old = await asked()
  old.events.push({ kind: 'disabled', at: '2020-01-01T00:00:00Z', actor: 'alice', bot: false })
  await old.factory.syncPrs()
  expect(old.timeline().at(1)).toMatch(/^auto-merge not confirmed on PR #7 at /)
  expect(old.calls).toEqual(['gate main', `enable #7 ${old.head}`])

  // on and off with nobody GitHub names: the head is left to a human, never asked again
  const unsure = await asked()
  unsure.events.push(
    { kind: 'enabled', at: later(1), actor: 'tiller-bot', bot: false },
    { kind: 'disabled', at: later(2), actor: null, bot: false },
  )
  await unsure.factory.syncPrs()
  expect(unsure.timeline().at(-1)).toBe(
    `auto-merge not enabled on PR #7 at ${unsure.head.slice(0, 7)}: no answer from GitHub was recorded and auto-merge is off; GitHub shows auto-merge enabled by tiller-bot, disabled by nobody GitHub names since the factory asked, so the factory does not ask again; the pull request stays a draft, a human merges`,
  )
  await unsure.factory.syncPrs()
  expect(unsure.calls).toEqual([])

  // GitHub's events cannot be read: the same
  const unread = await asked()
  unread.deps.forge.autoMergeEvents = async () => {
    throw new Error('GitHub POST /graphql: 502 bad gateway')
  }
  await unread.factory.syncPrs()
  expect(unread.timeline().at(-1)).toMatch(
    /^auto-merge not enabled on PR #7 at \w+: no answer from GitHub was recorded and auto-merge is off; GitHub's auto-merge events could not be read, so the factory does not ask again/,
  )
  expect(unread.calls).toEqual([])
})

it('before a new commit is pushed, auto-merge the factory enabled is turned off; if it cannot be, nothing is pushed', async () => {
  const deliver = async (
    disable: () => Promise<void>,
    onGitHub = true,
    entry = 'auto-merge enabled on PR #1 at abc1234 (squash): …',
    damaged = false,
  ) => {
    const calls: string[] = []
    const fx = await lockfileTask({
      files: { 'pnpm-lock.yaml': T22_LOCK },
      alerts: [t22Alert('< 4.17.22')],
      registry: T22_LODASH,
      write: resolvesTo('4.18.1'),
      passes: true,
      prs: [],
      // the pull request is open, with auto-merge the factory enabled for an earlier head
      before: (items, item) => {
        items.pulls.setPr(item.id, { number: 1, url: 'https://github.com/o/r/pull/1' })
        // (by the build before the entries had a cause)
        oldRow(items, item.id, 'pr', entry)
        if (damaged) oldRow(items, item.id, 'pr', 'x', { cause: 'auto_merge_enabled' })
      },
      forge: {
        status: async () => ({
          state: 'open',
          merged: false,
          conflict: false,
          autoMerge: onGitHub,
        }),
        disableAutoMerge: async () => {
          calls.push('disable')
          await disable()
        },
      },
    })
    return { ...fx, calls, texts: fx.items.events(fx.item.id).map((e) => e.text ?? '') }
  }
  const ok = await deliver(async () => {})
  expect(ok.calls).toEqual(['disable'])
  const off = ok.texts.findIndex((t) =>
    t.startsWith(
      'auto-merge disabled on PR #1 at abc1234: a run of the task starts; the head it pushes is decided anew',
    ),
  )
  const pushed = ok.texts.findIndex((t) =>
    t.startsWith('pushed run 1 to https://github.com/o/r/pull/1'),
  )
  expect(off).toBeGreaterThan(-1)
  expect(pushed).toBeGreaterThan(off)
  // the head it pushed is recorded: what tells the factory's heads on the pull request later
  const verified = ok.items.lastVerified(ok.item.id)?.verdict?.head
  expect(verified).toMatch(/^[0-9a-f]{40}$/)
  expect(ok.items.pulls.pushed(ok.item.id, verified as string)).toBe(true)

  // an entry after it that cannot be read does not make the factory forget it
  const damaged = await deliver(async () => {}, true, undefined, true)
  expect(damaged.calls).toEqual(['disable'])

  const refused = await deliver(async () => {
    throw new Error('GitHub GraphQL: Something went wrong')
  })
  expect(refused.texts.some((t) => t.startsWith('pushed run'))).toBe(false)
  expect(refused.texts.at(-1)).toContain('push / PR failed: GitHub GraphQL: Something went wrong')
  expect(refused.items.pulls.pushed(refused.item.id, 'f'.repeat(40))).toBeUndefined()

  // someone turned it off on GitHub already: recorded as theirs (never on again), then pushed
  const human = await deliver(async () => {}, false)
  expect(human.calls).toEqual([])
  expect(
    human.texts.some((t) =>
      t.startsWith('auto-merge turned off on GitHub on PR #1 at abc1234: someone turned it off'),
    ),
  ).toBe(true)
  expect(human.texts.some((t) => t.startsWith('pushed run 1'))).toBe(true)

  // the factory stopped while asking, and GitHub turned it on: recorded as on, then turned off
  const crashed = await deliver(
    async () => {},
    true,
    'enabling auto-merge on PR #1 at abc1234: asking GitHub',
  )
  expect(crashed.calls).toEqual(['disable'])
  const confirmed = crashed.texts.findIndex((t) =>
    t.startsWith('auto-merge enabled on PR #1 at abc1234: GitHub shows it on'),
  )
  const turnedOff = crashed.texts.findIndex((t) =>
    t.startsWith('auto-merge disabled on PR #1 at abc1234'),
  )
  expect(confirmed).toBeGreaterThan(-1)
  expect(turnedOff).toBeGreaterThan(confirmed)
}, 30_000)
