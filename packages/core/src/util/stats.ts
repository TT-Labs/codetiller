/** Statistics shared by the evals and the factory's own comparisons (`tiller task followups`). */

/** Deterministic PRNG (mulberry32) so splits and bootstrap CIs are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Paired bootstrap CI over per-task success deltas. */
export function pairedBootstrapCI(
  deltas: number[],
  iterations = 10_000,
  alpha = 0.05,
  rand: () => number = Math.random,
): { mean: number; lo: number; hi: number } {
  const n = deltas.length
  if (n === 0) return { mean: 0, lo: 0, hi: 0 }
  const mean = deltas.reduce((a, b) => a + b, 0) / n
  const means: number[] = []
  for (let i = 0; i < iterations; i++) {
    let s = 0
    for (let j = 0; j < n; j++) s += deltas[Math.floor(rand() * n)] ?? 0
    means.push(s / n)
  }
  means.sort((a, b) => a - b)
  const at = (q: number) => means[Math.min(iterations - 1, Math.floor(q * iterations))] ?? mean
  return { mean, lo: at(alpha / 2), hi: at(1 - alpha / 2) }
}
