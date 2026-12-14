import { defineConfig } from 'vitest/config'

// `source` condition: workspace packages resolve to src/, not a stale dist/
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    // node by default; a dashboard test that needs a DOM says so itself (`@vitest-environment jsdom`)
    include: ['packages/*/src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.{ts,tsx}', 'packages/core/src/store/schema.ts'],
      reporter: ['text-summary', 'html'],
      reportsDirectory: 'coverage',
    },
  },
})
