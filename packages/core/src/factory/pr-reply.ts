import type { FactoryBase } from './base.js'
import type { WorkItem } from './model.js'

/**
 * Tell the PR what a run did. A failed comment is a timeline note, never a failed run. True =
 * the comment was posted.
 */
export async function replyOnPr(
  base: FactoryBase,
  item: WorkItem,
  number: number,
  body: string,
  runId: string | undefined,
): Promise<boolean> {
  const { forge } = base.deps
  if (!forge) return false
  try {
    await forge.comment(item.repo, number, body)
    return true
  } catch (e) {
    const message = `PR comment failed: ${(e as Error).message.slice(0, 300)}`
    base.items.event(item.id, 'factory', 'pr', message, { runId })
    return false
  }
}
