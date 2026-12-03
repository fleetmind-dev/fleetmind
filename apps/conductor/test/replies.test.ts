import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPLIES, r } from '../src/replies.js'

const SRC = join(import.meta.dirname, '..', 'src')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'ui' ? [] : sources(path)
    return name.endsWith('.ts') && name !== 'replies.ts' ? [path] : []
  })
}

/** Every `r('id', { ... })` call in the conductor sources, with the names of the values it passes. */
function calls(): { id: string; keys: string[] | undefined; file: string }[] {
  const found: { id: string; keys: string[] | undefined; file: string }[] = []
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/(?<![\w.])r\(\s*'([\w.]+)'(\s*,\s*\{)?/g)) {
      let keys: string[] | undefined
      if (match[2]) {
        // Walk to the closing brace of the values object and take the top-level keys.
        let depth = 1
        let index = (match.index ?? 0) + match[0].length
        let start = index
        keys = []
        for (; depth > 0; index++) {
          const char = text[index]
          if ('{[('.includes(char as string)) depth++
          else if (')]}'.includes(char as string)) depth--
          if ((char === ',' && depth === 1) || depth === 0) {
            const key = /^\s*(\w+)/.exec(text.slice(start, index))?.[1]
            if (key) keys.push(key)
            start = index + 1
          }
        }
      }
      found.push({ id: match[1] as string, keys, file })
    }
  }
  return found
}

/** Texts that contain braces which are not placeholders. */
const LITERAL_BRACES = new Set(['command.help', 'connection.needsName'])

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string)

describe('reply catalogue', () => {
  const used = calls()

  it('finds the calls', () => {
    expect(used.length).toBeGreaterThan(100)
  })

  it('has every id the sources use', () => {
    const unknown = used.filter((call) => !(call.id in REPLIES)).map((call) => call.id)
    expect(unknown).toEqual([])
  })

  it('is used: no entry sits unused', () => {
    const ids = new Set(used.map((call) => call.id))
    expect(Object.keys(REPLIES).filter((id) => !ids.has(id))).toEqual([])
  })

  it('fills every placeholder at every call', () => {
    for (const call of used) {
      const text = REPLIES[call.id as keyof typeof REPLIES]
      const wanted = LITERAL_BRACES.has(call.id) ? [] : placeholders(text)
      const given = call.keys ?? []
      expect(given, `${call.id} in ${call.file}`).toEqual(expect.arrayContaining(wanted))
      const values = Object.fromEntries(given.map((key) => [key, 'x']))
      expect(r(call.id as keyof typeof REPLIES, values), call.id).not.toMatch(
        LITERAL_BRACES.has(call.id) ? /^$/ : /\{\w+\}/,
      )
    }
  })

  it('fills a placeholder with the value and leaves an unknown one as written', () => {
    expect(r('command.unknown', { head: 'zap' })).toBe(
      'Unknown command "zap". Send help for the list.',
    )
    expect(r('command.unknown')).toContain('{head}')
  })
})
