import { type GitHubAuth, repoOfPath, tokenAuth } from './github-auth.js'

const PAGE = 100
const MAX_PAGES = 10

/**
 * GitHub answered a GraphQL call with errors (HTTP 200). `types` = each error's `type`, in order
 * (`FORBIDDEN`, `UNPROCESSABLE`, `RATE_LIMITED`, …); null = an error without one. Whether that is
 * a refusal or GitHub not coping (rate limit, an internal error) is for the caller to say.
 */
export class GraphQLError extends Error {
  constructor(
    message: string,
    readonly types: (string | null)[],
  ) {
    super(message)
  }
}

/** GitHub answered a REST call with an error; `status` = its HTTP status. */
export class GitHubStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/** the most entries of one list that are read */
export const MAX_ENTRIES = MAX_PAGES * PAGE

/** A list has more entries than are read. */
export class ListTooLongError extends Error {
  constructor(path: string) {
    super(`GitHub GET ${path}: more than ${MAX_ENTRIES} entries`)
  }
}

/** Minimal GitHub REST client shared by the forge and tracker adapters; the token never leaves the host. */
export class GitHubApi {
  readonly auth: GitHubAuth

  /** `auth`: a personal token, or a GitHub App whose token is picked by the repository of the path */
  constructor(
    auth: GitHubAuth | string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly base = 'https://api.github.com',
  ) {
    this.auth = typeof auth === 'string' ? tokenAuth(auth) : auth
  }

  private headers(token: string, json: boolean): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(json ? { 'content-type': 'application/json' } : {}),
    }
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body)
    return (await res.json()) as T
  }

  /** `repo`: whose token to use; default the repository the path names */
  private async request(
    method: string,
    path: string,
    body?: unknown,
    repo = repoOfPath(path),
  ): Promise<Response> {
    const token = await this.auth.token(repo)
    const send = () =>
      this.fetcher(`${this.base}${path}`, {
        method,
        headers: this.headers(token, Boolean(body)),
        body: body ? JSON.stringify(body) : undefined,
      })
    // A request can fail on the network without GitHub having said anything ("fetch failed":
    // a dropped connection, a short outage). A read is safe to send again, once; a write may
    // have arrived, so it is not.
    const res = await send().catch((e: Error) => {
      if (method === 'GET') return send()
      throw new Error(`GitHub ${method} ${path}: ${e.message}`)
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new GitHubStatusError(
        `GitHub ${method} ${path}: ${res.status} ${text.slice(0, 300)}`,
        res.status,
      )
    }
    return res
  }

  /**
   * One GraphQL call, with the token of `repo` (the path `/graphql` names no repository). GitHub
   * answers a GraphQL error with 200 and `errors`: that is an error here too, with its messages.
   * Never sent twice: a mutation may have arrived.
   */
  async graphql<T>(repo: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.request('POST', '/graphql', { query, variables }, repo)
    const out = (await res.json()) as {
      data?: T | null
      errors?: { message?: string; type?: string }[]
    }
    if (out.errors?.length || !out.data) {
      const why = out.errors?.map((e) => e.message ?? '?').join('; ') || 'no data'
      throw new GraphQLError(
        `GitHub GraphQL: ${why.slice(0, 300)}`,
        (out.errors ?? []).map((e) => e.type ?? null),
      )
    }
    return out.data
  }

  /** A read whose answer is text (a job log: GitHub redirects to where it is stored). */
  async text(path: string): Promise<string> {
    const token = await this.auth.token(repoOfPath(path))
    const send = () => this.fetcher(`${this.base}${path}`, { headers: this.headers(token, false) })
    const res = await send().catch(() => send())
    if (!res.ok) throw new Error(`GitHub GET ${path}: ${res.status}`)
    return res.text()
  }

  /** Every item of a list endpoint (100 per page, at most 10 pages); more than that is an error. */
  async list<T>(path: string): Promise<T[]> {
    const out: T[] = []
    const sep = path.includes('?') ? '&' : '?'
    for (let page = 1; ; page++) {
      const res = await this.request('GET', `${path}${sep}per_page=${PAGE}&page=${page}`)
      const batch = (await res.json()) as T[]
      out.push(...batch)
      if (batch.length < PAGE) return out
      if (page < MAX_PAGES) continue
      // full to the last entry: whether there are more is what GitHub's next link says
      if (nextLink(res.headers.get('link'), this.base) === undefined) return out
      throw new ListTooLongError(path)
    }
  }

  /**
   * Every item of a list endpoint that pages by cursor (`before`/`after`, no `page`): the next
   * page is the `rel="next"` link GitHub sends, 100 per page, at most 10 pages.
   */
  async listByCursor<T>(path: string): Promise<T[]> {
    const out: T[] = []
    const sep = path.includes('?') ? '&' : '?'
    let next: string | undefined = `${path}${sep}per_page=${PAGE}`
    // GitHub's next link names the repository by id (`/repositories/<id>/…`): every page is read
    // with the token of the repository of the first one (a GitHub App's is per repository)
    const repo = repoOfPath(path)
    for (let page = 1; next !== undefined; page++) {
      if (page > MAX_PAGES) throw new ListTooLongError(path)
      const res = await this.request('GET', next, undefined, repo)
      out.push(...((await res.json()) as T[]))
      next = nextLink(res.headers.get('link'), this.base)
    }
    return out
  }
}

/** The path of the `rel="next"` link of a `Link` header; a link to elsewhere than `base` is refused. */
export function nextLink(header: string | null, base: string): string | undefined {
  if (!header) return undefined
  for (const [, url, rel] of header.matchAll(/<([^>]*)>\s*;\s*rel="([^"]*)"/g)) {
    if (!rel?.split(/\s+/).includes('next') || url === undefined) continue
    if (!url.startsWith(`${base}/`)) throw new Error(`GitHub: a next page outside ${base}: ${url}`)
    return url.slice(base.length)
  }
  return undefined
}
