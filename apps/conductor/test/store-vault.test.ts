import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, Redactor } from '@fleetmind/core'
import { NodePolicy } from '@fleetmind/protocol'
import { describe, expect, it } from 'vitest'
import { Config } from '../src/config.js'
import { Policies, policyTemplate } from '../src/policies.js'
import { CommandSecrets, EnvSecrets, FileSecrets } from '../src/secrets.js'
import { Store } from '../src/store.js'
import { FileVault, resolveMasterKey } from '../src/vault.js'

const temp = () => mkdtempSync(join(tmpdir(), 'fleetmind-store-'))

describe('Store', () => {
  it('applies migrations once and reopens cleanly', () => {
    const path = join(temp(), 'db.sqlite')
    const first = new Store(path)
    first.kvSet('a', '1')
    first.kvSet('a', '2')
    first.close()
    const second = new Store(path)
    expect(second.kvGet('a')).toBe('2')
    expect(second.kvGet('missing')).toBeUndefined()
    second.close()
  })

  it('chains the audit log and detects a changed or deleted row', () => {
    const store = new Store(':memory:')
    for (const n of [1, 2, 3, 4]) store.audit('test', 'thing.happened', `t${n}`, { n })
    expect(store.verifyAudit()).toEqual({ ok: true, rows: 4 })
    expect(store.auditRows({ limit: 2 }).map((row) => row.target)).toEqual(['t4', 't3'])

    store.db.prepare('UPDATE audit SET detail_json = \'{"n":99}\' WHERE id = 2').run()
    expect(store.verifyAudit()).toEqual({ ok: false, brokenAt: 2 })
    store.db.prepare('UPDATE audit SET detail_json = \'{"n":2}\' WHERE id = 2').run()
    expect(store.verifyAudit()).toMatchObject({ ok: true })

    store.db.prepare('DELETE FROM audit WHERE id = 3').run()
    expect(store.verifyAudit()).toEqual({ ok: false, brokenAt: 4 })
  })

  it('never writes a registered secret to the audit log', () => {
    const redactor = new Redactor()
    redactor.add('canary-secret-value')
    const store = new Store(':memory:', { redactor })
    store.audit('test', 'secret.used', null, { note: 'value canary-secret-value here' })
    expect(store.auditRows()[0]?.detail_json).toBe('{"note":"value [redacted] here"}')
  })

  it('hands out instruction counters that only move forward', () => {
    let now = 1_000_000
    const store = new Store(':memory:', { now: () => now })
    store.addNode({ id: 'node_a', label: 'a', pubkey: 'p', boxPubkey: 'b' })
    const first = store.reserveInstruction('node_a')
    const second = store.reserveInstruction('node_a')
    expect(second).toBe(first + 1)
    now += 5000
    expect(store.reserveInstruction('node_a')).toBeGreaterThan(second + 1000)
    // A clock that jumps back cannot make a counter repeat.
    now -= 60_000
    const afterJump = store.reserveInstruction('node_a')
    expect(store.reserveInstruction('node_a')).toBe(afterJump + 1)
    expect(() => store.reserveInstruction('nope')).toThrow(/unknown node/)
  })
})

describe('Policies', () => {
  it('versions and signs every change, and treats a tampered row as no policy', () => {
    const store = new Store(':memory:')
    const policies = new Policies(store, generateKeyPair('ed25519'))
    store.addNode({ id: 'node_a', label: 'work-pc', pubkey: 'p', boxPubkey: 'b' })
    expect(policies.active('node_a')).toBeNull()

    policies.set('node_a', policyTemplate('deny-all', 'work-pc'), 'conductor')
    const second = policies.set(
      'node_a',
      policyTemplate('single-account', 'work-pc', ['work-account']),
      'operator',
    )
    expect(second).toMatchObject({ version: 2, policy: { allowedAccounts: ['work-account'] } })
    expect(policies.active('node_a')?.version).toBe(2)
    expect(store.policyVersions('node_a').map((row) => [row.version, row.active])).toEqual([
      [2, 1],
      [1, 0],
    ])

    // Someone edits the row directly to allow another account.
    const widened = JSON.stringify(
      NodePolicy.parse({ node: 'work-pc', allowedAccounts: ['personal-account'] }),
    )
    store.db.prepare('UPDATE node_policies SET body_json = ? WHERE active = 1').run(widened)
    expect(policies.active('node_a')).toBeNull()
    expect(store.auditRows({ action: 'policy.signature_invalid' })).toHaveLength(1)
  })

  it('offers the three enrolment templates', () => {
    expect(policyTemplate('deny-all', 'n')).toEqual(NodePolicy.parse({ node: 'n' }))
    expect(policyTemplate('personal', 'n', ['personal-account'])).toMatchObject({
      allowedAccounts: ['personal-account'],
      residency: { credentialsLeaveNode: true },
      context: { read: ['personal'] },
    })
    expect(policyTemplate('single-account', 'n', ['work-account']).master).toMatchObject({
      spawnWorkers: true,
      permissionTierMax: 'strict',
    })
    expect(() => policyTemplate('single-account', 'n', [])).toThrow(/exactly one/)
  })
})

describe('vault', () => {
  it('encrypts entries and binds each value to its name', () => {
    const dir = temp()
    const key = randomBytes(32)
    const vault = new FileVault(join(dir, 'vault.json'), key)
    vault.set('TOKEN', 'canary-token-value')
    vault.set('OTHER', 'second')
    expect(statSync(join(dir, 'vault.json')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(dir, 'vault.json'), 'utf8')).not.toContain('canary-token-value')

    const reopened = new FileVault(join(dir, 'vault.json'), key)
    expect(reopened.get('TOKEN')).toBe('canary-token-value')
    expect(reopened.list()).toEqual(['OTHER', 'TOKEN'])
    expect(reopened.get('missing')).toBeUndefined()
    expect(() => new FileVault(join(dir, 'vault.json'), randomBytes(32)).get('TOKEN')).toThrow(
      /wrong master key/,
    )

    // Swapping two ciphertexts in the file is detected.
    const file = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8'))
    file.entries.TOKEN = file.entries.OTHER
    writeFileSync(join(dir, 'vault.json'), JSON.stringify(file))
    expect(() => new FileVault(join(dir, 'vault.json'), key).get('TOKEN')).toThrow(
      /cannot be decrypted/,
    )

    expect(reopened.delete('OTHER')).toBe(true)
    expect(reopened.delete('OTHER')).toBe(false)
  })

  it('takes the master key from env, a command or a file, and creates one when none is set', () => {
    const dir = temp()
    const key = randomBytes(32).toString('base64')
    const config = (vault: Record<string, unknown> = {}) =>
      Config.parse({ conductor: { dataDir: dir }, vault })

    expect(resolveMasterKey(config(), { FLEETMIND_VAULT_KEY: key }).toString('base64')).toBe(key)
    expect(
      resolveMasterKey(config({ masterKeyCommand: `echo ${key}` }), {}).toString('base64'),
    ).toBe(key)
    expect(() => resolveMasterKey(config(), { FLEETMIND_VAULT_KEY: 'c2hvcnQ=' })).toThrow(
      /32 bytes/,
    )
    expect(() => resolveMasterKey(config({ masterKeyFile: join(dir, 'absent.key') }), {})).toThrow(
      /does not exist/,
    )

    const created = resolveMasterKey(config(), {})
    expect(created).toHaveLength(32)
    expect(statSync(join(dir, 'vault.key')).mode & 0o777).toBe(0o600)
    expect(resolveMasterKey(config(), {}).equals(created)).toBe(true)
  })
})

describe('secret providers', () => {
  it('reads from the vault file, the environment or a command', async () => {
    const dir = temp()
    const vault = new FileVault(join(dir, 'vault.json'), randomBytes(32))
    const file = new FileSecrets(vault)
    file.set('GH_TOKEN', 'from-the-file')
    vault.set('_internal/identity', 'not a secret for workers')
    expect(await file.get('GH_TOKEN')).toBe('from-the-file')
    expect(await file.list()).toEqual(['GH_TOKEN'])
    expect(() => file.set('bad name', 'x')).toThrow(/invalid secret name/)
    expect(file.delete('GH_TOKEN')).toBe(true)
    expect(await file.get('GH_TOKEN')).toBeUndefined()

    const env = new EnvSecrets(
      { FM_SECRET_NPM: 'from-env', FM_SECRET_EMPTY: '', OTHER: 'x' },
      'FM_SECRET_',
    )
    expect(await env.get('NPM')).toBe('from-env')
    expect(await env.get('MISSING')).toBeUndefined()
    expect(await env.list()).toEqual(['NPM'])

    // The name is an argument of the command, never part of its text.
    const command = new CommandSecrets('printf "value-of-%s"', 'printf "A\\nB\\n"')
    expect(await command.get('DEPLOY_KEY')).toBe('value-of-DEPLOY_KEY')
    expect(await command.get('x; rm -rf /')).toBeUndefined()
    expect(await command.list()).toEqual(['A', 'B'])
    expect(await new CommandSecrets('false', '').get('ANY')).toBeUndefined()
  })
})
