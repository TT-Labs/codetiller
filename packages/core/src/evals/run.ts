import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchAgent } from '../agents/launch.js'
import { type Config, configHash } from '../config/config.js'
import { renderContext, type Skill } from '../context/context.js'
import { overlayContext } from '../context/overlay.js'
import { repoMapFor } from '../context/repo-map.js'
import { contextFileFor } from '../context/skills.js'
import { TaskRepo } from '../factory/repo.js'
import type { RepoProfile } from '../profile/profile.js'
import { ensureDeps } from '../sandbox/deps.js'
import type { ModelGateway } from '../sandbox/gateway.js'
import type { LocalModels } from '../sandbox/local-models.js'
import type { Prices } from '../sandbox/prices.js'
import type { Sandbox } from '../sandbox/sandbox.js'
import { type CheckResult, type Outcome, scoreRun } from '../score/score.js'
import type { Store } from '../store/store.js'
import { UserError } from '../util/errors.js'
import { runIdFor } from '../util/ids.js'
import { runTests } from '../verify/tests.js'
import { diffStats, type GitWorkspaces } from '../workspace/git.js'
import { withGoModules } from '../workspace/go-modules.js'
import type { Task } from './dataset/task.js'

export interface RunDeps {
  sandbox: Sandbox
  workspaces: GitWorkspaces
  store: Store
  env: Record<string, string>
  /** Agents reach the model through this and nothing else */
  gateway?: ModelGateway
  /** model prices the gateway budgets with; default: the built-in list */
  prices?: Prices
  /** tiller.yaml `factory.local_models`: models that need no price */
  localModels?: LocalModels
  log?: (m: string) => void
}

export interface RunSpec {
  task: Task
  dataset: string
  profile: RepoProfile
  config: Config
  promptTemplate: string
  /** resolved config.skills, in config order */
  skills?: Skill[]
  benchmarkId?: string
  repeat?: number
  keepWorkspace?: boolean
}

export function renderPrompt(template: string, task: Task): string {
  // replacer function: `$&`, `$'` or `$$` in an issue must stay literal
  return template.replace('{{issue}}', () => `# ${task.issue.title}\n\n${task.issue.body.trim()}`)
}

/** One run = workspace → agent in sandbox → diff → verify in fresh container → store. */
export async function runTask(spec: RunSpec, deps: RunDeps) {
  const { task, profile, config } = spec
  const { sandbox, workspaces, store, log = () => {} } = deps
  const runId = runIdFor(task.id)
  const dir = await store.runDir(runId)
  const skills = spec.skills ?? []
  if (skills.length !== config.skills.length)
    throw new Error('config.skills not resolved (pass spec.skills)')
  const context = skills.length ? renderContext(undefined, skills) : ''
  const configId = configHash(config, spec.promptTemplate, context)
  const startedAt = new Date().toISOString()

  store.upsertTask(task, spec.dataset)
  store.upsertConfig(configId, config, spec.promptTemplate)

  await workspaces.ensureRepo(task.repo, [task.base_commit, task.fix_commit])

  // 1. agent
  const prompt = renderPrompt(spec.promptTemplate, task)
  const promptFile = join(dir, 'prompt.md')
  await writeFile(promptFile, prompt)
  // the agent gets the tree at base with a history-less scratch repo (no `git show <fix>`); the
  // host diffs it from a git dir outside the workspace and never runs git inside it
  const ws = join(workspaces.cacheDir, 'work', `run-${runId}`)
  const repo = new TaskRepo(`${ws}.repo`, ws, undefined, {
    log,
    writer: async () => sandbox.writer?.(ws),
  })
  // what is left of a workspace is no reason to lose a run that is paid for
  const kept = (e: Error) => log(`a workspace is left: ${e.message}`)
  await rm(ws, { recursive: true, force: true })
  await repo.init(workspaces.repoCache(task.repo), task.base_commit, 'run')
  // of Go, installs read the modules this commit names (workspace/go-modules.ts)
  const nm = await ensureDeps(
    sandbox,
    await withGoModules(profile, workspaces.repoCache(task.repo), task.base_commit),
    ws,
    task.repo,
    log,
    { base: true },
  )
  // context pack: untracked file written after the base commit, removed before diffing
  const contextFile = contextFileFor(config.harness)
  // the repository map: only on a config that asks for it (benchmarks never read tiller.yaml)
  const repoMap = config.repo_map
    ? await repoMapFor({
        cacheDir: workspaces.cacheDir,
        repo: task.repo,
        paths: await repo.paths(task.base_commit),
        profile,
      })
    : undefined
  // render order: repo's own context file first, then the map, then skills
  const overlay = await overlayContext(ws, contextFile, skills, repoMap?.text, repo)
  if (overlay.rendered) {
    await writeFile(join(dir, 'context.md'), overlay.rendered)
  }
  if (repoMap) {
    // a benchmark run has no manifest: what the map was is kept next to its context file
    const { sha256, fingerprint, tokens } = repoMap
    await writeFile(
      join(dir, 'repo-map.json'),
      `${JSON.stringify({ sha256, fingerprint, tokens })}\n`,
    )
    log(
      `repo map: ${repoMap.fingerprint} (~${repoMap.tokens} tokens, sha256 ${sha256.slice(0, 12)})`,
    )
  }
  log(`agent: ${config.harness} ${config.model} (workspace ${ws})`)
  // cost and a budget stop come from the gateway's count, not from the agent's own report
  const { agent } = await launchAgent({
    sandbox,
    env: deps.env,
    gateway: deps.gateway,
    prices: deps.prices,
    localModels: deps.localModels,
    label: `benchmark ${runId}`,
    dir,
    image: profile.image,
    workspace: ws,
    promptFile,
    volumes: nm.volumes,
    tmpfs: nm.scratch,
    config,
    cleanup: overlay.restore,
  })
  log(
    `agent: ${agent.exit}, $${agent.cost_usd?.toFixed(2) ?? '?'}, ${agent.turns ?? '?'} turns, ${agent.duration_s.toFixed(0)}s`,
  )

  // 2. diff (agent changes only; hidden test files never come from the agent)
  const patch = await repo.changes(task.hidden_tests)
  const patchFile = join(dir, 'diff.patch')
  await writeFile(patchFile, patch)
  const stats = diffStats(patch)
  if (spec.keepWorkspace) await rm(repo.holder, { recursive: true, force: true })
  else await repo.dispose().catch(kept)

  // 3. verify in fresh workspace + fresh container: base + agent patch + hidden tests
  let checks: CheckResult[] = []
  let outcome: Outcome
  let score = 0
  if (agent.exit === 'timeout') outcome = 'timeout'
  else if (!patch.trim()) outcome = 'fail'
  else {
    log(`verify: ${stats.files} files, ${stats.lines} lines changed`)
    const vws = await workspaces.create(task.repo, task.base_commit, `verify-${runId}`)
    try {
      const refused = await workspaces.applyPatch(vws, patchFile).then(
        () => undefined,
        (e) => {
          // not git's word on the patch: the workspace could not be used
          if (e instanceof UserError) throw e
          return String(e)
        },
      )
      if (refused !== undefined) {
        await writeFile(join(dir, 'checks', 'apply.log'), refused)
        outcome = 'fail'
      } else {
        await workspaces.checkoutFiles(vws, task.fix_commit, task.hidden_tests)
        const t = await runTests(sandbox, profile, vws, task.hidden_tests, { deps: nm })
        await writeFile(join(dir, 'checks', 'tests.log'), `${t.exec.stdout}\n${t.exec.stderr}`)
        if (!t.cases) {
          outcome = 'error'
        } else {
          checks = checksFrom(task, t.cases)
          ;({ outcome, score } = scoreRun(checks))
        }
      }
    } catch (e) {
      // the sandbox or git failed, not the agent's change: nothing was learned about it
      await writeFile(join(dir, 'checks', 'verify.log'), String(e))
      outcome = 'error'
    } finally {
      await workspaces.dispose(vws).catch(kept)
    }
  }

  const run = {
    id: runId,
    task_id: task.id,
    config_id: configId,
    benchmark_id: spec.benchmarkId ?? null,
    repeat: spec.repeat ?? 0,
    started_at: startedAt,
    duration_s: agent.duration_s,
    cost_usd: agent.cost_usd,
    cost_source: agent.cost_source,
    input_tokens: agent.input_tokens ?? null,
    output_tokens: agent.output_tokens ?? null,
    turns: agent.turns ?? null,
    agent_exit: agent.exit,
    diff_files: stats.files,
    diff_lines: stats.lines,
    outcome,
    score,
  }
  store.insertRun(run, checks)
  return { run, checks, dir }
}

function checksFrom(task: Task, cases: { id: string; passed: boolean }[]): CheckResult[] {
  const f2p = new Set(task.fail_to_pass)
  const p2pAll = task.pass_to_pass === 'suite'
  const p2p = new Set(p2pAll ? [] : (task.pass_to_pass as string[]))
  // of `suite` nothing names the tests that should be there
  const listed = new Set([...p2p].filter((id) => !f2p.has(id)))
  const f = cases.filter((c) => f2p.has(c.id))
  const p = cases.filter((c) => !f2p.has(c.id) && (p2pAll || p2p.has(c.id)))
  const mk = (name: 'fail_to_pass' | 'pass_to_pass', cs: typeof cases, expected: Set<string>) => {
    // by name, not by number: two results of one title must not stand in for a test that is gone
    const ran = new Set(cs.map((c) => c.id))
    const gone = [...expected].filter((id) => !ran.has(id)).length
    const failed = cs.filter((c) => !c.passed).length + gone
    return { name, passed: failed === 0, total: cs.length + gone, failed }
  }
  return [mk('fail_to_pass', f, f2p), mk('pass_to_pass', p, listed)]
}

export const readPrompt = (path: string) => readFile(path, 'utf8')
