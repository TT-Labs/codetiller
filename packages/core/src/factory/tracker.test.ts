import { expect, it } from 'vitest'
import { GitHubIssues, ProjectSchema } from './tracker.js'

it('lists labelled open issues, skipping pull requests', async () => {
  const urls: string[] = []
  const fetcher = (async (url: string) => {
    urls.push(url)
    return new Response(
      JSON.stringify([
        { number: 9, title: 'B', body: null, html_url: 'https://github.com/o/r/issues/9' },
        { number: 4, title: 'PR', body: '', html_url: 'x', pull_request: {} },
        { number: 3, title: 'A', body: 'text', html_url: 'https://github.com/o/r/issues/3' },
      ]),
      { status: 200 },
    )
  }) as typeof fetch
  const issues = await new GitHubIssues('tok', fetcher).ready('o/r', 'ready for ai')
  expect(issues).toEqual([
    { number: 3, title: 'A', body: 'text', url: 'https://github.com/o/r/issues/3' },
    { number: 9, title: 'B', body: '', url: 'https://github.com/o/r/issues/9' },
  ])
  expect(urls).toEqual([
    'https://api.github.com/repos/o/r/issues?state=open&labels=ready%20for%20ai&per_page=100&page=1',
  ])
})

it('follows pagination', async () => {
  let calls = 0
  const fetcher = (async () => {
    calls++
    const n = calls === 1 ? 100 : 2
    const batch = Array.from({ length: n }, (_, i) => ({
      number: calls * 1000 + i,
      title: 't',
      body: '',
      html_url: 'u',
    }))
    return new Response(JSON.stringify(batch), { status: 200 })
  }) as unknown as typeof fetch
  expect(await new GitHubIssues('tok', fetcher).ready('o/r', 'tiller')).toHaveLength(102)
  expect(calls).toBe(2)
})

it('project config defaults the label and validates the repo', () => {
  expect(ProjectSchema.parse({ repo: 'o/r', profile: 'p', config: 'c' }).label).toBe('tiller')
  expect(() => ProjectSchema.parse({ repo: 'nope', profile: 'p', config: 'c' })).toThrow()
})

it('opens an issue with title, body and labels only', async () => {
  const sent: { url: string; method?: string; body: unknown }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) })
    return new Response(
      JSON.stringify({
        number: 12,
        title: 'T',
        body: 'B',
        html_url: 'https://github.com/o/r/issues/12',
      }),
      { status: 201 },
    )
  }) as typeof fetch
  const issue = await new GitHubIssues('tok', fetcher).open('o/r', {
    title: 'T',
    body: 'B',
    labels: ['tiller'],
  })
  expect(issue).toEqual({
    number: 12,
    title: 'T',
    body: 'B',
    url: 'https://github.com/o/r/issues/12',
  })
  expect(sent).toEqual([
    {
      url: 'https://api.github.com/repos/o/r/issues',
      method: 'POST',
      body: { title: 'T', body: 'B', labels: ['tiller'] },
    },
  ])
})

it('more labelled issues than are read is an error that says what to do', async () => {
  const fetcher = (async (url: string) =>
    Response.json(Array(100).fill({ number: 1, title: 't', body: null, html_url: 'u' }), {
      headers: { link: `<${url}>; rel="next"` },
    })) as typeof fetch
  await expect(new GitHubIssues('tok', fetcher).ready('o/r', 'bug')).rejects.toThrow(
    'more than 1000 open issues and pull requests have the label bug, none imported: take the label off some of them, or use a narrower one (`tiller repo add o/r --label <label>`)',
  )
})
