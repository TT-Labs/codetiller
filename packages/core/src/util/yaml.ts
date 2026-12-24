import { type Document, isCollection, isScalar, parseAllDocuments, visit } from 'yaml'

/** the most aliases a file may hold: resolving one walks the file up to it */
const ALIASES_MAX = 1000
/** the most maps and lists inside one another: written out again, each level indents what is in it */
const DEPTH_MAX = 100

/**
 * The YAML documents of a file somebody else wrote (an agent's commit), in a time that grows with
 * its size. The parser's own search for a key given twice compares every key of a map with every
 * other: a file of 1 MB held the process for more than a minute. It is off, and looked for here.
 * Throws on what does not parse and on a key given twice, as the parser does. Also on what no real
 * file has and a small one could hold the process with: a map or a list as a key (made a string at
 * every level it is in), more than a thousand aliases, more than a hundred levels.
 */
export function yamlDocuments(text: string): Document[] {
  const docs = parseAllDocuments(text, { uniqueKeys: false, prettyErrors: false })
  // (an empty file is an empty list with a mark on it)
  let aliases = 0
  // a level is a node, and in a map its pair as well
  const nested = (path: readonly unknown[]) => {
    if (path.filter((p) => isCollection(p)).length >= DEPTH_MAX) throw new Error('nested too deep')
  }
  return [...docs].map((doc) => {
    if (doc.errors[0]) throw doc.errors[0]
    visit(doc, {
      Alias() {
        if (++aliases > ALIASES_MAX) throw new Error('too many YAML aliases')
      },
      Seq(_key, _seq, path) {
        nested(path)
      },
      Map(_key, map, path) {
        nested(path)
        const seen = new Set<unknown>()
        for (const { key } of map.items) {
          if (!isScalar(key)) throw new Error('a key is not a plain value')
          if (seen.has(key.value)) throw new Error('a key is there twice')
          seen.add(key.value)
        }
      },
    })
    return doc as Document
  })
}

/** The value of a file of one YAML document; null for an empty one. Throws as {@link yamlDocuments}. */
export function parseYaml(text: string): unknown {
  const docs = yamlDocuments(text)
  if (docs.length > 1) throw new Error('more than one YAML document')
  return docs[0]?.toJS() ?? null
}
