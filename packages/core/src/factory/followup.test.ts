import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cappedDiff,
  DIFF_CAP,
  FOLLOWUP_DEFAULTS,
  followupSetting,
  freshPrompt,
  resumePrompt,
  snapshotState,
  stateSnapshotDir,
  workSoFar,
} from './followup.js'

const shipped = (name: string) =>
  readFileSync(new URL(`../../../../defaults/prompts/factory/${name}`, import.meta.url), 'utf8')

describe('followupSetting', () => {
  it('defaults to resume and the five-minute cache', () => {
    expect(followupSetting(undefined)).toEqual({ continue: 'resume', cache_ttl: '5m' })
    expect(followupSetting(null)).toBe(FOLLOWUP_DEFAULTS)
    expect(followupSetting({})).toEqual({ continue: 'resume', cache_ttl: '5m' })
  })

  it('takes resume or fresh', () => {
    expect(followupSetting({ continue: 'fresh' })).toEqual({ continue: 'fresh', cache_ttl: '5m' })
    expect(followupSetting({ continue: 'resume' })).toEqual({ continue: 'resume', cache_ttl: '5m' })
  })

  it('takes a cache_ttl of 5m or 1h', () => {
    expect(followupSetting({ cache_ttl: '1h' })).toEqual({ continue: 'resume', cache_ttl: '1h' })
    expect(followupSetting({ continue: 'fresh', cache_ttl: '5m' })).toEqual({
      continue: 'fresh',
      cache_ttl: '5m',
    })
    expect(() => followupSetting({ cache_ttl: '30m' })).toThrow(
      'factory.followup.cache_ttl must be 5m or 1h, not "30m"',
    )
    expect(() => followupSetting({ cache_ttl: 3600 })).toThrow('must be 5m or 1h')
  })

  it('refuses anything else', () => {
    expect(() => followupSetting({ continue: 'new' })).toThrow(
      'factory.followup.continue must be resume or fresh, not "new"',
    )
    expect(() => followupSetting({ continue: true })).toThrow('must be resume or fresh')
    expect(() => followupSetting('fresh')).toThrow('factory.followup must be a mapping')
    expect(() => followupSetting(['fresh'])).toThrow('factory.followup must be a mapping')
    expect(() => followupSetting({ contineu: 'fresh' })).toThrow('unknown key "contineu"')
  })
})

describe('resumePrompt', () => {
  it('is what continue.md always rendered: notes, then messages, literal', () => {
    const template = shipped('continue.md')
    const prompt = resumePrompt(template, ['note $&'], ['first', "second $' $$"])
    expect(prompt).toBe(
      template.replace('{{message}}', () => "note $&\n\n---\n\nfirst\n\n---\n\nsecond $' $$"),
    )
    expect(prompt.startsWith('The human replied:\n\nnote $&\n\n---\n\nfirst')).toBe(true)
  })
})

describe('cappedDiff', () => {
  const patch = (files: string[], lines = 1) =>
    files
      .map(
        (f) =>
          `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n${'+changed line\n'.repeat(lines)}`,
      )
      .join('')

  it('shows a small diff whole, fenced', () => {
    const p = patch(['a.ts'])
    expect(cappedDiff(p)).toBe(`\`\`\`diff\n${p}\`\`\``)
  })

  it('says when there is no change', () => {
    expect(cappedDiff('')).toBe('The branch has no change against its base yet.')
  })

  it('fences past backticks in the diff', () => {
    const p = 'diff --git a/r.md b/r.md\n+````ts\n'
    expect(cappedDiff(p)).toBe(`\`\`\`\`\`diff\n${p}\`\`\`\`\``)
  })

  it('cuts a large diff at a line end and names every file it changes', () => {
    const p = patch(['a.ts', 'b.ts', 'c.ts'], 50)
    const out = cappedDiff(p, 300)
    const shown = out.slice('```diff\n'.length, out.indexOf('```', 8))
    expect(shown.length).toBeLessThanOrEqual(300)
    expect(shown.endsWith('\n')).toBe(true)
    expect(p.startsWith(shown)).toBe(true)
    expect(out).toContain(`The diff is cut here: it shows ${shown.length} of its ${p.length}`)
    expect(out).toContain('these 3 file(s):\n\n- a.ts\n- b.ts\n- c.ts')
  })

  it('caps the default at DIFF_CAP characters', () => {
    const p = patch(['big.ts'], 10_000)
    expect(p.length).toBeGreaterThan(DIFF_CAP)
    expect(cappedDiff(p).length).toBeLessThan(DIFF_CAP + 500)
  })
})

describe('freshPrompt', () => {
  it('carries the task, the diff, the notes and the open messages, in that order', () => {
    const template = shipped('continue-fresh.md')
    const prompt = freshPrompt(template, {
      task: '# Fix it\n\nThe body {{diff}} $&',
      diff: cappedDiff('diff --git a/x b/x\n+y\n'),
      notes: ["The factory's verification of your last commit did not pass"],
      messages: ['please also cover y', 'and {{message}}'],
    })
    const at = (s: string) => prompt.indexOf(s)
    expect(at('# Fix it\n\nThe body {{diff}} $&')).toBeGreaterThan(0)
    expect(at('## The work so far')).toBeGreaterThan(at('# Fix it'))
    expect(at('```diff\ndiff --git a/x b/x\n+y\n```')).toBeGreaterThan(at('## The work so far'))
    expect(prompt).toContain(
      "## Since the last run\n\nThe factory's verification of your last commit did not pass\n\n---\n\nplease also cover y\n\n---\n\nand {{message}}",
    )
    expect(prompt).not.toMatch(/\{\{issue\}\}/)
    expect(prompt).toContain('TILLER: DONE')
  })

  it('says so when nothing was said', () => {
    const prompt = freshPrompt('{{message}}', { task: '', diff: '', notes: [], messages: [] })
    expect(prompt).toBe('Nothing new was said.')
  })
})

describe('snapshotState', () => {
  it('copies the state dir next to it, links as links', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tiller-followup-'))
    const state = join(dir, 'task-T-1.state')
    mkdirSync(join(state, 'projects'), { recursive: true })
    writeFileSync(join(state, 'projects', 's.jsonl'), 'turn 1\n')
    symlinkSync('/etc/passwd', join(state, 'link'))
    const to = await snapshotState(state, 'r-1')
    expect(to).toBe(stateSnapshotDir(state, 'r-1'))
    expect(to).toBe(join(dir, 'task-T-1.state.before-r-1'))
    expect(readFileSync(join(to, 'projects', 's.jsonl'), 'utf8')).toBe('turn 1\n')
    expect(readlinkSync(join(to, 'link'))).toBe('/etc/passwd')
    // the state goes on; the copy stays as it was
    writeFileSync(join(state, 'projects', 's.jsonl'), 'turn 1\nturn 2\n')
    expect(readFileSync(join(to, 'projects', 's.jsonl'), 'utf8')).toBe('turn 1\n')
  })
})

describe('workSoFar', () => {
  const committed = 'diff --git a/a.ts b/a.ts\n+done\n'

  it('is the committed diff alone when the workspace holds nothing else', () => {
    expect(workSoFar(committed)).toBe(cappedDiff(committed))
    expect(workSoFar(committed, { diff: '', untracked: [] })).toBe(cappedDiff(committed))
  })

  it('shows uncommitted changes apart, capped, and names new files', () => {
    const open = `diff --git a/b.ts b/b.ts\n${'+half\n'.repeat(100)}`
    const out = workSoFar(
      committed,
      { diff: open, untracked: ['n.ts', 'd/m.ts'] },
      {
        committed: 1000,
        uncommitted: 120,
      },
    )
    expect(out.startsWith(cappedDiff(committed))).toBe(true)
    const rest = out.slice(out.indexOf('### Not committed yet'))
    expect(rest).toContain('that are in no commit yet')
    expect(rest).toContain(`The diff is cut here: it shows`)
    expect(rest).toContain('these 1 file(s):\n\n- b.ts')
    expect(rest).toContain('New files, not shown in a diff (2):\n\n- n.ts\n- d/m.ts')
  })

  it('lists new files alone when nothing tracked changed', () => {
    const out = workSoFar('', { diff: '', untracked: ['n.ts'] })
    expect(out).toContain('The branch has no change against its base yet.')
    expect(out).toContain('### Not committed yet')
    expect(out).not.toContain('```diff\n```')
    expect(out).toContain('- n.ts')
  })
})
