/**
 * The JSON of a report an agent wrote, once it is seen to be that report: an object that has at
 * least one of the report's lists. The stored schemas default a missing list to empty, which is
 * right for a record read back and wrong for an answer: `{}`, or an example block that came after
 * the report, would read as "nothing found".
 */
export function reportObject(raw: string, lists: string[], what: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw)
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${what} is not a JSON object`)
  const object = value as Record<string, unknown>
  if (!lists.some((key) => Array.isArray(object[key])))
    throw new Error(`${what} has none of its lists (${lists.join(', ')})`)
  return object
}
