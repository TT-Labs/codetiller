// Grants of Go modules: what one install may read of Go, made by the factory per install and kept
// in memory only.
import crypto from 'node:crypto'
import { isList, isObject, type Log, type Logged, perMinute, REFUSALS_LOGGED } from './common.ts'
import { goRequest, goRoot, isGoModulePath, type Refused } from './registry-go.ts'

/** the name of a grant in an address: `/go/<grant>/…`. Random, made by the factory per install. */
const GRANT = /^tiller-install-[0-9a-f]{48}$/
// longer than any install runs (30 minutes); a grant is worth its own modules and nothing more
const GRANT_TTL_MS = 2 * 60 * 60 * 1000
const MAX_GRANTS = 1000
const MAX_MODULES = 50_000
const GRANT_IN_TEXT = /tiller-install-[0-9a-f]+/g
/** A grant's name is what makes a request the install's: never in a log or an answer. */
export const withoutGrant = (text: string): string =>
  text.replace(GRANT_IN_TEXT, 'tiller-install-…')

/** What one install may read of Go. */
export interface Grant {
  /** the modules, by `goRoot` */
  go: Set<string>
  expires: number
  /** its own limit of logged refusals */
  logged: Logged
  label: string
}

/** What a call that makes or ends a grant is answered. */
export interface AdminAnswer {
  status: number
  body: { ok: true } | { error: string }
}

export class Grants {
  /** by the grant's name */
  readonly #grants = new Map<string, Grant>()
  readonly #now: () => number
  readonly #log: Log

  constructor(now: () => number, log: Log) {
    this.#now = now
    this.#log = log
  }

  get size(): number {
    return this.#grants.size
  }

  /** the grant of that name, if it is in its time */
  #valid(name: string | undefined): Grant | undefined {
    const g = name === undefined ? undefined : this.#grants.get(name)
    return g && g.expires > this.#now() ? g : undefined
  }

  /** the grant an address names, whatever else is wrong with the address */
  of(url: string): Grant | undefined {
    return this.#valid(/^\/go\/(tiller-install-[0-9a-f]+)/.exec(url)?.[1])
  }

  end(name: string): AdminAnswer {
    // gone already (its time ran out, the proxy started again) is the same end
    if (this.#grants.delete(name)) this.#log('install ended: its grant is revoked')
    return { status: 200, body: { ok: true } }
  }

  /** A grant from the body of the call, `{ token, go: [module paths] }`; throws on another shape. */
  make(body: unknown): AdminAnswer {
    if (!isObject(body)) throw new Error('not a JSON object')
    const { token, go } = body
    if (typeof token !== 'string' || !GRANT.test(token)) throw new Error('not a grant name')
    if (!isList(go) || go.length > MAX_MODULES) throw new Error('go: not a module list')
    // one bad entry refuses the grant: a list read wrongly must not pass as a shorter one
    const modules = go.map((m) => {
      if (isGoModulePath(m)) return m
      throw new Error(
        `go: not a module path: ${typeof m === 'string' ? m.slice(0, 80) : `a ${typeof m}`}`,
      )
    })
    const at = this.#now()
    for (const [name, g] of this.#grants) if (g.expires <= at) this.#grants.delete(name)
    // a grant in its time is an install that may be running: none is dropped for a new one
    if (this.#grants.size >= MAX_GRANTS && !this.#grants.has(token)) {
      this.#log(`grant refused: ${MAX_GRANTS} installs hold one`)
      return {
        status: 503,
        body: {
          error: `${MAX_GRANTS} installs hold a grant of Go modules, none of them ended or older than two hours: no more are made`,
        },
      }
    }
    this.#grants.set(token, {
      go: new Set(modules.map(goRoot)),
      expires: at + GRANT_TTL_MS,
      logged: perMinute(REFUSALS_LOGGED, this.#now),
      // tells one install's lines from another's, and is no use in an address
      label: crypto.createHash('sha256').update(token).digest('hex').slice(0, 8),
    })
    this.#log(`install granted: ${go.length} Go modules`)
    return { status: 200, body: { ok: true } }
  }

  /**
   * A request under `/go`: the rest of its path for the upstream, or why it is refused. Without a
   * grant in the address nothing of Go is served: an install of a repository without Go has none.
   */
  goPath(rest: string): { path: string; refused?: undefined } | Refused {
    const [, name, path] = /^\/(tiller-install-[0-9a-f]+)(\/.*)$/.exec(rest) ?? []
    const grant = this.#valid(name)
    if (!grant || path === undefined)
      return {
        refused:
          'Go modules are served only to an install of a repository whose sandbox profile has a Go toolchain (no grant in this address)',
      }
    const asked = goRequest(path)
    if (asked.refused) return asked
    if (asked.module !== null && !grant.go.has(goRoot(asked.module)))
      return {
        refused: `Go module ${asked.module.slice(0, 120)} is not in a go.mod or go.sum of the base commit: an install reads only the modules the repository already names`,
      }
    return { path }
  }
}
