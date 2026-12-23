import { parse } from 'yaml'
import { z } from 'zod'
import { UserError } from '../util/errors.js'
import { forgeLine } from './forge-text.js'
import type { WorkItem } from './model.js'

/**
 * What the factory names in git and on the forge: the task's branch, the subject of a run's
 * commit and the pull request's title. Masks with placeholders, so a team can follow its own
 * convention, such as the Jira key first so Jira links branch, commits and pull request.
 *
 * - `{id}` the task (`T-10`), `{key}` the issue it came from (`ABC-123`, `#74`; else the id),
 * - `{slug}` the first words of the title, `{title}` the title,
 * - `{subject}` the agent's subject for the run's change (commit only; else the title),
 * - `{author}` the `author` setting (`TLR` by default).
 */
export interface NamingSettings {
  branch: string
  commit: string
  pr_title: string
  author: string
}

export const NAMING_DEFAULTS: NamingSettings = {
  branch: 'tiller/{id}-{slug}',
  commit: '{subject}',
  pr_title: '{title}',
  author: 'TLR',
}

const PLACEHOLDERS = {
  branch: ['id', 'key', 'slug', 'title', 'author'],
  commit: ['id', 'key', 'slug', 'title', 'subject', 'author'],
  pr_title: ['id', 'key', 'slug', 'title', 'author'],
} as const

type Field = keyof typeof PLACEHOLDERS

const mask = (field: Field) =>
  z
    .string()
    .min(1)
    .superRefine((m, ctx) => {
      const problem = maskProblem(field, m)
      if (problem) ctx.addIssue({ code: 'custom', message: problem })
    })
    .optional()

export const NamingSettingsSchema = z
  .object({
    branch: mask('branch'),
    commit: mask('commit'),
    pr_title: mask('pr_title'),
    author: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,16}$/, 'letters, digits, `.`, `_` or `-`, at most 16')
      .optional(),
  })
  .strict()

type NamingOverride = z.infer<typeof NamingSettingsSchema>

const defined = (o: NamingOverride) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as NamingOverride

/** tiller.yaml `factory.git` over the defaults */
export function namingSettings(raw: unknown): NamingSettings {
  return { ...NAMING_DEFAULTS, ...defined(readMasks(raw, 'tiller.yaml factory.git')) }
}

/** the masks, or an error that says in words what is wrong with them */
function readMasks(raw: unknown, where: string): NamingOverride {
  const r = NamingSettingsSchema.safeParse(raw ?? {})
  if (r.success) return r.data
  const why = r.error.issues
    .map((i) => (i.code === 'custom' ? i.message : `${i.path.join('.') || 'git'}: ${i.message}`))
    .join('; ')
  throw new UserError(`${where}: ${why}`)
}

/** The repository's `.factory/factory.yaml` `git:` wins, field by field, over the factory's. */
export function resolveNaming(factory: NamingSettings, repoFile?: string): NamingSettings {
  if (repoFile === undefined) return factory
  let raw: unknown
  try {
    raw = (parse(repoFile) as { git?: unknown } | null)?.git
  } catch (e) {
    throw new UserError(`.factory/factory.yaml: ${(e as Error).message.split('\n')[0]}`)
  }
  return { ...factory, ...defined(readMasks(raw, '.factory/factory.yaml git')) }
}

/** What is wrong with a mask, or undefined. */
function maskProblem(field: Field, m: string): string | undefined {
  const allowed: readonly string[] = PLACEHOLDERS[field]
  const unknown = [...m.matchAll(/\{([^}]*)\}/g)]
    .map((x) => x[1] as string)
    .filter((p) => !allowed.includes(p))
  if (unknown.length)
    return `${field}: unknown placeholder {${unknown[0]}}; known: ${allowed.map((p) => `{${p}}`).join(' ')}`
  if (/[\r\n]/.test(m)) return `${field}: one line`
  if (field !== 'branch') return undefined
  // every task needs a branch of its own
  if (!/\{(id|key)\}/.test(m)) return 'branch: needs {id} or {key}, so that each task has its own'
  // the fixed text as git takes it: placeholders become plain words
  return refProblem(m.replace(/\{[a-z_]+\}/g, 'x'))
}

/** git check-ref-format, for a branch name: why it is not one, or undefined. */
export function refProblem(name: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: git refuses control characters in a ref
  const bad = /[\s~^:?*[\\\x00-\x1f\x7f]/.exec(name)
  if (bad)
    return `branch: ${bad[0].trim() ? `"${bad[0]}"` : 'a space'} is not allowed in a branch name`
  if (name.includes('..')) return 'branch: ".." is not allowed in a branch name'
  if (name.includes('@{')) return 'branch: "@{" is not allowed in a branch name'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//'))
    return 'branch: no empty part between slashes, none at the start or the end'
  if (name.endsWith('.')) return 'branch: must not end with "."'
  if (name.split('/').some((p) => p.startsWith('.') || p.endsWith('.lock')))
    return 'branch: no part may start with "." or end with ".lock"'
  return undefined
}

type Item = Pick<WorkItem, 'id' | 'title' | 'repo' | 'external_url'>

/** The key of the issue a task came from: a Jira key, `#N` for the repository's own issue, else the id. */
export function issueKey(item: Item): string {
  const url = item.external_url ?? ''
  const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url)
  if (gh) return gh[1] === item.repo ? `#${gh[2]}` : `${gh[1]}#${gh[2]}`
  const jira = /\/browse\/([A-Z][A-Z0-9_]+-\d+)(?:[/?#]|$)/.exec(url)
  if (jira) return jira[1] as string
  return item.id
}

/** the first whole words of a title, lowercase ASCII joined by `-`, at most 40 characters */
export function slug(title: string): string {
  const words = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  let s = ''
  for (const w of words) {
    const next = s ? `${s}-${w}` : w
    if (next.length > 40) break
    s = next
  }
  return s
}

const fill = (m: string, values: Record<string, string>) =>
  m.replace(/\{([a-z_]+)\}/g, (_, p: string) => values[p] ?? '')

// a value in a branch name: only what git and every forge take, nothing that starts a new part
const refWord = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** The task's branch. Set once when the task is created; a later title change keeps it. */
export function branchName(
  s: NamingSettings,
  item: Pick<Item, 'id' | 'title' | 'repo' | 'external_url'>,
): string {
  const name = fill(s.branch, {
    id: item.id.toLowerCase(),
    key: refWord(issueKey(item)),
    slug: slug(item.title),
    title: slug(item.title),
    author: refWord(s.author),
  })
    // a placeholder that came out empty leaves no doubled or dangling separator
    .replace(/-{2,}/g, '-')
    .replace(/(^|\/)-+|-+(?=\/|$)/g, '$1')
  const problem = refProblem(name)
  // the mask was checked when it was read; a value cannot make it invalid, but stay safe
  return problem ? `tiller/${item.id.toLowerCase()}` : name
}

/**
 * The message of a run's commit: the mask filled with the agent's subject (else the title), and
 * trailers that tie the commit to the task, the run and the issue whatever the mask says.
 *
 * A title is whatever an issue, an alert or a client said, and a squash merge carries the pull
 * request's title and the commits' subjects to the default branch: there `fixes #12` closes an
 * issue and `@name` notifies. Title and subject go in with those broken by a space that shows
 * (`forgeLine`: a subject is searched, so nothing invisible goes into it); the key and the
 * `Refs:` trailer are the factory's own and stay links.
 */
export function commitMessage(
  s: NamingSettings,
  item: Item,
  subject: string | undefined,
  run?: number,
): string {
  const head = oneLine(
    fill(s.commit, {
      id: item.id,
      key: issueKey(item),
      slug: slug(item.title),
      title: forgeLine(item.title),
      subject: forgeLine(subject || item.title),
      author: s.author,
    }),
  )
  const refs = item.external_url
    ? [`Refs: ${issueKey(item) === item.id ? item.external_url : issueKey(item)}`]
    : []
  const runs = run === undefined ? [] : [`Tiller-Run: ${run}`]
  return [
    head || forgeLine(item.title) || item.id,
    '',
    `Tiller-Task: ${item.id}`,
    ...runs,
    ...refs,
  ].join('\n')
}

/** The pull request's title. */
export function prTitle(s: NamingSettings, item: Item): string {
  return (
    oneLine(
      fill(s.pr_title, {
        id: item.id,
        key: issueKey(item),
        slug: slug(item.title),
        title: forgeLine(item.title),
        author: s.author,
      }),
    ) || forgeLine(item.title)
  )
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
