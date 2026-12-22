#!/usr/bin/env node
import './dotenv.js'

import { factoryVersion } from '@codetiller/core'
import { Command } from 'commander'
import { register as analyze } from './commands/analyze.js'
import { register as benchmark } from './commands/benchmark.js'
import { register as compare } from './commands/compare.js'
import { register as dataset } from './commands/dataset.js'
import { register as factory } from './commands/factory.js'
import { register as improve } from './commands/improve.js'
import { register as mcp } from './commands/mcp.js'
import { register as ops } from './commands/ops.js'
import { register as skill } from './commands/skill.js'
import { run } from './run.js'

const program = new Command('tiller')
  .description('codetiller — coding agent factory')
  .version(factoryVersion())

dataset(program)
skill(program)
benchmark(program)
compare(program)
improve(program)
ops(program)
mcp(program)
factory(program)
analyze(program)

await run(program)
