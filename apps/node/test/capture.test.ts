import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openInside } from '../src/artifacts.js'

/** A worker owns its out/ directory; links it plants there must never reach the node's files. */
describe('artifact capture stays inside the output directory', () => {
  const setup = () => {
    const base = mkdtempSync(join(tmpdir(), 'capture-'))
    const outside = join(base, 'node-state')
    mkdirSync(outside)
    writeFileSync(join(outside, 'key'), 'private')
    return { base, outside }
  }

  it('opens a regular file in out/, including one in a subdirectory', () => {
    const { base } = setup()
    const out = join(base, 'out')
    mkdirSync(join(out, 'sub'), { recursive: true })
    writeFileSync(join(out, 'sub', 'report.md'), 'hello')
    const fd = openInside(out, 'sub/report.md')
    expect(fd).toBeTypeOf('number')
    expect(readFileSync(fd as number, 'utf8')).toBe('hello')
    closeSync(fd as number)
  })

  it('refuses when out/ itself is a link to another directory', () => {
    const { base, outside } = setup()
    const out = join(base, 'out')
    symlinkSync(outside, out)
    expect(openInside(out, 'key')).toBeUndefined()
  })

  it('refuses a subdirectory swapped for a link, and a linked file', () => {
    const { base, outside } = setup()
    const out = join(base, 'out')
    mkdirSync(out)
    symlinkSync(outside, join(out, 'sub'))
    symlinkSync(join(outside, 'key'), join(out, 'key'))
    expect(openInside(out, 'sub/key')).toBeUndefined()
    expect(openInside(out, 'key')).toBeUndefined()
    expect(openInside(out, '../node-state/key')).toBeUndefined()
  })
})
