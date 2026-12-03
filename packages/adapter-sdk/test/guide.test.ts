import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const types = read('../src/types.ts')
const guide = read('../../../docs/ADAPTERS.md')

/** Member names declared in `interface <name> { ... }` of a TypeScript source. */
function members(source: string, name: string): string[] {
  const body = source.match(new RegExp(`interface ${name} \\{([\\s\\S]*?)\\n\\}`))?.[1]
  if (!body) throw new Error(`interface ${name} not found`)
  return [...body.matchAll(/^ {2}(\w+)\??[:(]/gm)].map((m) => m[1] as string)
}

// The adapter guide copies these interfaces for outside authors; it must not fall behind.
describe('docs/ADAPTERS.md', () => {
  for (const name of ['ProviderAdapter', 'AdapterCapabilities', 'StartSpec']) {
    it(`lists every member of ${name}`, () => {
      const documented = members(guide, name)
      expect(documented.length).toBeGreaterThan(0)
      expect(documented.sort()).toEqual(members(types, name).sort())
    })
  }
})
