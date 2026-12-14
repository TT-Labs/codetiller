import type Database from 'better-sqlite3'
import type { z } from 'zod'

/**
 * The few ways the stores talk to SQLite, typed once: the row type is named at the call and
 * nowhere cast. Statements are prepared once per SQL text. `now` is the clock every stored
 * timestamp comes from (a test may set it).
 */
export class Db {
  private readonly statements = new Map<string, Database.Statement>()

  constructor(
    readonly raw: Database.Database,
    readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private statement(sql: string) {
    let s = this.statements.get(sql)
    if (!s) {
      s = this.raw.prepare(sql)
      this.statements.set(sql, s)
    }
    return s
  }

  /** the first row, or undefined */
  one<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined
  }

  all<T>(sql: string, ...params: unknown[]): T[] {
    return this.statement(sql).all(...params) as T[]
  }

  /** runs a write; returns the number of rows it changed */
  run(sql: string, ...params: unknown[]): number {
    return this.statement(sql).run(...params).changes
  }
}

/** What a stored value could not be read as: told once per kind of value, not once per row. */
const told = new Set<string>()
let warn: (message: string) => void = (m) => console.warn(m)

/** Where the notes about unreadable stored values go (tests collect them). */
export function onUnreadable(to: (message: string) => void) {
  const before = warn
  warn = to
  told.clear()
  return () => {
    warn = before
  }
}

/**
 * A JSON column, checked against the shape this build reads. null stays null. A value that is
 * not JSON, or not of that shape (a row written by an older build, a file edited by hand), is
 * read as absent and said once: one bad row must not take a page or a run down with it.
 * `what` names the value for that note, e.g. `review report`.
 */
export function fromJson<T>(text: string | null, schema: z.ZodType<T>, what: string): T | null {
  if (text === null || text === '') return null
  let why: string
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    if (parsed.success) return parsed.data
    why = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(value)'}: ${i.message}`)
      .join('; ')
  } catch (e) {
    why = (e as Error).message
  }
  if (!told.has(what)) {
    told.add(what)
    warn(
      `tiller.db: a stored ${what} cannot be read and is treated as absent (${why.slice(0, 300)})`,
    )
  }
  return null
}

export const toJson = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value)
