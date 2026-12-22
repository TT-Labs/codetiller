import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config/config.js'
import type { ResolvedSkill } from '../context/resolve.js'
import { sha256 } from '../util/hash.js'
import { describeRunLimits, type RunLimitSources } from './model-limits.js'

/**
 * What one run was made of. Written before the agent starts (inputs) and completed
 * when it ends (result), so a run that crashed still says what it ran on. Everything here is
 * either a content hash or an id that resolves to content: enough to rebuild the run's inputs.
 */
export interface RunManifest {
  schema: 1
  run: {
    id: string
    /**
     * `run` writes the task's change; `preflight`, `approach` and `review` read a read-only tree;
     * `proving-review` is a reading that may write and run tests in a throwaway export (see
     * `sandbox.workspace`)
     */
    kind: 'run' | 'preflight' | 'approach' | 'review' | 'proving-review'
    seq: number | null
    started_at: string
  }
  task: { id: string; title: string; source: string; external_url: string | null }
  repo: {
    name: string
    branch: string
    /** commit the task branched from; repository skills are read at this commit */
    base_commit: string
    /** branch head the agent started from */
    head_before: string
  }
  /** the codetiller checkout that ran it; `dirty` = uncommitted changes, so the commit is not the whole story */
  factory: { version: string; commit: string | null; dirty: boolean }
  agent: {
    harness: Config['harness']
    model: string
    config: string
    /** hash over the resolved config, prompt template and rendered skills */
    config_id: string
    limits: Config['limits']
    /**
     * where each limit came from: `model` = tiller.yaml `factory.model_limits` of `model`,
     * `config` = the agent config, `factory` = fixed for a read-only run. Absent on older manifests.
     */
    limits_from?: RunLimitSources
    /** follow-up runs continue the agent's session; its earlier turns are part of the input */
    resumed_session: string | null
    /**
     * the harness CLI's version (`claude --version`), as the container reported it at the start.
     * Known once the agent ran: set with the result. Absent = unknown, or an older manifest.
     */
    harness_version?: string
  }
  sandbox: {
    image: string
    /** image content id at run time; null when the sandbox cannot say */
    image_id: string | null
    /**
     * `read-write` = the task's workspace; `read-only` = an export of the head mounted read-only;
     * `throwaway` = a writable export of the head, deleted after the run: nothing of it reaches the
     * task's workspace or branch, only the test files the reader's findings name are read out of it
     */
    workspace: 'read-write' | 'read-only' | 'throwaway'
    /**
     * whether the agent could run commands (a shell). Absent on older manifests. Claude Code keeps
     * its shell in a read-only run; OpenCode's is denied there.
     */
    shell?: boolean
    /** dependency volumes mounted read-only into the container; absent = none, or an older manifest */
    dependencies?: 'read-only'
    /** docker network of the agent container: the gateway's internal one, or `bridge` (open) */
    network: string
    /** `gateway` = the agent held no credential; `direct` = it had the model key in its env */
    model_access: 'gateway' | 'direct'
    disallowed_tools: string[]
  }
  prompt: { template: string; sha256: string }
  skills: Pick<ResolvedSkill, 'name' | 'source' | 'ref' | 'sha256' | 'tokens'>[]
  /** hash of the context file as the agent saw it (repo's own + map + skills); null = none written */
  context_sha256: string | null
  /**
   * the repository map in that context file (`repo_map` setting): its hash, the layout
   * fingerprint it was made from, its size. Absent = no map (off, or an older manifest).
   */
  repo_map?: { sha256: string; fingerprint: string; tokens: number }
  /** ids of the human messages this run's prompt carried */
  human_messages: number[]
  /**
   * the approved approach the prompt carried (first write run of a task that waited for one):
   * the hash of its text, who approved it (null = not known: the CLI, a token), and whether that
   * person replaced the agent's text. Absent = none.
   */
  approach?: { sha256: string; approved_by: string | null; corrected: boolean }
  result?: {
    exit: string
    signal: string | null
    cost_usd: number | null
    /** `gateway` = counted by the model gateway from the API's answers; `reported` = the agent's figure */
    cost_source?: string
    /** the agent's own figure, when the gateway's count is the one above */
    agent_cost_usd?: number | null
    /** the gateway's count of the run's model calls */
    gateway?: {
      requests: number
      refused: number
      tokens: { input: number; output: number; cache_read: number; cache_write: number }
    }
    turns: number | null
    duration_s: number | null
    /** commit the factory made from the agent's changes; null = nothing changed */
    commit: string | null
    verification: string | null
  }
}

export const MANIFEST_FILE = 'manifest.json'

export async function writeManifest(dir: string, manifest: RunManifest) {
  await writeFile(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
}

export async function readManifest(dir: string): Promise<RunManifest> {
  return JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')) as RunManifest
}

/**
 * The `limits:` line of a run for `tiller task show`: the limits it ran with and where each came
 * from. null = the run has no manifest (older runs); a manifest that is there and cannot be read
 * is said, not skipped.
 */
export async function manifestLimitsLine(dir: string): Promise<string | null> {
  let m: RunManifest
  try {
    m = await readManifest(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    const why = (e as Error).message.replace(/\s+/g, ' ').slice(0, 200)
    return `warning: ${MANIFEST_FILE} cannot be read (${why}); its limits are not shown`
  }
  const limits = m?.agent?.limits
  if (
    !limits ||
    typeof limits.max_turns !== 'number' ||
    typeof limits.timeout_s !== 'number' ||
    typeof limits.budget_usd !== 'number'
  )
    return `warning: ${MANIFEST_FILE} has no readable agent.limits; its limits are not shown`
  return `limits: ${describeRunLimits(limits, m.agent.limits_from)}`
}

export interface ManifestCheck {
  what: string
  ok: boolean
  detail: string
}

/** What a check needs from the outside: each returns the current content, or null when it is gone. */
export interface ManifestSources {
  /** is the commit still in the repo cache */
  hasCommit(repo: string, commit: string): Promise<boolean>
  /** current body of a factory skill (`name@N`) */
  factorySkill(ref: string): Promise<string | null>
  /** body of a repository skill at the manifest's base commit */
  repoSkill(repo: string, commit: string, path: string): Promise<string | null>
  /** current content id of the image */
  imageId(image: string): Promise<string | null>
  /** the prompt the run stored */
  prompt(): Promise<string | null>
}

/**
 * Can this run's inputs still be rebuilt, and are they what they were? Drift is reported per
 * input: a rebuilt image or an edited skill file does not make the manifest wrong, it makes a
 * rerun different.
 */
export async function checkManifest(
  m: RunManifest,
  src: ManifestSources,
): Promise<ManifestCheck[]> {
  const out: ManifestCheck[] = []
  const add = (what: string, ok: boolean, detail: string) => out.push({ what, ok, detail })
  for (const [label, commit] of [
    ['base commit', m.repo.base_commit],
    ['head before the run', m.repo.head_before],
  ] as const) {
    const has = await src.hasCommit(m.repo.name, commit)
    add(
      label,
      has,
      `${commit.slice(0, 12)} ${has ? 'is in the repo cache' : 'is missing from the repo cache'}`,
    )
  }
  for (const s of m.skills) {
    const body =
      s.source === 'repo'
        ? await src.repoSkill(m.repo.name, m.repo.base_commit, s.ref)
        : await src.factorySkill(s.ref)
    const ok = body !== null && sha256(body) === s.sha256
    add(
      `skill ${s.name} (${s.source})`,
      ok,
      body === null
        ? `${s.ref} not found`
        : ok
          ? `${s.ref} unchanged`
          : `${s.ref} changed since the run`,
    )
  }
  const image = await src.imageId(m.sandbox.image)
  if (m.sandbox.image_id === null)
    add('image', false, `${m.sandbox.image}: no content id was recorded`)
  else
    add(
      'image',
      image === m.sandbox.image_id,
      image === null
        ? `${m.sandbox.image} is not present`
        : image === m.sandbox.image_id
          ? `${m.sandbox.image} unchanged`
          : `${m.sandbox.image} was rebuilt since the run`,
    )
  const prompt = await src.prompt()
  const same = prompt !== null && sha256(prompt) === m.prompt.sha256
  add(
    'prompt',
    same,
    prompt === null
      ? 'stored prompt is missing'
      : same
        ? 'stored prompt matches'
        : 'stored prompt differs',
  )
  if (m.factory.dirty)
    add(
      'factory',
      false,
      `ran from ${m.factory.commit?.slice(0, 12) ?? 'an unknown commit'} with uncommitted changes`,
    )
  else
    add(
      'factory',
      m.factory.commit !== null,
      m.factory.commit ? `commit ${m.factory.commit.slice(0, 12)}` : 'commit unknown',
    )
  return out
}
