import { Command } from 'commander'
import { expect, it } from 'vitest'
import { register as analyze } from './analyze.js'
import { register as benchmark } from './benchmark.js'
import { register as compare } from './compare.js'
import { register as dataset } from './dataset.js'
import { register as factory } from './factory.js'
import { register as improve } from './improve.js'
import { register as mcp } from './mcp.js'
import { register as ops } from './ops.js'
import { register as skill } from './skill.js'

/** The program as `cli.ts` builds it, at a fixed help width and without colours. */
function program() {
  const p = new Command('tiller')
    .description('codetiller — coding agent factory')
    .version('0.0.0')
    .configureOutput({ getOutHelpWidth: () => 100, getOutHasColors: () => false })
  dataset(p)
  skill(p)
  benchmark(p)
  compare(p)
  improve(p)
  ops(p)
  mcp(p)
  factory(p)
  analyze(p)
  return p
}

/** `--help` of a command and of every subcommand below it, in registration order. */
function helpTree(cmd: Command, path: string[] = []): string[] {
  const own = `$ ${['tiller', ...path, '--help'].join(' ')}\n${cmd.helpInformation()}`
  return [own, ...cmd.commands.flatMap((c) => helpTree(c, [...path, c.name()]))]
}

it('pins the help of every command', () => {
  expect(helpTree(program()).join('\n')).toMatchSnapshot()
})
