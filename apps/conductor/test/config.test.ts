import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConductorConfig } from '../src/config.js'

const example = fileURLToPath(new URL('../../../config.example.yaml', import.meta.url))

describe('conductor config', () => {
  it('loads config.example.yaml (acceptance 21)', () => {
    const config = loadConductorConfig(example, {})
    expect(config.conductor.publicUrl).toBe('https://fleetmind.example.com')
    expect(config.approvals.mode).toBe('off')
    expect(config.accounts.allowVaultToken).toBe(false)
    expect(config.vault.provider).toBe('file')
  })

  it('applies FLEETMIND_* overrides on top of the file', () => {
    const config = loadConductorConfig(example, {
      FLEETMIND_APPROVALS_MODE: 'chat',
      FLEETMIND_CONDUCTOR_LISTEN: '127.0.0.1:9000',
      FLEETMIND_CHAT_TELEGRAM_ENABLED: 'false',
    })
    expect(config.approvals.mode).toBe('chat')
    expect(config.conductor.listen).toBe('127.0.0.1:9000')
    expect(config.chat.telegram.enabled).toBe(false)
  })

  it('refuses invalid values with a clear error', () => {
    expect(() => loadConductorConfig(example, { FLEETMIND_APPROVALS_MODE: 'maybe' })).toThrow()
    expect(() => loadConductorConfig(example, { FLEETMIND_WEB_BIND: 'nonsense' })).toThrow(
      /host:port/,
    )
  })

  it('works with no file at all', () => {
    expect(loadConductorConfig('/nonexistent.yaml', {}).chat.telegram.enabled).toBe(false)
  })
})
