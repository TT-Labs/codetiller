import { expect, it } from 'vitest'
import {
  AutoMergeRefused,
  AutoMergeUnreached,
  type CiCheck,
  GitHubForge,
  logTail,
} from './forge.js'
import { GitHubApi } from './github.js'

it('opens a draft PR against the default branch; token only in headers', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const body = url.endsWith('/pulls')
      ? { number: 7, html_url: 'https://github.com/o/r/pull/7' }
      : { default_branch: 'trunk' }
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  const forge = new GitHubForge('tok', fetcher)
  const pr = await forge.openDraft({ repo: 'o/r', head: 'tiller/t-1', title: 'T', body: 'B' })
  expect(pr).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7' })
  expect(calls.map((c) => c.url)).toEqual([
    'https://api.github.com/repos/o/r',
    'https://api.github.com/repos/o/r/pulls',
  ])
  expect(JSON.parse(calls[1]?.init.body as string)).toEqual({
    title: 'T',
    head: 'tiller/t-1',
    base: 'trunk',
    body: 'B',
    draft: true,
  })
  expect(calls.every((c) => !c.url.includes('tok'))).toBe(true)
  expect(forge.remoteUrl('o/r')).toBe('https://github.com/o/r.git')
  expect(await forge.gitAuth('o/r')).toMatch(/^Authorization: Basic /)
})

it('surfaces API errors', async () => {
  const fetcher = (async () => new Response('nope', { status: 403 })) as unknown as typeof fetch
  await expect(
    new GitHubForge('tok', fetcher).openDraft({ repo: 'o/r', head: 'h', title: 'T', body: 'B' }),
  ).rejects.toThrow(/403 nope/)
})

it('reads PR status and comments, replies and acknowledges', async () => {
  const calls: { method: string; url: string; body?: unknown }[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method as string,
      url: url.replace('https://api.github.com/repos/o/r', ''),
      ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
    })
    const user = { login: 'jan' }
    const body = url.includes('/issues/7/comments?')
      ? [{ id: 1, user, author_association: 'OWNER', body: '/tiller go' }]
      : url.includes('/pulls/7/comments?')
        ? [
            { id: 2, user, author_association: 'MEMBER', body: 'x', path: 'a.ts', line: 4 },
            {
              id: 3,
              user: null,
              author_association: 'NONE',
              body: null,
              path: 'b.ts',
              line: null,
              original_line: 9,
            },
          ]
        : url.endsWith('/pulls/7')
          ? { state: 'closed', merged: true, title: 'ignored' }
          : {}
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  const forge = new GitHubForge('tok', fetcher)

  // no `mergeable` in the answer: the forge has not decided, which is not "no conflict"
  expect(await forge.status('o/r', 7)).toEqual({ state: 'closed', merged: true, conflict: null })
  const comments = await forge.comments('o/r', 7)
  expect(comments).toEqual([
    { id: 1, source: 'comment', author: 'jan', association: 'OWNER', body: '/tiller go' },
    {
      id: 2,
      source: 'review',
      author: 'jan',
      association: 'MEMBER',
      body: 'x',
      path: 'a.ts',
      line: 4,
    },
    { id: 3, source: 'review', author: '', association: 'NONE', body: '', path: 'b.ts', line: 9 },
  ])
  await forge.comment('o/r', 7, 'done')
  for (const c of comments.slice(0, 2)) await forge.acknowledge('o/r', c)
  expect(calls).toEqual([
    { method: 'GET', url: '/pulls/7' },
    { method: 'GET', url: '/issues/7/comments?per_page=100&page=1' },
    { method: 'GET', url: '/pulls/7/comments?per_page=100&page=1' },
    { method: 'POST', url: '/issues/7/comments', body: { body: 'done' } },
    { method: 'POST', url: '/issues/comments/1/reactions', body: { content: 'eyes' } },
    { method: 'POST', url: '/pulls/comments/2/reactions', body: { content: 'eyes' } },
  ])
})

it('a read that fails on the network is sent once more; a write is not', async () => {
  const calls: string[] = []
  let failures = 1
  const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`)
    if (failures-- > 0) throw new TypeError('fetch failed')
    return new Response('{"ok":true}', { status: 200 })
  }) as typeof fetch
  const api = new GitHubApi('t', flaky, 'https://gh.test')
  expect(await api.call('GET', '/repos/o/r/pulls/1')).toEqual({ ok: true })
  expect(calls).toHaveLength(2)
  failures = 1
  await expect(api.call('POST', '/repos/o/r/issues/1/comments', { body: 'x' })).rejects.toThrow(
    'GitHub POST /repos/o/r/issues/1/comments: fetch failed',
  )
  expect(calls).toHaveLength(3)
  // a read that keeps failing is an error, not a loop
  failures = 2
  await expect(api.call('GET', '/x')).rejects.toThrow('fetch failed')
  expect(calls).toHaveLength(5)
})

it('reads CI from check runs and commit statuses: a failure decides, running checks mean pending', async () => {
  const answers: Record<string, unknown> = {}
  const api = (async (url: string | URL | Request) => {
    const path = String(url).replace('https://gh.test', '')
    if (path.endsWith('/logs'))
      return new Response(
        "2026-11-17T08:00:00.1Z setup\n2026-11-17T08:00:01.1Z ##[group]Run pnpm typecheck\n2026-11-17T08:00:02.1Z src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n2026-11-17T08:00:03.1Z \u001b[31m##[error]Process completed with exit code 2.\u001b[0m\n2026-11-17T08:00:04.1Z Post job cleanup.\n",
      )
    return new Response(JSON.stringify(answers[path.split('?')[0] as string]), { status: 200 })
  }) as typeof fetch
  const forge = new GitHubForge('t', api, 'https://gh.test')
  const runs = (list: object[]) => {
    answers['/repos/o/r/commits/abc/check-runs'] = { check_runs: list }
  }
  const statuses = (list: object[]) => {
    answers['/repos/o/r/commits/abc/status'] = { statuses: list }
  }
  const run = (name: string, status: string, conclusion: string | null, id = 1) => ({
    id,
    name,
    status,
    conclusion,
    html_url: `https://github.com/o/r/runs/${id}`,
    app: { slug: 'github-actions' },
  })
  // nothing reported: not "pending", there is simply no CI (yet)
  runs([])
  statuses([])
  expect(await forge.ci('o/r', 'abc')).toEqual({ state: 'none', failing: [], total: 0, passed: [] })
  runs([run('api', 'completed', 'success'), run('web', 'in_progress', null, 2)])
  expect((await forge.ci('o/r', 'abc')).state).toBe('pending')
  runs([run('api', 'completed', 'success'), run('web', 'completed', 'success', 2)])
  statuses([{ context: 'ci/legacy', state: 'success', target_url: null }])
  // what passed is named: a protected branch's required checks are matched against it
  expect(await forge.ci('o/r', 'abc')).toEqual({
    state: 'passed',
    failing: [],
    total: 3,
    passed: ['api', 'web', 'ci/legacy'],
  })
  // a failed check decides although another still runs; skipped and neutral are not failures
  runs([
    run('api', 'in_progress', null),
    run('web', 'completed', 'failure', 2),
    run('docs', 'completed', 'skipped', 3),
  ])
  statuses([{ context: 'ci/legacy', state: 'error', target_url: 'https://ci.example/1' }])
  const ci = await forge.ci('o/r', 'abc')
  expect(ci).toEqual({
    state: 'failed',
    total: 4,
    failing: [
      { name: 'web', url: 'https://github.com/o/r/runs/2', job: 2 },
      { name: 'ci/legacy', url: 'https://ci.example/1' },
    ],
    // skipped counts as passed for a required check; a running one has not passed
    passed: ['docs'],
  })
  // the log of an Actions job: the lines up to the error, without timestamps, colours and what follows
  expect(await forge.ciLog('o/r', ci.failing[0] as CiCheck)).toBe(
    "setup\nsrc/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n##[error]Process completed with exit code 2.",
  )
  // a status of another CI service has no log here
  expect(await forge.ciLog('o/r', ci.failing[1] as CiCheck)).toBeNull()
  expect(logTail('a\nb\nc', 2)).toBe('b\nc')
})

it('a token that may read only one kind of CI result still gives an answer; none at all is an error', async () => {
  const denied = new Set(['status'])
  const api = (async (url: string | URL | Request) => {
    const kind = String(url).includes('/check-runs') ? 'check-runs' : 'status'
    if (denied.has(kind))
      return new Response('{"message":"Resource not accessible by personal access token"}', {
        status: 403,
      })
    const body =
      kind === 'check-runs'
        ? {
            check_runs: [
              { id: 1, name: 'web', status: 'completed', conclusion: 'failure', html_url: null },
            ],
          }
        : { statuses: [] }
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  const forge = new GitHubForge('t', api, 'https://gh.test')
  expect(await forge.ci('o/r', 'abc')).toMatchObject({
    state: 'failed',
    failing: [{ name: 'web' }],
  })
  denied.add('check-runs')
  await expect(forge.ci('o/r', 'abc')).rejects.toThrow('CI is not readable with this token')
})

it('reads every page of check runs and statuses; a reading in part says so', async () => {
  const runs = Array.from({ length: 150 }, (_, i) => ({
    id: i,
    name: `job-${i}`,
    status: 'completed',
    // the one failure is on the second page
    conclusion: i === 120 ? 'failure' : 'success',
    html_url: null,
  }))
  const asked: string[] = []
  const denied = new Set<string>()
  let total = runs.length
  const api = (async (url: string | URL | Request) => {
    const u = new URL(String(url))
    asked.push(`${u.pathname}${u.search}`)
    const page = Number(u.searchParams.get('page'))
    if (denied.has(u.pathname))
      return new Response('{"message":"Resource not accessible"}', { status: 403 })
    const body = u.pathname.endsWith('/check-runs')
      ? { total_count: total, check_runs: runs.slice((page - 1) * 100, page * 100) }
      : { total_count: 0, statuses: [] }
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  const forge = new GitHubForge('t', api, 'https://gh.test')
  expect(await forge.ci('o/r', 'abc')).toEqual({
    state: 'failed',
    failing: [{ name: 'job-120', url: null }],
    total: 150,
    // every page counts: each job but the failed one passed
    passed: runs.filter((r) => r.conclusion === 'success').map((r) => r.name),
  })
  expect(asked.filter((a) => a.includes('/check-runs'))).toEqual([
    '/repos/o/r/commits/abc/check-runs?per_page=100&page=1',
    '/repos/o/r/commits/abc/check-runs?per_page=100&page=2',
  ])
  // one kind not readable: the reading is partial, and says why
  denied.add('/repos/o/r/commits/abc/status')
  runs[120] = { ...runs[120], conclusion: 'success' } as (typeof runs)[number]
  const partial = await forge.ci('o/r', 'abc')
  expect(partial.state).toBe('passed')
  expect(partial.partial).toMatch(/^not readable: GitHub GET \/repos\/o\/r\/commits\/abc\/status/)
  // more checks than are read: partial too
  denied.clear()
  total = 5000
  runs.push(
    ...Array.from(
      { length: 900 },
      (_, i) => ({ ...runs[0], id: 200 + i }) as (typeof runs)[number],
    ),
  )
  expect((await forge.ci('o/r', 'abc')).partial).toBe('check_runs: 1000 of 5000 read')
  // the whole reading has none
  total = 150
  runs.length = 150
  expect(await forge.ci('o/r', 'abc')).not.toHaveProperty('partial')
})

it('says whether the Dependabot alerts are readable, only when asked', async () => {
  const paths: string[] = []
  const gh = (alerts: number) =>
    (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname
      paths.push(path)
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (path === '/repos/o/r')
        return json({ default_branch: 'main', permissions: { push: true } })
      if (path === '/repos/o/r/commits/main') return json({ sha: 'abc' })
      if (path.endsWith('/check-runs')) return json({ check_runs: [] })
      if (path.endsWith('/status')) return json({ statuses: [] })
      if (path === '/repos/o/r/dependabot/alerts')
        return alerts === 200 ? json([]) : json({ message: 'Resource not accessible' }, alerts)
      return json({ message: 'unexpected' }, 500)
    }) as typeof fetch
  // a person's token: tried
  expect(await new GitHubForge('t', gh(200)).access('o/r')).toEqual({ push: true, ci: true })
  expect(paths.some((p) => p.includes('dependabot'))).toBe(false)
  expect(await new GitHubForge('t', gh(200)).access('o/r', { dependabot: true })).toMatchObject({
    dependabot: true,
  })
  expect(await new GitHubForge('t', gh(403)).access('o/r', { dependabot: true })).toMatchObject({
    dependabot: '403',
  })
  // an app: what it was granted
  const app = (perms: Record<string, string>) => ({
    kind: 'app' as const,
    token: async () => 'ghs',
    permissions: async () => ({ contents: 'write', pull_requests: 'write', ...perms }),
  })
  const granted = new GitHubForge(app({ vulnerability_alerts: 'read' }), gh(500))
  expect(await granted.access('o/r', { dependabot: true })).toEqual({
    push: true,
    ci: true,
    dependabot: true,
  })
  const thin = new GitHubForge(app({}), gh(500))
  expect((await thin.access('o/r', { dependabot: true })).dependabot).toBe(
    'the app has no Dependabot alerts: read',
  )
})

it('says whether the code scanning alerts are readable, only when asked', async () => {
  const paths: string[] = []
  const gh = (alerts: number) =>
    (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname
      paths.push(path)
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (path === '/repos/o/r')
        return json({ default_branch: 'main', permissions: { push: true } })
      if (path === '/repos/o/r/commits/main') return json({ sha: 'abc' })
      if (path.endsWith('/check-runs')) return json({ check_runs: [] })
      if (path.endsWith('/status')) return json({ statuses: [] })
      if (path === '/repos/o/r/code-scanning/alerts')
        return alerts === 200 ? json([]) : json({ message: 'Resource not accessible' }, alerts)
      return json({ message: 'unexpected' }, 500)
    }) as typeof fetch
  expect(await new GitHubForge('t', gh(200)).access('o/r', { dependabot: false })).toEqual({
    push: true,
    ci: true,
  })
  expect(paths.some((p) => p.includes('code-scanning'))).toBe(false)
  expect(await new GitHubForge('t', gh(200)).access('o/r', { codeScanning: true })).toEqual({
    push: true,
    ci: true,
    codeScanning: true,
  })
  expect(
    (await new GitHubForge('t', gh(403)).access('o/r', { codeScanning: true })).codeScanning,
  ).toBe('403')
  const app = (perms: Record<string, string>) => ({
    kind: 'app' as const,
    token: async () => 'ghs',
    permissions: async () => ({ contents: 'write', pull_requests: 'write', ...perms }),
  })
  expect(
    (
      await new GitHubForge(app({ security_events: 'read' }), gh(500)).access('o/r', {
        codeScanning: true,
      })
    ).codeScanning,
  ).toBe(true)
  expect(
    (await new GitHubForge(app({}), gh(500)).access('o/r', { codeScanning: true })).codeScanning,
  ).toBe('the app has no Code scanning alerts: read')
})

it('opens a draft PR against the base it is given, without asking for the default branch', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ number: 8, html_url: 'https://github.com/o/r/pull/8' }))
  }) as typeof fetch
  const pr = await new GitHubForge('tok', fetcher).openDraft({
    repo: 'o/r',
    head: 'tiller/t-1',
    base: 'next',
    title: 'T',
    body: 'B',
  })
  expect(pr).toEqual({ number: 8, url: 'https://github.com/o/r/pull/8' })
  expect(calls.map((c) => c.url)).toEqual(['https://api.github.com/repos/o/r/pulls'])
  expect(JSON.parse(calls[0]?.init.body as string)).toMatchObject({ base: 'next', draft: true })
})

it('says whether the base branch is on the forge, only when asked', async () => {
  const paths: string[] = []
  const gh = (async (url: string | URL | Request) => {
    const path = decodeURIComponent(new URL(String(url)).pathname)
    paths.push(path)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/repos/o/r') return json({ default_branch: 'main', permissions: { push: true } })
    if (path === '/repos/o/r/commits/main') return json({ sha: 'abc' })
    if (path.endsWith('/check-runs')) return json({ check_runs: [] })
    if (path.endsWith('/status')) return json({ statuses: [] })
    if (path === '/repos/o/r/branches/next') return json({ name: 'next' })
    if (path === '/repos/o/r/branches/release/1.x') return json({ name: 'release/1.x' })
    if (path.startsWith('/repos/o/r/branches/')) return json({ message: 'Branch not found' }, 404)
    return json({ message: 'unexpected' }, 500)
  }) as typeof fetch
  const forge = new GitHubForge('t', gh)
  expect(await forge.access('o/r')).toEqual({ push: true, ci: true })
  expect(paths.some((p) => p.includes('/branches/'))).toBe(false)
  expect(await forge.access('o/r', { base: 'next' })).toEqual({ push: true, ci: true, base: true })
  expect((await forge.access('o/r', { base: 'release/1.x' })).base).toBe(true)
  expect((await forge.access('o/r', { base: 'nope' })).base).toBe('missing')
})

/** a fake GitHub: REST answers by path, GraphQL answers by the mutation or query it names */
function fakeGitHub(
  rest: Record<string, unknown | (() => Response)>,
  graphql: (query: string, variables: Record<string, unknown>) => unknown = () => ({ data: {} }),
) {
  const calls: string[] = []
  const bodies: { query: string; variables: Record<string, unknown> }[] = []
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url))
    const path = decodeURIComponent(u.pathname)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/graphql') {
      const body = JSON.parse(init?.body as string)
      bodies.push(body)
      const op = /(\w+)\s*(\(|\{)/.exec(body.query.replace(/^(mutation|query)[^{]*\{/, ''))?.[1]
      calls.push(`graphql ${op}`)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok')
      return json(graphql(body.query, body.variables))
    }
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    const answer = rest[path]
    if (typeof answer === 'function') return (answer as () => Response)()
    return answer === undefined ? json({ message: 'Not Found' }, 404) : json(answer)
  }) as typeof fetch
  return { forge: new GitHubForge('tok', fetcher), calls, bodies }
}

it('reads whether a PR is a draft, has auto-merge on, and which branch it merges into', async () => {
  const { forge } = fakeGitHub({
    '/repos/o/r/pulls/7': {
      state: 'open',
      merged: false,
      mergeable: true,
      head: { sha: 'abc' },
      base: { ref: 'main' },
      draft: true,
      auto_merge: null,
      user: { login: 'tiller-bot' },
    },
  })
  expect(await forge.status('o/r', 7)).toEqual({
    state: 'open',
    merged: false,
    conflict: false,
    head: 'abc',
    base: 'main',
    draft: true,
    autoMerge: false,
    author: 'tiller-bot',
  })
})

it('reads who reviewed a PR and who commented, and whether each is a bot', async () => {
  const { forge } = fakeGitHub({
    '/repos/o/r/pulls/7/reviews': [
      { id: 1, user: { login: 'alice', type: 'User' }, state: 'APPROVED' },
      { id: 2, user: { login: 'helper', type: 'Bot' }, state: 'COMMENTED' },
      { id: 3, user: null, state: 'COMMENTED' },
    ],
    '/repos/o/r/issues/7/comments': [
      {
        id: 4,
        user: { login: 'dependabot[bot]', type: 'Bot' },
        author_association: 'NONE',
        body: 'x',
      },
      { id: 5, user: { login: 'bob', type: 'User' }, author_association: 'NONE', body: 'y' },
    ],
    '/repos/o/r/pulls/7/comments': [],
  })
  expect(await forge.reviews('o/r', 7)).toEqual([
    { id: 1, author: 'alice', bot: false, state: 'APPROVED' },
    { id: 2, author: 'helper', bot: true, state: 'COMMENTED' },
    { id: 3, author: '', bot: false, state: 'COMMENTED' },
  ])
  const comments = await forge.comments('o/r', 7)
  expect(comments.map((c) => [c.author, c.bot])).toEqual([
    ['dependabot[bot]', true],
    ['bob', undefined],
  ])
})

it("reads the auto-merge events of a PR's timeline: who turned it on and off, and when", async () => {
  const { forge, bodies } = fakeGitHub({}, () => ({
    data: {
      repository: {
        pullRequest: {
          timelineItems: {
            nodes: [
              {
                __typename: 'AutoMergeEnabledEvent',
                createdAt: '2026-12-01T10:00:00Z',
                actor: { __typename: 'Bot', login: 'tiller' },
              },
              {
                __typename: 'AutoMergeDisabledEvent',
                createdAt: '2026-12-01T10:05:00Z',
                actor: { __typename: 'User', login: 'alice' },
              },
              {
                __typename: 'AutoMergeDisabledEvent',
                createdAt: '2026-12-01T10:06:00Z',
                actor: null,
              },
              null,
            ],
          },
        },
      },
    },
  }))
  expect(await forge.autoMergeEvents('o/r', 7)).toEqual([
    { kind: 'enabled', at: '2026-12-01T10:00:00Z', actor: 'tiller', bot: true },
    { kind: 'disabled', at: '2026-12-01T10:05:00Z', actor: 'alice', bot: false },
    { kind: 'disabled', at: '2026-12-01T10:06:00Z', actor: null, bot: false },
  ])
  expect(bodies[0]?.query).toContain('AUTO_MERGE_DISABLED_EVENT')
  expect(bodies[0]?.variables).toEqual({ owner: 'o', name: 'r', number: 7 })
  // no such pull request: an error, not "no events"
  const gone = fakeGitHub({}, () => ({ data: { repository: { pullRequest: null } } }))
  await expect(gone.forge.autoMergeEvents('o/r', 7)).rejects.toThrow('not found')
})

it('auto-merge gate: allow_auto_merge, squash merges, and required checks from branch protection and rulesets together', async () => {
  const { forge, calls } = fakeGitHub({
    '/repos/o/r': { default_branch: 'main', allow_auto_merge: true, allow_squash_merge: true },
    '/repos/o/r/branches/main': {
      protection: {
        required_status_checks: {
          enforcement_level: 'everyone',
          contexts: ['ci', 'legacy'],
          checks: [{ context: 'ci', app_id: 15368 }],
        },
      },
    },
    '/repos/o/r/rules/branches/main': [
      { type: 'pull_request', parameters: {} },
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'build' }] },
      },
    ],
  })
  expect(await forge.autoMergeGate('o/r', undefined)).toEqual({
    branch: 'main',
    allowed: true,
    squash: true,
    required: ['ci', 'legacy', 'build'],
  })
  expect(calls).toEqual([
    'GET /repos/o/r',
    'GET /repos/o/r/branches/main',
    'GET /repos/o/r/rules/branches/main',
  ])
})

it('auto-merge gate: off, no squash, none required, or neither readable is said', async () => {
  const unreadable = () => new Response('{"message":"Resource not accessible"}', { status: 403 })
  const off = fakeGitHub({
    '/repos/o/r': { default_branch: 'main', allow_auto_merge: false, allow_squash_merge: false },
    '/repos/o/r/branches/next': {
      protection: { required_status_checks: { enforcement_level: 'off', contexts: ['ci'] } },
    },
    '/repos/o/r/rules/branches/next': unreadable,
  })
  expect(await off.forge.autoMergeGate('o/r', 'next')).toEqual({
    branch: 'next',
    allowed: 'the repository does not allow auto-merge (allow_auto_merge is off)',
    squash: 'the repository does not allow squash merges (allow_squash_merge is off)',
    required:
      'neither the branch protection nor the rulesets of next require a status check (rulesets: 403: not read)',
  })
  const neither = fakeGitHub({
    '/repos/o/r': { default_branch: 'main', allow_auto_merge: true, allow_squash_merge: true },
    '/repos/o/r/branches/main': unreadable,
    '/repos/o/r/rules/branches/main': unreadable,
  })
  expect((await neither.forge.autoMergeGate('o/r', undefined)).required).toBe(
    'neither the branch protection nor the rulesets of main could be read (branch protection: 403; rulesets: 403)',
  )
  // the settings left out of the REST answer: GraphQL is asked
  const asked = fakeGitHub(
    {
      '/repos/o/r': { default_branch: 'main' },
      '/repos/o/r/branches/main': { protection: {} },
      '/repos/o/r/rules/branches/main': [],
    },
    () => ({ data: { repository: { autoMergeAllowed: true, squashMergeAllowed: false } } }),
  )
  expect(await asked.forge.autoMergeGate('o/r', undefined)).toEqual({
    branch: 'main',
    allowed: true,
    squash: 'the repository does not allow squash merges (allow_squash_merge is off)',
    required: 'neither the branch protection nor the rulesets of main require a status check',
  })
  expect(asked.calls).toContain('graphql repository')
  const unknown = fakeGitHub({ '/repos/o/r': { default_branch: 'main' } }, () => ({
    errors: [{ message: 'no' }],
  }))
  const g = await unknown.forge.autoMergeGate('o/r', undefined)
  expect(g.allowed).toBe(
    'whether the repository allows auto-merge (allow_auto_merge) could not be read',
  )
  expect(g.squash).toBe(
    'whether the repository allows squash merges (allow_squash_merge) could not be read',
  )
})

const HEAD = 'a'.repeat(40)

/**
 * GraphQL answers for a pull request: its merge state as read first, what the ready mutation
 * answers (`ready`), and what a read after that says (`reread`, else `ready`)
 */
const prGraphql =
  (pr: {
    isDraft: boolean
    state: string
    ready?: string
    reread?: string
    enable?: () => unknown
  }) =>
  (query: string) => {
    if (query.includes('markPullRequestReadyForReview')) {
      pr.isDraft = false
      pr.state = pr.ready ?? pr.state
      const answer = { isDraft: false, mergeStateStatus: pr.state }
      pr.state = pr.reread ?? pr.state
      return { data: { markPullRequestReadyForReview: { pullRequest: answer } } }
    }
    if (query.includes('enablePullRequestAutoMerge'))
      return pr.enable?.() ?? { data: { enablePullRequestAutoMerge: { pullRequest: {} } } }
    if (query.includes('disablePullRequestAutoMerge'))
      return { data: { disablePullRequestAutoMerge: { pullRequest: { number: 7 } } } }
    const { isDraft, state } = pr
    return {
      data: {
        repository: {
          pullRequest: { id: 'PR_1', isDraft, headRefOid: HEAD, mergeStateStatus: state },
        },
      },
    }
  }

it('enables auto-merge on a draft GitHub has to wait for: read first, marked ready, squash, for the head only; never the merge endpoint', async () => {
  const pr = { isDraft: true, state: 'DRAFT', ready: 'BLOCKED' }
  const { forge, calls, bodies } = fakeGitHub({}, prGraphql(pr))
  expect(await forge.enableAutoMerge('o/r', 7, HEAD)).toEqual({
    readied: true,
    enabled: true,
    state: 'BLOCKED',
  })
  expect(calls).toEqual([
    'graphql repository',
    'graphql markPullRequestReadyForReview',
    'graphql enablePullRequestAutoMerge',
  ])
  expect(bodies[0]?.variables).toEqual({ owner: 'o', name: 'r', number: 7 })
  expect(bodies[2]?.query).toContain('mergeMethod: SQUASH')
  expect(bodies[2]?.variables).toEqual({ id: 'PR_1', head: HEAD })
  expect(calls.some((c) => /\/merge\b|mergePullRequest/.test(c))).toBe(false)
  // the PR moved: nothing changes
  const moved = fakeGitHub({}, prGraphql({ isDraft: true, state: 'DRAFT' }))
  const refused = await moved.forge.enableAutoMerge('o/r', 7, 'b'.repeat(40)).catch((e) => e)
  expect(refused).toBeInstanceOf(AutoMergeRefused)
  expect(refused).toMatchObject({
    message: 'the pull request is at aaaaaaaa, not bbbbbbbb',
    readied: false,
  })
  expect(moved.calls).toEqual(['graphql repository'])
})

it('a pull request GitHub could merge at once gets no auto-merge: only marked ready', async () => {
  // ready already, and clean: nothing is changed at all
  const clean = fakeGitHub({}, prGraphql({ isDraft: false, state: 'CLEAN' }))
  expect(await clean.forge.enableAutoMerge('o/r', 7, HEAD)).toEqual({
    readied: false,
    enabled: false,
    state: 'CLEAN',
  })
  expect(clean.calls).toEqual(['graphql repository'])
  // a draft is DRAFT: its state is known once it is ready, read again while GitHub works it out
  const draft = fakeGitHub(
    {},
    prGraphql({ isDraft: true, state: 'DRAFT', ready: 'UNKNOWN', reread: 'UNSTABLE' }),
  )
  expect(await draft.forge.enableAutoMerge('o/r', 7, HEAD)).toEqual({
    readied: true,
    enabled: false,
    state: 'UNSTABLE',
  })
  expect(draft.calls).toEqual([
    'graphql repository',
    'graphql markPullRequestReadyForReview',
    'graphql repository',
  ])
  // still unknown, and GitHub then refuses as it is clean: the same answer, not an error
  const late = fakeGitHub(
    {},
    prGraphql({
      isDraft: true,
      state: 'DRAFT',
      ready: 'UNKNOWN',
      enable: () => ({ data: null, errors: [{ message: 'Pull request is in clean status' }] }),
    }),
  )
  expect(await late.forge.enableAutoMerge('o/r', 7, HEAD)).toEqual({
    readied: true,
    enabled: false,
    state: 'CLEAN',
  })
})

it('a GraphQL refusal is an AutoMergeRefused that says whether the PR was marked ready; auto-merge is turned off by the PR id', async () => {
  const refuse = () => ({
    data: null,
    errors: [{ type: 'UNPROCESSABLE', message: 'Auto merge is not allowed for this repository' }],
  })
  const ready = fakeGitHub({}, prGraphql({ isDraft: false, state: 'BLOCKED', enable: refuse }))
  await expect(ready.forge.enableAutoMerge('o/r', 7, HEAD)).rejects.toMatchObject({
    message: 'GitHub GraphQL: Auto merge is not allowed for this repository',
    readied: false,
  })
  const draft = fakeGitHub(
    {},
    prGraphql({ isDraft: true, state: 'DRAFT', ready: 'BLOCKED', enable: refuse }),
  )
  await expect(draft.forge.enableAutoMerge('o/r', 7, HEAD)).rejects.toMatchObject({
    readied: true,
  })
  const off = fakeGitHub({ '/repos/o/r/pulls/7': { node_id: 'PR_1' } })
  await off.forge.disableAutoMerge('o/r', 7)
  expect(off.calls).toEqual(['GET /repos/o/r/pulls/7', 'graphql disablePullRequestAutoMerge'])
  expect(off.bodies[0]?.variables).toEqual({ id: 'PR_1' })
})

it('says for tiller doctor what auto-merge needs, only when asked', async () => {
  const { forge } = fakeGitHub({
    '/repos/o/r': {
      default_branch: 'main',
      allow_auto_merge: false,
      allow_squash_merge: true,
      permissions: { push: true },
    },
    '/repos/o/r/commits/main': { sha: 'abc' },
    '/repos/o/r/commits/abc/check-runs': { check_runs: [] },
    '/repos/o/r/commits/abc/status': { statuses: [] },
    '/repos/o/r/branches/main': { protection: { required_status_checks: { contexts: ['ci'] } } },
    '/repos/o/r/rules/branches/main': [],
  })
  expect((await forge.access('o/r')).autoMerge).toBeUndefined()
  expect((await forge.access('o/r', { autoMerge: true })).autoMerge).toEqual({
    branch: 'main',
    allowed: 'the repository does not allow auto-merge (allow_auto_merge is off)',
    squash: true,
    required: ['ci'],
    may: true,
  })
})

it("tiller doctor: whether an app may enable auto-merge comes from the app's own permissions", async () => {
  const rest: Record<string, unknown> = {
    '/repos/o/r': {
      default_branch: 'main',
      allow_auto_merge: true,
      allow_squash_merge: true,
      // the role GitHub reports for the installation says nothing of what the app was granted
      permissions: { push: true },
    },
    '/repos/o/r/commits/main': { sha: 'abc' },
    '/repos/o/r/commits/abc/check-runs': { check_runs: [] },
    '/repos/o/r/commits/abc/status': { statuses: [] },
    '/repos/o/r/branches/main': { protection: { required_status_checks: { contexts: ['ci'] } } },
    '/repos/o/r/rules/branches/main': [],
  }
  const app = (perms: Record<string, string>) => {
    const fetcher = (async (url: string | URL | Request) => {
      const path = decodeURIComponent(new URL(String(url)).pathname)
      return new Response(JSON.stringify(rest[path] ?? { message: 'Not Found' }), {
        status: rest[path] ? 200 : 404,
      })
    }) as typeof fetch
    return new GitHubForge(
      { kind: 'app', token: async () => 'tok', permissions: async () => perms } as never,
      fetcher,
    )
  }
  const lacking = app({ contents: 'write', pull_requests: 'read', metadata: 'read' })
  expect((await lacking.access('o/r', { autoMerge: true })).autoMerge?.may).toBe(
    'the app lacks Pull requests: write',
  )
  const granted = app({ contents: 'write', pull_requests: 'write' })
  expect((await granted.access('o/r', { autoMerge: true })).autoMerge?.may).toBe(true)
})

it("tells GitHub's refusal from not reaching it: before asking it is AutoMergeUnreached, while asking the error as it came", async () => {
  const status = (code: number) => () => new Response('{"message":"x"}', { status: code })
  const failing = (fail: string, answer: () => Response) => {
    const pr = { isDraft: true, state: 'DRAFT', ready: 'BLOCKED' }
    const ok = prGraphql(pr)
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      const query: string = JSON.parse(init?.body as string).query
      if (query.includes(fail)) return answer()
      return new Response(JSON.stringify(ok(query)), { status: 200 })
    }) as typeof fetch
    return new GitHubForge('tok', fetcher).enableAutoMerge('o/r', 7, HEAD).catch((e) => e)
  }
  // the read, or marking it ready: a 5xx, a rate limit or the network is not reaching GitHub
  for (const step of ['pullRequest(number', 'markPullRequestReadyForReview'])
    for (const answer of [status(502), status(429), status(408)])
      expect(await failing(step, answer)).toBeInstanceOf(AutoMergeUnreached)
  const network = await failing('pullRequest(number', () => {
    throw new TypeError('fetch failed')
  })
  expect(network).toBeInstanceOf(AutoMergeUnreached)
  expect(network.message).toBe('GitHub POST /graphql: fetch failed')
  // a 4xx or a GraphQL error of a refusal type is GitHub's answer
  expect(await failing('markPullRequestReadyForReview', status(403))).toBeInstanceOf(
    AutoMergeRefused,
  )
  const graphql =
    (...errors: object[]) =>
    () =>
      new Response(JSON.stringify({ data: null, errors }), { status: 200 })
  const graphqlError = graphql({ type: 'FORBIDDEN', message: 'no' })
  // GitHub not coping, though it answered 200: a rate limit, an internal error, an error without
  // a type, or one of those beside a refusal
  for (const coping of [
    graphql({ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }),
    graphql({ message: 'Something went wrong while executing your query.' }),
    graphql({ type: 'INTERNAL', message: 'x' }),
    graphql({ type: 'FORBIDDEN', message: 'no' }, { message: 'Something went wrong' }),
  ]) {
    expect(await failing('pullRequest(number', coping)).toBeInstanceOf(AutoMergeUnreached)
    expect(await failing('markPullRequestReadyForReview', coping)).toBeInstanceOf(
      AutoMergeUnreached,
    )
    // while asking for auto-merge: GitHub may have done it, so neither
    const asking = await failing('enablePullRequestAutoMerge', coping)
    expect(asking).not.toBeInstanceOf(AutoMergeRefused)
    expect(asking).not.toBeInstanceOf(AutoMergeUnreached)
  }
  expect(await failing('pullRequest(number', graphqlError)).toBeInstanceOf(AutoMergeRefused)
  // asking for auto-merge itself: a refusal is one, after the PR was marked ready
  expect(await failing('enablePullRequestAutoMerge', graphqlError)).toMatchObject({
    readied: true,
  })
  expect(await failing('enablePullRequestAutoMerge', graphqlError)).toBeInstanceOf(AutoMergeRefused)
  // not reached: GitHub may have done it, so neither a refusal nor "nothing changed"
  const lost = await failing('enablePullRequestAutoMerge', status(502))
  expect(lost).not.toBeInstanceOf(AutoMergeRefused)
  expect(lost).not.toBeInstanceOf(AutoMergeUnreached)
  expect(lost.message).toMatch(/^GitHub POST \/graphql: 502 /)
})

it('says when a comment was written and a review submitted', async () => {
  const user = { login: 'alice', type: 'User' }
  const { forge } = fakeGitHub({
    '/repos/o/r/pulls/7/reviews': [
      { id: 1, user, state: 'APPROVED', submitted_at: '2026-12-20T10:00:00Z' },
      { id: 2, user, state: 'PENDING', submitted_at: null },
    ],
    '/repos/o/r/issues/7/comments': [
      {
        id: 4,
        user,
        author_association: 'NONE',
        body: 'x',
        created_at: '2026-12-21T10:00:00Z',
      },
    ],
    '/repos/o/r/pulls/7/comments': [],
  })
  expect((await forge.reviews('o/r', 7)).map((r) => r.at)).toEqual([
    '2026-12-20T10:00:00Z',
    undefined,
  ])
  expect((await forge.comments('o/r', 7)).map((c) => c.at)).toEqual(['2026-12-21T10:00:00Z'])
})

it("finds the open pull request of the repository's own branch into the base; never a fork's", async () => {
  const urls: string[] = []
  const pull = (number: number, over: { from?: number; ref?: string; base?: string } = {}) => ({
    number,
    html_url: `https://github.com/o/r/pull/${number}`,
    body: null,
    user: { login: 'alice' },
    head: { ref: over.ref ?? 'tiller/t-1', sha: `sha${number}`, repo: { id: over.from ?? 1 } },
    base: { ref: over.base ?? 'trunk', repo: { id: 1 } },
  })
  let open: unknown[] = [
    pull(1, { from: 2 }),
    { ...pull(2), head: { ref: 'tiller/t-1', sha: 'gone', repo: null } },
    pull(3, { ref: 'other' }),
    pull(4, { base: 'next' }),
    pull(5),
  ]
  const fetcher = (async (url: string) => {
    urls.push(url)
    return Response.json(url.includes('/pulls') ? open : { default_branch: 'trunk' })
  }) as typeof fetch
  const forge = new GitHubForge('tok', fetcher)
  const pr = { repo: 'o/r', head: 'tiller/t-1' }
  expect(await forge.findOpen(pr)).toEqual({
    number: 5,
    url: 'https://github.com/o/r/pull/5',
    head: 'sha5',
    body: '',
    author: 'alice',
  })
  expect(urls[1]).toContain('/repos/o/r/pulls?state=open&head=o%3Atiller%2Ft-1&base=trunk&')
  expect((await forge.findOpen({ ...pr, base: 'next' }))?.number).toBe(4)
  open = open.slice(0, 4)
  expect(await forge.findOpen(pr)).toBeUndefined()
})

it('says which account the factory acts as: asked once, and again after a failure', async () => {
  let asked = 0
  const fetcher = (async () => {
    asked++
    return asked === 1 ? new Response('', { status: 502 }) : Response.json({ login: 'jan' })
  }) as unknown as typeof fetch
  const forge = new GitHubForge('tok', fetcher)
  await expect(forge.account()).rejects.toThrow('502')
  expect(await forge.account()).toBe('jan')
  expect(await forge.account()).toBe('jan')
  expect(asked).toBe(2)
})

it('a list with more entries than are read is an error, not a shorter list; exactly full is whole', async () => {
  let more = true
  const fetcher = (async (url: string) => {
    const page = Number(new URL(url).searchParams.get('page'))
    const next = page < 10 || more
    return Response.json(
      Array.from({ length: 100 }, (_, i) => ({ id: page * 1000 + i })),
      next ? { headers: { link: `<${url.replace(/page=\d+$/, 'page=99')}>; rel="next"` } } : {},
    )
  }) as typeof fetch
  const api = new GitHubApi('tok', fetcher)
  await expect(api.list('/repos/o/r/issues')).rejects.toThrow(
    'GitHub GET /repos/o/r/issues: more than 1000 entries',
  )
  more = false
  expect(await api.list('/repos/o/r/issues')).toHaveLength(1000)
})
