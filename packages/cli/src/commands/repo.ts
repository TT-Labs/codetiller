import {
  type Onboarding,
  onboardingOk,
  pendingRepoWarning,
  sandboxYaml,
  UserError,
} from '@codetiller/core'
import type { Command } from 'commander'

import { withFactory } from '../env.js'

/** `tiller repo`: repositories the factory works on. */
export function registerRepo(program: Command) {
  const repo = program
    .command('repo')
    .description(
      'repositories the factory works on: onboarding, their sandbox profile, the baseline check',
    )
  repo
    .command('add <owner/name>')
    .description(
      'onboard a repository: take its .factory/factory.yaml or propose a sandbox profile from what is in it, install its dependencies and run its tests twice (a test whose outcome differs is recorded as unstable); exit 2 when the profile does not run',
    )
    .option('--config <name>', 'agent config of its tasks (configs/<name>.yaml)', 'default')
    .option('--label <label>', 'issues with this label are imported (`none`: no intake)', 'tiller')
    .option('--no-check', 'do not install and run the tests')
    .option('--single-baseline', 'run each suite once: faster, finds no unstable tests')
    .action(repoAdd)
  repo
    .command('list')
    .description(
      'repositories the factory knows (onboarded or a tiller.yaml project): their sandbox profile, the last baseline check, the tests found unstable and what security work is switched on (tiller.yaml factory.repos)',
    )
    .action(repoList)
  repo
    .command('remove <owner/name>')
    .description('forget an onboarded repository (its tasks stay)')
    .action(repoRemove)
}

async function repoAdd(
  repo: string,
  opts: { config: string; label: string; check: boolean; singleBaseline?: boolean },
) {
  await withFactory(async (factory) => {
    const o = await factory.onboard(repo, {
      config: opts.config,
      label: opts.label === 'none' ? null : opts.label,
      check: opts.check,
      single: opts.singleBaseline === true,
      log: (m) => console.error(`  ${m}`),
    })
    printOnboarding(o)
    if (o.check && !onboardingOk(o)) process.exitCode = 2
  })
}

function repoList() {
  return withFactory(async (factory) => {
    for (const k of factory.repositories()) {
      const r = factory.items.repos.get(k.repo)
      const check = !r
        ? ''
        : r.checked
          ? `  ${r.checked.ok ? 'ok' : 'FAILS'} at ${r.checked.head.slice(0, 8)}: ${r.checked.summary}`
          : '  not checked'
      const source = !r
        ? 'tiller.yaml project'
        : r.profile
          ? 'onboarding profile'
          : 'own .factory/factory.yaml'
      console.log(`${k.repo.padEnd(32)} ${source.padEnd(26)} label ${k.label ?? '—'}${check}`)
      console.log(`${''.padEnd(32)} security: ${k.on.length ? k.on.join(' · ') : 'off'}`)
      const unstable = r ? factory.items.repos.unstable(k.repo) : []
      if (unstable.length) console.log(`${''.padEnd(32)} unstable tests: ${unstable.length}`)
      for (const t of unstable)
        console.log(
          `${''.padEnd(34)} ${t.suite} · ${t.test_id}  (${t.outcomes.join(' then ')}, seen ${t.seen_at.slice(0, 10)})`,
        )
    }
    for (const repo of factory.pendingRepoSettings())
      console.log(`warn ${pendingRepoWarning(repo)}`)
  })
}

function repoRemove(repo: string) {
  return withFactory(async (factory) => {
    if (!factory.items.repos.get(repo))
      throw new UserError(`${repo} is not an onboarded repository (see \`tiller repo list\`)`)
    factory.items.repos.remove(repo)
    console.log(`${repo} forgotten; its tasks stay`)
  })
}

/** What onboarding found, for a terminal. */
function printOnboarding(o: Onboarding) {
  console.log(`${o.repo} at ${o.head.slice(0, 8)}`)
  for (const n of o.notes) console.log(`  · ${n}`)
  if (!o.profile)
    return console.log('\nno profile: write `sandbox:` in .factory/factory.yaml by hand')
  if (o.check) printBaselineCheck(o.check)
  if (o.source === 'repository') return
  console.log(
    `\nproposed .factory/factory.yaml (commit it to the repository; until then the factory uses this copy):\n`,
  )
  console.log(sandboxYaml(o.profile))
}

function printBaselineCheck(check: NonNullable<Onboarding['check']>) {
  console.log(`\nbaseline check${check.installed ? '' : ': dependency install FAILED'}`)
  if (check.error) console.log(check.error.replace(/^/gm, '    '))
  for (const c of check.suites) {
    const result =
      c.tests === null ? 'NO REPORT' : `${c.tests} tests, ${c.failing} failing at the base`
    const times = c.rerun ? `${c.seconds} s, again ${c.rerun.seconds} s` : `${c.seconds} s`
    console.log(`  ${c.name.padEnd(16)} ${result}  (${times})`)
    for (const t of c.rerun?.unstable ?? [])
      console.log(`    unstable: ${t.id}  (${t.outcomes.join(' then ')})`)
    if (c.log) console.log(c.log.replace(/^/gm, '    '))
  }
  for (const c of check.checks ?? [])
    console.log(
      `  ${`check ${c.name}`.padEnd(28)} ${c.ok ? 'passes' : 'FAILS at the base (not held against a change)'}  (${c.seconds} s)`,
    )
}
