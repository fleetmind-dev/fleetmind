import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { WorkerCredential } from '@fleetmind/adapter-sdk'
import { decrypt, encrypt, type Redactor, sealTo, sha256Hex } from '@fleetmind/core'
import type { Credential, Scope } from '@fleetmind/protocol'
import type { Accounts } from './accounts.js'
import type { Config } from './config.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { Store, WorkerRow } from './store.js'
import type { FileVault } from './vault.js'

const run = promisify(execFile)
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/
/** A subscription token from the provider's own tool is valid for a year (PLAN 5.11). */
const TOKEN_LIFETIME_MS = 365 * 24 * 3_600_000

/** Where secret values come from (PLAN 5.7). Values never appear in logs, events or audit. */
export interface SecretProvider {
  get(name: string): Promise<string | undefined>
  list(): Promise<string[]>
}

/** Secrets kept in the conductor's encrypted vault file. The only provider that can write. */
export class FileSecrets implements SecretProvider {
  constructor(private readonly vault: FileVault) {}

  async get(name: string): Promise<string | undefined> {
    return this.vault.get(`secret/${name}`)
  }

  async list(): Promise<string[]> {
    return this.vault
      .list()
      .filter((entry) => entry.startsWith('secret/'))
      .map((entry) => entry.slice('secret/'.length))
  }

  set(name: string, value: string): void {
    if (!NAME.test(name)) throw new Error(`invalid secret name ${name}`)
    this.vault.set(`secret/${name}`, value)
  }

  delete(name: string): boolean {
    return this.vault.delete(`secret/${name}`)
  }
}

/** Secret NAME is the environment variable <prefix>NAME of the conductor. */
export class EnvSecrets implements SecretProvider {
  constructor(
    private readonly env: Record<string, string | undefined>,
    private readonly prefix: string,
  ) {}

  async get(name: string): Promise<string | undefined> {
    return this.env[this.prefix + name] || undefined
  }

  async list(): Promise<string[]> {
    return Object.keys(this.env)
      .filter((key) => key.startsWith(this.prefix) && this.env[key])
      .map((key) => key.slice(this.prefix.length))
      .sort()
  }
}

/**
 * Runs a configured command with the secret name as its last argument, so a secrets manager or
 * a password store plugs in without code. The name is passed as an argument, never spliced
 * into the command text.
 */
export class CommandSecrets implements SecretProvider {
  constructor(
    private readonly command: string,
    private readonly listCommand: string,
  ) {}

  async get(name: string): Promise<string | undefined> {
    if (!NAME.test(name)) return undefined
    try {
      const { stdout } = await run('/bin/sh', ['-c', `${this.command} "$1"`, 'sh', name], {
        timeout: 20_000,
      })
      return stdout.replace(/\r?\n$/, '') || undefined
    } catch {
      return undefined
    }
  }

  async list(): Promise<string[]> {
    if (!this.listCommand) return []
    const { stdout } = await run('/bin/sh', ['-c', this.listCommand], { timeout: 20_000 })
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .sort()
  }
}

export function secretProvider(
  config: Config,
  env: Record<string, string | undefined>,
  vault: FileVault,
): SecretProvider {
  if (config.vault.provider === 'env') return new EnvSecrets(env, config.vault.envPrefix)
  if (config.vault.provider === 'command') {
    return new CommandSecrets(config.vault.command, config.vault.listCommand)
  }
  return new FileSecrets(vault)
}

/**
 * The third enforcement point of PLAN 5.6: secrets and credentials are released by name, only
 * to a worker whose effective scope lists them, only on the node its policy allows, and only
 * sealed to that node. The master key never leaves this process.
 */
export class Vault {
  private readonly keyId: string

  constructor(
    private readonly store: Store,
    private readonly masterKey: Buffer,
    readonly secrets: SecretProvider,
    private readonly redactor: Redactor,
    private readonly policies: Policies,
    private readonly accounts: Accounts,
  ) {
    this.keyId = sha256Hex(masterKey).slice(0, 16)
  }

  // --- account credentials (PLAN 5.11) ----------------------------------------------------------

  /** Stores a token entered once by the operator, as ciphertext. It is never shown again. */
  setCredential(accountId: string, token: string, actor: string): void {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error(r('account.unknownAccount', { id: accountId }))
    if (account.pinned || account.credentialMode === 'node-login') {
      // A pinned or node-login credential is created on its node and never uploaded.
      this.store.audit(actor, 'credential.refused', accountId, { reason: account.credentialMode })
      throw new Error(r('secrets.logsInOnNode', { id: accountId }))
    }
    const value = token.trim()
    if (value.length < 8) throw new Error(r('secrets.notAToken'))
    this.redactor.add(value)
    const rotated = this.store.credential(accountId) !== undefined
    this.store.putCredential(
      accountId,
      encrypt(this.masterKey, Buffer.from(value), `account:${accountId}`),
      this.keyId,
    )
    const expires =
      account.credentialMode === 'vault-token' ? this.store.now() + TOKEN_LIFETIME_MS : null
    this.store.setAccountExpiry(accountId, expires)
    this.store.setAccountHealth(accountId, 'ok')
    this.store.audit(actor, rotated ? 'credential.rotated' : 'credential.stored', accountId)
  }

  hasCredential(accountId: string): boolean {
    return this.store.credential(accountId) !== undefined
  }

  private credentialValue(accountId: string): string {
    const row = this.store.credential(accountId)
    if (!row) throw new Error(r('secrets.noCredential', { id: accountId }))
    const value = decrypt(this.masterKey, row.ciphertext, `account:${accountId}`).toString('utf8')
    this.redactor.add(value)
    return value
  }

  /**
   * The credential for one worker, sealed to its node and bound to `binding`. Undefined for
   * node-login accounts: there is nothing here to deliver.
   */
  credentialFor(worker: WorkerRow, binding = worker.id): Credential | undefined {
    const account = this.accounts.get(worker.account_id)
    if (!account || account.credentialMode === 'node-login') return undefined
    const node = this.store.node(worker.node_id)
    const allowed =
      account.nodeIds.includes(worker.node_id) &&
      this.policies.active(worker.node_id)?.policy.allowedAccounts.includes(account.id)
    if (!node?.box_pubkey || !allowed) {
      this.store.audit('conductor', 'vault.refused', worker.id, {
        account: account.id,
        reason: 'node_not_allowed',
      })
      throw new Error(r('secrets.notToNode', { id: account.id }))
    }
    const sealed = sealTo(node.box_pubkey, Buffer.from(this.credentialValue(account.id)), binding)
    this.store.audit('conductor', 'credential.delivered', worker.id, {
      account: account.id,
      node: node.label,
    })
    return { kind: account.credentialMode === 'apiKey' ? 'apiKey' : 'oauthToken', sealed }
  }

  /**
   * The credential of the account that powers the master. The master runs on the conductor's
   * own host, so nothing is sealed or sent; a pinned account can never be used for it.
   */
  masterCredential(accountId: string): WorkerCredential | undefined {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error(`the master's account ${accountId} does not exist`)
    if (account.pinned)
      throw new Error(`${accountId} is pinned to a node and cannot power the master`)
    if (account.credentialMode === 'node-login') return undefined
    return {
      kind: account.credentialMode === 'apiKey' ? 'apiKey' : 'oauthToken',
      value: this.credentialValue(accountId),
    }
  }

  /** Deletes the ciphertext. The caller tells the nodes to wipe and stop bound workers. */
  revokeCredential(accountId: string, actor: string): void {
    this.store.deleteCredential(accountId)
    this.store.setAccountHealth(accountId, 'revoked')
    this.store.audit(actor, 'credential.revoked', accountId)
  }

  // --- secrets ----------------------------------------------------------------------------------

  /**
   * Releases one secret for one worker. Refused, and audited, unless the worker is active, its
   * effective scope names the secret and its node's policy lists it.
   */
  async release(worker: WorkerRow, name: string, scope: Scope): Promise<string> {
    const refuse = (reason: string): never => {
      this.store.audit('conductor', 'vault.refused', worker.id, { secret: name, reason })
      throw new Error(`secret ${name} is not released to this worker: ${reason}`)
    }
    if (worker.state !== 'starting' && worker.state !== 'running')
      return refuse('worker_not_active')
    if (!scope.secrets.includes(name)) return refuse('not_in_scope')
    const policy = this.policies.active(worker.node_id)?.policy
    if (!policy?.master.secrets.includes(name)) return refuse('outside_node_policy')
    const value = await this.secrets.get(name)
    if (value === undefined) return refuse('not_found')
    this.redactor.add(value)
    this.store.audit('conductor', 'secret.released', worker.id, { secret: name })
    return value
  }

  /**
   * The credentials of one connection for one worker (PLAN 5.15), sealed to the worker's node
   * and bound to worker, connection and key. `names` maps each key the node knows a credential
   * under to the name of the vault secret that holds it.
   */
  async sealConnection(
    worker: WorkerRow,
    connectionId: string,
    names: Record<string, string>,
    values: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const sealed = await this.sealConnectionTo(
      worker.node_id,
      (key) => `${worker.id}:connection:${connectionId}:${key}`,
      connectionId,
      names,
      values,
    )
    if (Object.keys(sealed).length > 0) {
      this.store.audit('conductor', 'connection.delivered', worker.id, {
        connection: connectionId,
        node: this.store.node(worker.node_id)?.label,
      })
    }
    return sealed
  }

  /**
   * A connection's secrets sealed to one node under `binding(key)`: the vault secrets `names`
   * points at, plus `values` the conductor holds itself (an OAuth access token).
   */
  async sealConnectionTo(
    nodeId: string,
    binding: (key: string) => string,
    connectionId: string,
    names: Record<string, string>,
    values: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const node = this.store.node(nodeId)
    const plain: Record<string, string> = { ...values }
    for (const [key, name] of Object.entries(names)) {
      const value = await this.secrets.get(name)
      if (value === undefined || !node?.box_pubkey) {
        throw new Error(`the secret ${name} of connection ${connectionId} is not in the vault`)
      }
      plain[key] = value
    }
    if (Object.keys(plain).length > 0 && !node?.box_pubkey) {
      throw new Error(`the node of connection ${connectionId} has no key to seal to`)
    }
    const sealed: Record<string, string> = {}
    for (const [key, value] of Object.entries(plain)) {
      this.redactor.add(value)
      sealed[key] = sealTo(node?.box_pubkey as string, Buffer.from(value), binding(key))
    }
    return sealed
  }

  /**
   * Secrets for something the node does itself inside a loop's scope (reading its queue). The
   * same rule applies: the node's policy must list each name.
   */
  async sealForNode(
    nodeId: string,
    names: string[],
    binding: string,
  ): Promise<Record<string, string>> {
    const node = this.store.node(nodeId)
    const policy = this.policies.active(nodeId)?.policy
    const sealed: Record<string, string> = {}
    for (const name of names) {
      const value = policy?.master.secrets.includes(name) ? await this.secrets.get(name) : undefined
      if (value === undefined || !node?.box_pubkey) {
        this.store.audit('conductor', 'vault.refused', binding, { secret: name, node: node?.label })
        throw new Error(`secret ${name} is not released to ${node?.label ?? 'that node'}`)
      }
      this.redactor.add(value)
      this.store.audit('conductor', 'secret.released', binding, { secret: name, node: node.label })
      sealed[name] = sealTo(node.box_pubkey, Buffer.from(value), `${binding}:${name}`)
    }
    return sealed
  }

  /** The scope's secrets, each sealed to the worker's node and bound to worker and name. */
  async sealSecrets(worker: WorkerRow, scope: Scope): Promise<Record<string, string>> {
    const boxPub = this.store.node(worker.node_id)?.box_pubkey
    const sealed: Record<string, string> = {}
    for (const name of scope.secrets) {
      const value = await this.release(worker, name, scope)
      if (!boxPub) throw new Error('the node has no key to seal to')
      sealed[name] = sealTo(boxPub, Buffer.from(value), `${worker.id}:${name}`)
    }
    return sealed
  }
}
