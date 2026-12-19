import { createPrivateKey, createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { GitIdentity } from './repo.js'

/**
 * Who the factory is on GitHub. A personal token is one credential for every repository; a
 * GitHub App gets a short-lived installation token per repository, minted from the app's key.
 * Either way only the factory holds it: never an agent, an install or a verification container.
 */
export interface GitHubAuth {
  /** `token` = a personal access token, `app` = installation tokens of a GitHub App */
  readonly kind: 'token' | 'app'
  /** token for calls about `repo` (owner/name); undefined `repo` = a call about no repository */
  token(repo?: string): Promise<string>
  /** what the credential may do in `repo`, when the token itself says it (installation tokens) */
  permissions?(repo: string): Promise<Record<string, string>>
  /** who commits made with this credential are by, when the forge has an account for it */
  identity?(): Promise<GitIdentity>
}

export const tokenAuth = (token: string): GitHubAuth => ({
  kind: 'token',
  token: async () => token,
})

export interface GitHubAppOptions {
  appId: string
  /** PEM of the app's private key */
  privateKey: string
  fetcher?: typeof fetch
  base?: string
  /** clock, for tests */
  now?: () => number
}

/**
 * Something about the GitHub App the operator has to set right; `fix` says what. Thrown by
 * `readAppKey` and the factory's reading of its environment, shown by `tiller doctor`.
 */
export class GitHubAppSetupError extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message)
  }
}

/** A call the app made with its JWT that GitHub refused; `status` = GitHub's answer. */
export class GitHubAppError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const KEY_SOURCE =
  "the app's settings on GitHub (Developer settings → GitHub Apps → the app → General → Private keys → Generate a private key)"

/**
 * The app's private key from `file` (PEM), checked to be a private key, so a wrong file is named
 * when the factory starts and not at its first call to GitHub.
 */
export function readAppKey(file: string, uid = process.getuid?.()): string {
  let pem: string
  try {
    pem = readFileSync(file, 'utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT')
      throw new GitHubAppSetupError(
        `the app's private key ${file} (TILLER_GITHUB_APP_KEY_FILE) does not exist`,
        `put the .pem file from ${KEY_SOURCE} at ${file}, or point TILLER_GITHUB_APP_KEY_FILE at it (a relative path is in the working directory)`,
      )
    if (code === 'EACCES')
      throw new GitHubAppSetupError(
        `the app's private key ${file} is not readable by uid ${uid ?? '?'}, the user tiller runs as`,
        `chown ${uid ?? 1000} ${file} && chmod 600 ${file}`,
      )
    if (code === 'EISDIR')
      throw new GitHubAppSetupError(
        `TILLER_GITHUB_APP_KEY_FILE names a directory: ${file}`,
        "point TILLER_GITHUB_APP_KEY_FILE at the app's .pem file",
      )
    throw new GitHubAppSetupError(
      `the app's private key ${file} cannot be read: ${(e as Error).message}`,
      `make ${file} a readable file for uid ${uid ?? '?'}`,
    )
  }
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'rsa') throw new Error(`a ${key.asymmetricKeyType} key`)
  } catch (e) {
    throw new GitHubAppSetupError(
      `${file} is not the app's private key: ${pem.includes('PUBLIC KEY') ? 'a public key' : /^a \w+ key$/.test((e as Error).message) ? `${(e as Error).message}, not RSA` : 'no PEM private key in it'}`,
      `put the .pem file from ${KEY_SOURCE} there, unchanged`,
    )
  }
  return pem
}

/** The app as GitHub describes it to itself. */
export interface AppAbout {
  /** its name in URLs (github.com/apps/<slug>) */
  slug: string
  /** the account that owns it, and whether that is an organization */
  owner?: string
  organization?: boolean
}

/** What `tiller doctor` asks about an app's installation on one repository. */
export interface AppInstallation {
  id: number
  /** what the installation has accepted (`contents: write`, …) */
  permissions: Record<string, string>
  /** an owner can suspend an installation: GitHub then mints it no tokens */
  suspended: boolean
}

interface Minted {
  token: string
  expires: number
  permissions: Record<string, string>
}

// a token is renewed this long before GitHub says it expires: a push started with it must finish
const RENEW_MS = 10 * 60_000

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url')

/**
 * A GitHub App: a JWT signed with the app's key asks for an installation token of the
 * installation that covers the repository. Tokens are cached per installation until shortly
 * before they expire; the installation of each repository is cached for the life of the process.
 */
export class GitHubAppAuth implements GitHubAuth {
  readonly kind = 'app'
  private readonly fetcher: typeof fetch
  private readonly base: string
  private readonly now: () => number
  private readonly installations = new Map<string, Promise<number>>()
  private readonly tokens = new Map<number, Promise<Minted>>()
  private slug?: Promise<string>
  private who?: Promise<GitIdentity>

  constructor(private readonly opts: GitHubAppOptions) {
    this.fetcher = opts.fetcher ?? fetch
    this.base = opts.base ?? 'https://api.github.com'
    this.now = opts.now ?? Date.now
  }

  /** JWT of the app, valid for 9 minutes (GitHub allows 10), issued a minute back for clock skew. */
  jwt(): string {
    const iat = Math.floor(this.now() / 1000) - 60
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claims = b64url(JSON.stringify({ iat, exp: iat + 600, iss: this.opts.appId }))
    const signature = createSign('RSA-SHA256')
      .update(`${head}.${claims}`)
      .sign(this.opts.privateKey)
      .toString('base64url')
    return `${head}.${claims}.${signature}`
  }

  private async call<T>(method: string, path: string): Promise<{ status: number; body: T }> {
    const res = await this.fetcher(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.jwt()}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    })
    const text = await res.text().catch(() => '')
    if (!res.ok && res.status !== 404)
      throw new GitHubAppError(
        `GitHub App ${method} ${path}: ${res.status} ${text.slice(0, 300)}`,
        res.status,
      )
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T }
  }

  /**
   * The app as GitHub knows it, asked with its JWT, uncached: for `tiller doctor`, it proves the
   * key and the App ID belong together and that GitHub answers.
   */
  async about(): Promise<AppAbout> {
    const r = await this.call<{ slug: string; owner?: { login?: string; type?: string } }>(
      'GET',
      '/app',
    )
    if (r.status === 404)
      throw new GitHubAppError(`GitHub App GET /app: 404, no app with ID ${this.opts.appId}`, 404)
    const login = r.body.owner?.login
    return {
      slug: r.body.slug,
      ...(login ? { owner: login, organization: r.body.owner?.type === 'Organization' } : {}),
    }
  }

  /** The installation that covers `repo`, uncached; null = the app is not installed there. */
  async installationOf(repo: string): Promise<AppInstallation | null> {
    const r = await this.call<{
      id: number
      permissions?: Record<string, string>
      suspended_at?: string | null
    }>('GET', `/repos/${repo}/installation`)
    if (r.status === 404) return null
    return {
      id: r.body.id,
      permissions: r.body.permissions ?? {},
      suspended: Boolean(r.body.suspended_at),
    }
  }

  /** The app's name in URLs (github.com/apps/<slug>). */
  appSlug(): Promise<string> {
    this.slug ??= this.call<{ slug: string }>('GET', '/app').then((r) => r.body.slug)
    this.slug.catch(() => {
      this.slug = undefined
    })
    return this.slug
  }

  /**
   * The app's bot as a git author: GitHub ties a commit to the bot account by its noreply address
   * (`<id>+<slug>[bot]@users.noreply.github.com`), so the commit shows as the bot's, the way
   * a contributor licence check or a branch rule sees it.
   */
  identity(): Promise<GitIdentity> {
    this.who ??= this.appSlug().then(async (slug) => {
      const login = `${slug}[bot]`
      // a public lookup: the app's JWT may only ask about the app itself
      const res = await this.fetcher(`${this.base}/users/${encodeURIComponent(login)}`, {
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      })
      if (!res.ok) throw new Error(`GitHub user ${login}: ${res.status}`)
      const { id } = (await res.json()) as { id: number }
      return { name: login, email: `${id}+${login}@users.noreply.github.com` }
    })
    this.who.catch(() => {
      this.who = undefined
    })
    return this.who
  }

  private installation(repo: string): Promise<number> {
    let id = this.installations.get(repo)
    if (!id) {
      id = this.call<{ id: number }>('GET', `/repos/${repo}/installation`).then(async (r) => {
        if (r.status === 404) {
          const slug = await this.appSlug().catch(() => undefined)
          throw new Error(
            `the GitHub App is not installed on ${repo}: install it there${slug ? ` (https://github.com/apps/${slug}/installations/new)` : ''}`,
          )
        }
        return r.body.id
      })
      this.installations.set(repo, id)
      // a failed lookup is asked again next time: the app may have been installed meanwhile
      id.catch(() => this.installations.delete(repo))
    }
    return id
  }

  private mint(installation: number): Promise<Minted> {
    const cached = this.tokens.get(installation)
    if (cached) return cached
    const minted = this.call<{
      token: string
      expires_at: string
      permissions?: Record<string, string>
    }>('POST', `/app/installations/${installation}/access_tokens`).then((r) => {
      if (r.status === 404) throw new Error(`GitHub App installation ${installation} is gone`)
      return {
        token: r.body.token,
        expires: Date.parse(r.body.expires_at),
        permissions: r.body.permissions ?? {},
      }
    })
    this.tokens.set(installation, minted)
    minted.catch(() => this.tokens.delete(installation))
    return minted
  }

  private async minted(repo: string): Promise<Minted> {
    const installation = await this.installation(repo)
    const m = await this.mint(installation)
    if (m.expires - this.now() > RENEW_MS) return m
    // about to expire: the next one is minted now
    if ((await this.tokens.get(installation)) === m) this.tokens.delete(installation)
    return this.mint(installation)
  }

  async token(repo?: string): Promise<string> {
    if (!repo) throw new Error('a GitHub App acts on a repository: this call names none')
    return (await this.minted(repo)).token
  }

  async permissions(repo: string): Promise<Record<string, string>> {
    return (await this.minted(repo)).permissions
  }
}

/** owner/name of a REST path about one repository (`/repos/owner/name/...`) */
export function repoOfPath(path: string): string | undefined {
  const m = /^\/repos\/([^/?]+\/[^/?]+)/.exec(path)
  return m?.[1]
}
