// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { DIFF_LINE, Diff } from './Diff'

afterEach(cleanup)

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
diff --git a/README.md b/README.md
@@ -1 +1 @@
-old
+new
`

it('counts files and lines, and keeps every line of the patch as text', () => {
  const { container } = render(<Diff text={PATCH} />)
  expect(screen.getByText('2 files changed')).toBeTruthy()
  expect(screen.getByText('+3')).toBeTruthy()
  expect(screen.getByText('−2')).toBeTruthy()
  // one <pre>: copying it gives the patch back
  expect(container.querySelector('pre')?.textContent).toBe(PATCH)
})

it('colours a line by what it is; file headers are not additions or removals', () => {
  const { container } = render(<Diff text={PATCH} />)
  const lines = [...container.querySelectorAll('code > span')]
  const classOf = (text: string) =>
    lines.find((l) => l.textContent === `${text}\n`)?.className ?? ''
  expect(classOf('+const b = 3')).toContain(DIFF_LINE.add)
  expect(classOf('-const b = 2')).toContain(DIFF_LINE.del)
  expect(classOf('@@ -1,3 +1,4 @@')).toContain(DIFF_LINE.hunk)
  expect(classOf('+++ b/src/a.ts')).not.toContain(DIFF_LINE.add)
  expect(classOf('--- a/src/a.ts')).not.toContain(DIFF_LINE.del)
})

it('says so when there is nothing to show', () => {
  render(<Diff text={'  \n'} />)
  expect(screen.getByText('Empty diff')).toBeTruthy()
})
