import type { Command } from 'commander'

import { registerRepo } from './repo.js'
import { registerTask } from './task.js'

/** `tiller repo | task`: repositories and the tasks agents work on. */
export function register(program: Command) {
  registerRepo(program)
  registerTask(program)
}
