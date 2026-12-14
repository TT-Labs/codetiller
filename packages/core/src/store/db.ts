import type Database from 'better-sqlite3'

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

/** A JSON column: null stays null. */
export const fromJson = <T>(text: string | null): T | null =>
  text ? (JSON.parse(text) as T) : null
export const toJson = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value)
