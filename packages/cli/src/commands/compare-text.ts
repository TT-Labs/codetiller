import type { compareRuns } from '@codetiller/core'

type Comparison = ReturnType<typeof compareRuns>

/** `tiller compare` as text: the table of all paired tasks, then of the ones solvable from the issue. */
export function renderComparison(r: {
  /** the two benchmarks as the command named them */
  a: string
  b: string
  split: string
  ids: { a: string; b: string }
  all: Comparison
  /** without the tasks labelled underspecified; null = none of the paired tasks is */
  sub: Comparison | null
}): string {
  const { a, b, split, all, sub } = r
  const out: string[] = []
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`
  const pp = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`
  const usd = (x: number | null) => (x === null ? '—' : `$${x.toFixed(3)}`)
  const num = (x: number) =>
    Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(3)
  const signed = (x: number) => `${x >= 0 ? '+' : ''}${num(x)}`
  const width = Math.max(14, a.length + 2, b.length + 2)
  const col = (s: string, w = width) => s.padEnd(w)
  // a delta counts when it holds across tasks (CI excludes 0) and exceeds what a rerun moves
  const real = (d: { mean: number; lo: number; hi: number }, noise: number | null) =>
    (d.lo > 0 || d.hi < 0) && noise !== null && Math.abs(d.mean) > noise

  const print = (c: Comparison, withMetrics: boolean) => {
    out.push(`${col('', 18)}${col(a)}${col(b)}${col('Δ (95% CI over tasks)', 30)}rerun noise`)
    out.push(
      `${col('success', 18)}${col(pct(c.a.successRate))}${col(pct(c.b.successRate))}${col(`${pp(c.delta.mean)} pp (${pp(c.delta.lo)}, ${pp(c.delta.hi)})`, 30)}${c.noise === null ? 'n/a' : `±${(c.noise * 100).toFixed(1)} pp`}${real(c.delta, c.noise) ? '  *' : ''}`,
    )
    out.push(
      `${col('cost/success', 18)}${col(usd(c.a.costPerSuccess))}${col(usd(c.b.costPerSuccess))}${c.costPerSuccessDelta === null ? '—' : `${c.costPerSuccessDelta >= 0 ? '+' : ''}${(c.costPerSuccessDelta * 100).toFixed(0)}%`}`,
    )
    out.push(
      `${col('median dur.', 18)}${col(`${c.a.medianDuration.toFixed(0)}s`)}${col(`${c.b.medianDuration.toFixed(0)}s`)}`,
    )
    out.push(`${col('runs', 18)}${col(String(c.a.runs))}${col(String(c.b.runs))}`)
    if (!withMetrics) return
    out.push(
      `\n${col('per run', 18)}${col(a)}${col(b)}${col('Δ (95% CI over tasks)', 30)}rerun noise`,
    )
    for (const m of c.metrics) {
      out.push(
        `${col(m.name, 18)}${col(num(m.a))}${col(num(m.b))}${col(`${signed(m.delta.mean)} (${signed(m.delta.lo)}, ${signed(m.delta.hi)})`, 30)}${m.noise === null ? 'n/a' : `±${num(m.noise)}`}${real(m.delta, m.noise) ? '  *' : ''}`,
      )
    }
  }

  out.push(`split ${split} · ${all.tasks} paired tasks · ${r.ids.a} vs ${r.ids.b}\n`)
  print(all, true)
  if (sub) {
    out.push(
      `\nsolvable from the issue · ${sub.tasks} tasks (${all.tasks - sub.tasks} labelled underspecified left out)\n`,
    )
    print(sub, false)
  }
  out.push('\n* = holds across tasks (CI excludes 0) and exceeds rerun noise')
  out.push(`tasks improved   ${all.flips.failToSuccess} · worse ${all.flips.successToFail}`)
  out.push(
    `recommendation   ${all.recommendation === 'PROMOTE' ? `PROMOTE ${b}` : `KEEP ${a} (don't promote ${b})`}`,
  )
  out.push(`                 ${all.reason}`)
  return out.join('\n')
}
