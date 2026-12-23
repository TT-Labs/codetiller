import { createWriteStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type GatewayUsage,
  type ModelAccess,
  type ModelGateway,
  modelAccess,
} from '../sandbox/gateway.js'
import type { LocalModels } from '../sandbox/local-models.js'
import type { Prices } from '../sandbox/prices.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { UserError } from '../util/errors.js'
import { runAccounted } from './accounted.js'
import type { AgentResult, AgentRunInput } from './agent.js'
import { adapterFor } from './index.js'

export interface Launch
  extends Pick<
    AgentRunInput,
    | 'image'
    | 'workspace'
    | 'promptFile'
    | 'config'
    | 'volumes'
    | 'tmpfs'
    | 'stateDir'
    | 'readOnly'
    | 'untrustedTree'
    | 'resumeSession'
  > {
  sandbox: Sandbox
  /** model credentials: with a gateway they stay on this side of it */
  env: Record<string, string>
  gateway?: ModelGateway
  prices?: Prices
  /** tiller.yaml `factory.local_models`: its models need no price and run on the local route */
  localModels?: LocalModels
  /** how the gateway names this run in its log */
  label: string
  /** `1h`: the gateway gives the run the hour-long prompt cache (RunGrant.cache_ttl) */
  cacheTtl?: '1h'
  /** the run's artifacts: `transcript.jsonl` is written as the agent talks, `agent.stderr.log` after */
  dir?: string
  /** model access is open, the agent has not started: the last moment to record what it runs with */
  onAccess?: (access: ModelAccess) => Promise<void>
  /** the agent ran: called once, at its first output or when it ended, whichever comes first */
  onOutput?: () => void
  /** runs when the agent is done or could not start (take the context overlay back, drop a tree) */
  cleanup?: () => Promise<unknown>
}

/**
 * One agent in one container, the same way for every caller: model access opened for this run
 * and closed with it, the cost counted by the gateway in place of the agent's own figure, the
 * transcript on disk while it runs.
 */
export async function launchAgent(
  l: Launch,
): Promise<{ agent: AgentResult; usage: GatewayUsage | undefined }> {
  const {
    sandbox,
    env,
    gateway,
    prices,
    localModels,
    label,
    cacheTtl,
    dir,
    onAccess,
    onOutput,
    cleanup,
    ...input
  } = l
  let ran = false
  const itRan = () => {
    if (!ran) onOutput?.()
    ran = true
  }
  const transcript = dir ? createWriteStream(join(dir, 'transcript.jsonl')) : undefined
  // a transcript that cannot be written (disk full) must not take the process down with it
  let unwritten = false
  transcript?.on('error', () => {
    unwritten = true
  })
  try {
    // a harness that cannot run stops here, before the gateway is asked for its model and price
    const adapter = adapterFor(input.config.harness)
    if (adapter.notRunnable) throw new UserError(adapter.notRunnable)
    if (adapter.needsGateway && !gateway) throw new UserError(adapter.needsGateway)
    const access = await modelAccess(env, gateway, {
      label,
      config: input.config,
      prices,
      localModels,
      cacheTtl,
    })
    const { agent, usage } = await runAccounted(access, async () => {
      await onAccess?.(access)
      const result = await adapter.run({
        ...input,
        sandbox,
        env: access.env,
        network: access.network,
        offline: access.offline,
        onStdout: (c) => {
          itRan()
          transcript?.write(c)
        },
      })
      itRan()
      return result
    })
    if (transcript) await new Promise((r) => transcript.end(r))
    // the agent's result holds all of it: written again whole, and this time a failure is the run's
    if (dir && unwritten) await writeFile(join(dir, 'transcript.jsonl'), agent.transcript)
    if (dir && agent.stderr) await writeFile(join(dir, 'agent.stderr.log'), agent.stderr)
    return { agent, usage }
  } finally {
    if (transcript && !transcript.writableEnded) await new Promise((r) => transcript.end(r))
    await cleanup?.()
  }
}
