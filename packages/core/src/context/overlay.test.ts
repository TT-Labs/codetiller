import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TaskRepo } from '../factory/repo.js'
import { pipeAt } from '../util/pipe.testing.js'
import { overlayContext, restoreContext } from './overlay.js'

/** called after each removal the overlay makes, as a process that runs beside it */
const beside = vi.hoisted(() => ({ removed: (_path: string) => {} }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const rm: typeof fs.rm = async (path, options) => {
    await fs.rm(path, options)
    beside.removed(String(path))
  }
  return { ...fs, rm }
})

const skill = [{ name: 's', version: 1, body: 'SKILL BODY' }]
const dir = () => mkdtempSync(join(tmpdir(), 'tiller-overlay-'))

it('no skills: nothing is written', async () => {
  const ws = dir()
  const o = await overlayContext(ws, 'CLAUDE.md', [])
  expect(o.rendered).toBe('')
  expect(existsSync(join(ws, 'CLAUDE.md'))).toBe(false)
})

it("a repository map alone is written after the repo's own text, before skills; restored after", async () => {
  const ws = dir()
  writeFileSync(join(ws, 'AGENTS.md'), 'OWN\n')
  const alone = await overlayContext(ws, 'AGENTS.md', [], '## Repository map\n\nMAP\n')
  expect(alone.rendered).toBe('OWN\n\n## Repository map\n\nMAP\n')
  await alone.restore()
  expect(readFileSync(join(ws, 'AGENTS.md'), 'utf8')).toBe('OWN\n')
  const both = await overlayContext(ws, 'AGENTS.md', skill, '## Repository map\n\nMAP\n')
  expect(both.rendered).toBe('OWN\n\n## Repository map\n\nMAP\n\n## Skill: s (v1)\n\nSKILL BODY\n')
  await both.restore()
})

it('missing file: created for the run, removed after', async () => {
  const ws = dir()
  const o = await overlayContext(ws, 'CLAUDE.md', skill)
  expect(readFileSync(join(ws, 'CLAUDE.md'), 'utf8')).toContain('SKILL BODY')
  await o.restore()
  expect(existsSync(join(ws, 'CLAUDE.md'))).toBe(false)
})

it('regular file: repo content first, restored byte for byte', async () => {
  const ws = dir()
  writeFileSync(join(ws, 'CLAUDE.md'), 'REPO RULES\n')
  const o = await overlayContext(ws, 'CLAUDE.md', skill)
  expect(o.rendered.indexOf('REPO RULES')).toBeLessThan(o.rendered.indexOf('SKILL BODY'))
  writeFileSync(join(ws, 'CLAUDE.md'), 'agent scribbled here')
  await o.restore()
  expect(readFileSync(join(ws, 'CLAUDE.md'), 'utf8')).toBe('REPO RULES\n')
})

it('symlink inside the workspace: target is read but never modified, link comes back', async () => {
  const ws = dir()
  writeFileSync(join(ws, 'AGENTS.md'), 'REPO RULES\n')
  symlinkSync('AGENTS.md', join(ws, 'CLAUDE.md'))
  const o = await overlayContext(ws, 'CLAUDE.md', skill)
  expect(o.rendered).toContain('REPO RULES')
  expect(lstatSync(join(ws, 'CLAUDE.md')).isSymbolicLink()).toBe(false)
  expect(readFileSync(join(ws, 'AGENTS.md'), 'utf8')).toBe('REPO RULES\n')
  await o.restore()
  expect(readlinkSync(join(ws, 'CLAUDE.md'))).toBe('AGENTS.md')
  expect(readFileSync(join(ws, 'AGENTS.md'), 'utf8')).toBe('REPO RULES\n')
})

it('symlink pointing outside the workspace is neither read nor written', async () => {
  const ws = dir()
  const outside = join(dir(), 'secret.txt')
  writeFileSync(outside, 'HOST SECRET')
  symlinkSync(outside, join(ws, 'CLAUDE.md'))
  const o = await overlayContext(ws, 'CLAUDE.md', skill)
  expect(o.rendered).not.toContain('HOST SECRET')
  // the agent swaps the file for another outside link during the run
  await o.restore()
  expect(readFileSync(outside, 'utf8')).toBe('HOST SECRET')
  expect(readlinkSync(join(ws, 'CLAUDE.md'))).toBe(outside)
})

it('a pipe an earlier run left, at the path or behind the link, is not waited on', async () => {
  const ws = dir()
  onTestFinished(() => rmSync(ws, { recursive: true, force: true }))
  pipeAt(join(ws, 'AGENTS.md'))
  symlinkSync('AGENTS.md', join(ws, 'CLAUDE.md'))
  const linked = await overlayContext(ws, 'CLAUDE.md', skill)
  expect(readFileSync(join(ws, 'CLAUDE.md'), 'utf8')).toBe(linked.rendered)
  await linked.restore()
  expect(readlinkSync(join(ws, 'CLAUDE.md'))).toBe('AGENTS.md')
  const direct = await overlayContext(ws, 'AGENTS.md', skill)
  expect(readFileSync(join(ws, 'AGENTS.md'), 'utf8')).toBe(direct.rendered)
  await direct.restore()
  expect(existsSync(join(ws, 'AGENTS.md'))).toBe(false)
})

it('a context file past the limit is refused and stays, not read whole', async () => {
  const ws = dir()
  onTestFinished(() => rmSync(ws, { recursive: true, force: true }))
  const path = join(ws, 'CLAUDE.md')
  const size = 64 * 1024 * 1024
  // sparse: it takes no space on disk
  writeFileSync(path, '')
  truncateSync(path, size)
  await expect(overlayContext(ws, 'CLAUDE.md', skill)).rejects.toThrow(
    'cannot read CLAUDE.md: larger than',
  )
  expect(statSync(path).size).toBe(size)
})

/** a task's workspace whose repository has CLAUDE.md as `own` (a text, a link's target, or none) */
async function task(own: { text?: string | Buffer; link?: string }) {
  const root = dir()
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  const g = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main', src)
  writeFileSync(join(src, 'AGENTS.md'), 'AGENT RULES\n')
  if (own.text !== undefined) writeFileSync(join(src, 'CLAUDE.md'), own.text)
  if (own.link) symlinkSync(own.link, join(src, 'CLAUDE.md'))
  g('-C', src, 'add', '-A')
  g('-C', src, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  const repo = new TaskRepo(join(root, 'task.repo'), join(root, 'task'))
  await repo.init(src, g('-C', src, 'rev-parse', 'HEAD'), 'b')
  const path = join(repo.workTree, 'CLAUDE.md')
  const overlay = () => overlayContext(repo.workTree, 'CLAUDE.md', skill, undefined, repo)
  return { repo, path, saved: join(repo.holder, 'context-original.json'), overlay }
}

const ORIGINALS = {
  'a file': { text: Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]) },
  'an empty file': { text: '' },
  'a link in the tree': { link: 'AGENTS.md' },
  'a link out of the tree': { link: '/nowhere/x' },
  'no file': {},
}

it.each(Object.entries(ORIGINALS))(
  'an overlay left by a killed process is taken back before the next one: %s',
  async (_, own) => {
    const { repo, path, saved, overlay } = await task(own)
    const first = await overlay()
    // killed here; the agent had changed the file as well
    writeFileSync(path, `${first.rendered}agent`)
    const second = await overlay()
    expect(second.rendered).toBe(first.rendered)
    await second.restore()
    expect(await repo.changes()).toBe('')
    expect(existsSync(saved)).toBe(false)
  },
)

it.each(Object.entries(ORIGINALS))(
  'a kill between saving and writing, or between restoring and removing the copy: %s',
  async (_, own) => {
    const { repo, saved, overlay } = await task(own)
    const o = await overlay()
    copyFileSync(saved, `${saved}.kept`)
    await o.restore()
    // the original in place and the copy still there: both kills leave this
    copyFileSync(`${saved}.kept`, saved)
    await restoreContext(repo)
    expect(await repo.changes()).toBe('')
    expect(existsSync(saved)).toBe(false)
    // half a copy (killed while it was written) is not read
    writeFileSync(`${saved}.tmp`, '{"file":')
    await (await overlay()).restore()
    expect(await repo.changes()).toBe('')
  },
)

it('the original is never written through a link that appears while it is put back', async () => {
  const { repo, path, overlay } = await task({ text: 'REPO RULES\n' })
  const outside = join(repo.holder, 'outside')
  writeFileSync(outside, 'of the host\n')
  const o = await overlay()
  onTestFinished(() => {
    beside.removed = () => {}
  })
  beside.removed = (removed) => {
    if (removed === path) symlinkSync(outside, path)
  }
  await expect(o.restore()).rejects.toThrow('EEXIST')
  expect(readFileSync(outside, 'utf8')).toBe('of the host\n')
  // the saved copy is still there for the next one
  beside.removed = () => {}
  await restoreContext(repo)
  expect(readFileSync(path, 'utf8')).toBe('REPO RULES\n')
  expect(await repo.changes()).toBe('')
})

it('beside a container that did not stop nothing is put back; the next to take the workspace does', async () => {
  const { repo, path, saved } = await task({ text: 'REPO RULES\n' })
  let who: string | undefined
  const held = new TaskRepo(repo.holder, repo.workTree, undefined, { writer: async () => who })
  const o = await overlayContext(repo.workTree, 'CLAUDE.md', skill, undefined, held)
  who = 'the pod p-1'
  await o.restore()
  expect(readFileSync(path, 'utf8')).toBe(o.rendered)
  expect(existsSync(saved)).toBe(true)
  await expect(restoreContext(held)).rejects.toThrow('the pod p-1 may still write')
  expect(readFileSync(path, 'utf8')).toBe(o.rendered)
  who = undefined
  await restoreContext(held)
  expect(readFileSync(path, 'utf8')).toBe('REPO RULES\n')
  expect(existsSync(saved)).toBe(false)
})

it('a pipe in place of the file has no original: nothing of it or of the overlay is left', async () => {
  const { path, repo, overlay } = await task({})
  pipeAt(path)
  await overlay()
  // killed here
  await restoreContext(repo)
  expect(existsSync(path)).toBe(false)
  expect(await repo.changes()).toBe('')
})

it('the next run may use no skills, or another context file: what was left is taken back all the same', async () => {
  const { repo, overlay } = await task({ text: 'REPO RULES\n' })
  await overlay()
  expect((await overlayContext(repo.workTree, 'CLAUDE.md', [], undefined, repo)).rendered).toBe('')
  expect(await repo.changes()).toBe('')
  await overlay()
  const other = await overlayContext(repo.workTree, 'AGENTS.md', skill, undefined, repo)
  expect(other.rendered).toContain('AGENT RULES')
  await other.restore()
  expect(await repo.changes()).toBe('')
})

it('a saved original older than what the branch has now is dropped, not written over it', async () => {
  const { repo, path, saved, overlay } = await task({ text: 'OLD\n' })
  const o = await overlay()
  copyFileSync(saved, `${saved}.kept`)
  await o.restore()
  writeFileSync(path, 'NEW\n')
  await repo.commitAll('the base moved')
  copyFileSync(`${saved}.kept`, saved)
  await restoreContext(repo)
  expect(readFileSync(path, 'utf8')).toBe('NEW\n')
  expect(existsSync(saved)).toBe(false)
})

it('a copy whose workspace is gone (killed while it was removed) is dropped', async () => {
  const { repo, saved, overlay } = await task({ text: 'OLD\n' })
  await overlay()
  rmSync(repo.workTree, { recursive: true })
  await restoreContext(repo)
  expect(existsSync(saved)).toBe(false)
  expect(existsSync(repo.workTree)).toBe(false)
})

it('a directory in place of the context file is not taken for "no file": it stays', async () => {
  const { path, repo, overlay } = await task({})
  mkdirSync(path)
  writeFileSync(join(path, 'x'), 'x')
  await expect(overlay()).rejects.toThrow('EISDIR')
  await restoreContext(repo)
  expect(existsSync(join(path, 'x'))).toBe(true)
})
