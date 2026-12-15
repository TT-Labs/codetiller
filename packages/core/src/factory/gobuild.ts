/*
 * Why a Go package did not build against the base code. A test the change added that calls a
 * function the change also added cannot compile there; that is expected, and told apart in the
 * log from any other build error. Either way the test was not seen failing: `could_not_run`.
 */

/** One compiler error: `pkg/a_test.go:7:9: undefined: Total`. */
export interface GoBuildError {
  file: string
  message: string
  /** the symbol the compiler did not find, for `undefined: X` and `x.X undefined (…)` */
  symbol?: string
}

const ERROR_LINE = /^\s*(\S+\.go):\d+(?::\d+)?:\s+(.+)$/gm
const UNDEFINED = /^undefined: (?:\w+\.)?(\w+)$/
const NO_MEMBER = /^\S+\.(\w+) undefined \(type .+ has no (?:field or )?method \w+.*\)$/

/** The compiler errors in a build's output (stderr, or `go test -json` build output). */
export function goBuildErrors(output: string): GoBuildError[] {
  const seen = new Set<string>()
  const errors: GoBuildError[] = []
  for (const m of output.matchAll(ERROR_LINE)) {
    const file = (m[1] ?? '').replace(/^\.\//, '')
    const message = (m[2] ?? '').trim()
    const key = `${file}: ${message}`
    if (seen.has(key)) continue
    seen.add(key)
    const symbol = UNDEFINED.exec(message)?.[1] ?? NO_MEMBER.exec(message)?.[1]
    errors.push({ file, message, ...(symbol ? { symbol } : {}) })
  }
  return errors
}

/**
 * Does Go `source` declare `name` at package level or as a method: `func X`, `func (r T) X`,
 * `type X`, `var X`, `const X`, or a member of a `var (…)` / `const (…)` / `type (…)` group.
 */
export function declares(source: string, name: string): boolean {
  // a Go identifier: nothing in it to escape for a pattern
  if (!/^\w+$/.test(name)) return false
  const n = name
  if (new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*[[(]`, 'm').test(source)) return true
  if (new RegExp(`^(?:type|var|const)\\s+(?:\\w+\\s*,\\s*)*${n}\\b`, 'm').test(source)) return true
  for (const group of source.matchAll(/^(?:type|var|const)\s*\(\n([\s\S]*?)^\)/gm))
    if (new RegExp(`^\\s+(?:\\w+\\s*,\\s*)*${n}\\b`, 'm').test(group[1] ?? '')) return true
  return false
}

/**
 * Log lines for the build errors of a Go run against the base code. `added` = the Go sources the
 * change added or changed, outside its tests, as they are at the change's commit.
 */
export function goBuildNotes(output: string, added: string[]): string[] {
  return goBuildErrors(output).map((e) => {
    const where = `${e.file}: ${e.message}`
    return e.symbol && added.some((src) => declares(src, e.symbol as string))
      ? `build at the base: ${where} (${e.symbol} is added by the change)`
      : `build at the base: ${where} (not a symbol the change adds)`
  })
}
