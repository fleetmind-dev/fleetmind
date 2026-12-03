import { describe, expect, it } from 'vitest'
import { createLogger, Redactor } from '../src/index.js'

describe('Redactor', () => {
  it('masks exact values, longest first', () => {
    const redactor = new Redactor()
    redactor.add('s3cr3t')
    redactor.add('s3cr3t-and-more')
    expect(redactor.redact('a s3cr3t-and-more b s3cr3t c')).toBe('a [redacted] b [redacted] c')
    expect(redactor.matches('xx s3cr3t')).toBe(true)
    expect(redactor.matches('nothing here')).toBe(false)
  })

  it('ignores empty and very short values', () => {
    const redactor = new Redactor()
    redactor.add('')
    redactor.add(undefined)
    redactor.add('abc')
    expect(redactor.size).toBe(0)
    expect(redactor.redact('abc')).toBe('abc')
  })

  it('masks a value also without its surrounding whitespace', () => {
    const redactor = new Redactor()
    redactor.add('tok_canary_42\n')
    redactor.add('  ab  ')
    expect(redactor.redact('Bearer tok_canary_42 sent')).toBe('Bearer [redacted] sent')
    expect(redactor.redact('ab ab')).toBe('ab ab')
  })

  it('walks nested values and keys', () => {
    const redactor = new Redactor()
    redactor.add('tok_canary')
    const input = { a: ['x tok_canary'], b: { tok_canary: 1, c: 'tok_canary' }, n: 5, z: null }
    expect(redactor.redactDeep(input)).toEqual({
      a: ['x [redacted]'],
      b: { '[redacted]': 1, c: '[redacted]' },
      n: 5,
      z: null,
    })
  })
})

describe('createLogger', () => {
  it('writes JSON lines at or above the level', () => {
    const lines: string[] = []
    const log = createLogger({ level: 'info', write: (line) => lines.push(line) })
    log.debug('hidden')
    log.info('shown', { node: 'a' })
    log.child({ worker: 'w1' }).error('failed', { err: new Error('boom') })
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 'info', msg: 'shown', node: 'a' })
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      level: 'error',
      worker: 'w1',
      err: { message: 'boom' },
    })
  })

  it('never writes a registered secret, even one that needs JSON escaping', () => {
    const lines: string[] = []
    const redactor = new Redactor()
    const secret = 'p"ss\\word-canary'
    redactor.add(secret)
    const log = createLogger({ redactor, write: (line) => lines.push(line) })
    log.info(`value ${secret}`, { nested: { token: secret }, err: new Error(`bad ${secret}`) })
    expect(lines.join('\n')).not.toContain('word-canary')
    expect(lines.join('\n')).toContain('[redacted]')
  })
})
