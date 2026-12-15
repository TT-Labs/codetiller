import type { TestCase } from './vitest.js'

interface GoEvent {
  Action?: string
  Package?: string
  Test?: string
  Output?: string
  /** `build-output` events (Go 1.24+) name the package being built here */
  ImportPath?: string
  /** on a package's `fail`: the ImportPath whose build failed */
  FailedBuild?: string
}

/**
 * Parse `go test -json`; ids are '<package> > <Test/subtest>'. Each package also yields a
 * '<package> > (package)' case, so a package that no longer compiles (no test events at all)
 * shows up as a failure instead of silently dropping its tests; its message then holds the
 * compiler's output, when the report has it (Go 1.24+; older versions print it to stderr).
 */
export function parseGoTestJson(output: string): TestCase[] {
  const cases: TestCase[] = []
  const out = new Map<string, string>()
  const build = new Map<string, string>()
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue
    let ev: GoEvent
    try {
      ev = JSON.parse(line) as GoEvent
    } catch {
      continue
    }
    if (ev.Action === 'build-output' && ev.ImportPath) {
      const prev = build.get(ev.ImportPath) ?? ''
      if (prev.length < 2000) build.set(ev.ImportPath, prev + (ev.Output ?? ''))
    }
    if (!ev.Package) continue
    const id = `${ev.Package} > ${ev.Test ?? '(package)'}`
    if (ev.Action === 'output') {
      const prev = out.get(id) ?? ''
      if (prev.length < 2000) out.set(id, prev + (ev.Output ?? ''))
    } else if (ev.Action === 'pass') {
      cases.push({ id, passed: true })
    } else if (ev.Action === 'fail') {
      const built = ev.FailedBuild ? (build.get(ev.FailedBuild) ?? '') : ''
      const message = built + (out.get(id) ?? '')
      cases.push({ id, passed: false, message: message ? message.slice(0, 2000) : undefined })
    }
  }
  return cases
}
