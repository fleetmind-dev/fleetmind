import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { envName, loadConfig } from '../src/index.js'

const Schema = z.strictObject({
  server: z
    .strictObject({
      publicUrl: z.string().default('http://localhost'),
      port: z.number().int().default(80),
      debug: z.boolean().default(false),
      tags: z.array(z.string()).default([]),
    })
    .prefault({}),
})

const file = (content: string): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'fm-config-')), 'config.yaml')
  writeFileSync(path, content)
  return path
}

describe('loadConfig', () => {
  it('uses defaults when there is no file', () => {
    expect(loadConfig(Schema, { file: '/nonexistent/config.yaml', env: {} })).toEqual({
      server: { publicUrl: 'http://localhost', port: 80, debug: false, tags: [] },
    })
  })

  it('reads the file and lets the environment win, with types coerced', () => {
    const config = loadConfig(Schema, {
      file: file('server:\n  port: 8080\n  publicUrl: "https://file.example"\n'),
      env: {
        FLEETMIND_SERVER_PUBLIC_URL: 'https://env.example',
        FLEETMIND_SERVER_DEBUG: 'true',
        FLEETMIND_SERVER_TAGS: 'a, b',
        UNRELATED: 'x',
      },
    })
    expect(config.server).toEqual({
      publicUrl: 'https://env.example',
      port: 8080,
      debug: true,
      tags: ['a', 'b'],
    })
  })

  it('rejects unknown keys, wrong types and bad overrides', () => {
    expect(() => loadConfig(Schema, { file: file('server:\n  prot: 1\n'), env: {} })).toThrow()
    expect(() => loadConfig(Schema, { file: file('- a\n- b\n'), env: {} })).toThrow(/mapping/)
    expect(() => loadConfig(Schema, { env: { FLEETMIND_SERVER_PORT: 'abc' } })).toThrow()
    expect(() => loadConfig(Schema, { env: { FLEETMIND_SERVER_DEBUG: 'maybe' } })).toThrow()
  })

  it('sets an optional key with no default, and a union by its keys, from the environment', () => {
    const Optional = z.strictObject({
      web: z
        .strictObject({ publicUrl: z.url().optional(), minMB: z.number().optional() })
        .prefault({}),
      target: z
        .discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('path'), path: z.string() }),
          z.strictObject({
            kind: z.literal('s3'),
            bucket: z.string(),
            on: z.boolean().default(true),
          }),
        ])
        .optional(),
    })
    const config = loadConfig(Optional, {
      env: {
        FLEETMIND_WEB_PUBLIC_URL: 'https://example.com',
        FLEETMIND_WEB_MIN_MB: '2048',
        FLEETMIND_TARGET_KIND: 's3',
        FLEETMIND_TARGET_BUCKET: 'backups',
        FLEETMIND_TARGET_ON: 'no',
      },
    })
    expect(config).toEqual({
      web: { publicUrl: 'https://example.com', minMB: 2048 },
      target: { kind: 's3', bucket: 'backups', on: false },
    })
  })

  it('lets the environment fix a bad file value, and names the variable of a bad override', () => {
    const path = file('server:\n  port: nope\n')
    expect(
      loadConfig(Schema, { file: path, env: { FLEETMIND_SERVER_PORT: '81' } }).server.port,
    ).toBe(81)
    expect(() => loadConfig(Schema, { env: { FLEETMIND_SERVER_PORT: 'abc' } })).toThrow(
      /FLEETMIND_SERVER_PORT[\s\S]*server\.port/,
    )
  })

  it('names environment variables from the key path', () => {
    expect(envName('FLEETMIND', ['conductor', 'publicUrl'])).toBe('FLEETMIND_CONDUCTOR_PUBLIC_URL')
    expect(envName('X', ['placement', 'defaultMinFreeMemMB'])).toBe(
      'X_PLACEMENT_DEFAULT_MIN_FREE_MEM_MB',
    )
  })
})
