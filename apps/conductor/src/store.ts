import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type Redactor, sha256Hex } from '@fleetmind/core'
import Database from 'better-sqlite3'

const STOPPED_WITH_CONDUCTOR = 'stopped with the conductor'

/** Single tenant today; every row still carries it (PLAN section 8). */
export const OWNER = 'owner'

const MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url))

export interface NodeRow {
  id: string
  label: string
  pubkey: string | null
  box_pubkey: string | null
  status: 'active' | 'removed'
  tags: string
  preference: number
  last_seen: number | null
  last_metrics_json: string | null
  policy_id: string | null
  instr_counter: number
  instr_hash: string | null
  agent_version: string | null
  platform: string | null
  created_at: number
  /** Set while the node is paused: it takes no new work (PLAN 5.4). */
  paused_at: number | null
  paused_by: string | null
}

export interface AccountUsageRow {
  account_id: string
  window: string
  node_id: string
  used_percent: number | null
  reset_at: number | null
  reported_at: number
}

export interface BackupRunRow {
  id: string
  kind: 'backup' | 'test'
  state: 'running' | 'ok' | 'failed'
  archive: string | null
  bytes: number | null
  error: string | null
  started_by: string
  started_at: number
  finished_at: number | null
}

export interface MoveRow {
  id: string
  target_node_id: string
  new_url: string
  new_pubkey: string | null
  state:
    | 'checking'
    | 'frozen'
    | 'copying'
    | 'verifying'
    | 'switching'
    | 'redirecting'
    | 'done'
    | 'rolled_back'
  snapshot_sha256: string | null
  digest_json: string | null
  moved_json: string
  note: string | null
  started_by: string
  created_at: number
  switched_at: number | null
  finished_at: number | null
}

export interface PolicyRow {
  id: string
  node_id: string
  version: number
  body_json: string
  signature: string
  created_by: string
  created_at: number
  active: number
}

export interface EnrolmentRow {
  code_hash: string
  node_label: string
  expires_at: number
  used_at: number | null
}

export interface AuditRow {
  id: number
  ts: number
  actor: string
  action: string
  target: string | null
  detail_json: string
  prev_hash: string
  hash: string
}

export interface AccountRow {
  id: string
  provider: string
  kind: 'subscription' | 'apiKey'
  label: string
  credential_mode: 'node-login' | 'vault-token' | 'apiKey'
  pinned: number
  max_concurrent: number
  caps_json: string
  health: 'ok' | 'limited' | 'revoked'
  health_at: number | null
  health_until: number | null
  expires_at: number | null
  created_at: number
}

export type WorkerState = 'starting' | 'running' | 'stopped' | 'failed' | 'expired' | 'lost'
export const ACTIVE_WORKER_STATES: WorkerState[] = ['starting', 'running']

export interface WorkerRow {
  id: string
  node_id: string
  account_id: string
  profile_id: string | null
  adapter: string
  purpose: string
  effective_scope_json: string
  effective_settings_json: string
  workdir: string | null
  ttl_seconds: number
  state: WorkerState
  session_ref: string | null
  spawned_by: string
  project: string | null
  keep: number
  loop_id: string | null
  end_reason: string | null
  created_at: number
  ended_at: number | null
  /** What the next turn runs with; null is the provider's default (PLAN 5.18). */
  model: string | null
  effort: string | null
  /** Where the pair came from when the request named none: chat, project, node or account. */
  model_from: ModelFrom | null
  effort_from: ModelFrom | null
}

/** The level a model or effort default was taken from (PLAN 5.18); null is the provider's. */
export type ModelFrom = 'chat' | 'project' | 'node' | 'account'

export interface TaskRow {
  id: string
  worker_id: string
  prompt_ref: string
  state: 'queued' | 'running' | 'done' | 'failed'
  started_at: number | null
  ended_at: number | null
  result_summary: string | null
  usage_json: string | null
  created_at: number
  /** The worker's model and effort when the task started. */
  model: string | null
  effort: string | null
}

export interface EventRow {
  id: number
  worker_id: string
  task_id: string
  seq: number
  ts: number
  type: string
  payload_json: string
}

export interface ProfileRow {
  id: string
  name: string
  account_id: string
  tier: string
  capabilities_json: string
  allowed_nodes_json: string
}

export interface PasskeyRow {
  id: string
  owner_id: string
  operator_id: string
  public_key: string
  algorithm: number
  sign_count: number
  label: string
  created_at: number
  last_used_at: number | null
}

export interface OperatorRow {
  id: string
  chat_surface: string
  chat_user_id: string
  chat_ref: string
  role: string
  created_at: number
}

export interface MasterRow {
  id: string
  account_id: string | null
  state: 'off' | 'starting' | 'ready' | 'restarting' | 'limited'
  last_heartbeat_at: number | null
  unavailable_until: number | null
  restarts: number
}

export interface CredentialRow {
  account_id: string
  ciphertext: Buffer
  key_id: string
  created_at: number
  rotated_at: number | null
  revoked_at: number | null
}

export interface ProposalRow {
  id: string
  proposed_by: string
  target_kind: 'node_policy' | 'account' | 'setting'
  target_id: string
  diff_json: string
  reason: string
  state: 'pending' | 'approved' | 'denied'
  decided_by: string | null
  decided_at: number | null
  created_at: number
}

export interface AccessRequestRow {
  id: string
  worker_id: string
  requested_by: string
  kind: string
  name: string
  reason: string
  state: 'pending' | 'granted' | 'denied'
  state_reason: string | null
  decided_by: string | null
  decided_at: number | null
  expires_at: number | null
  created_at: number
}

export interface GrantRow {
  id: string
  worker_id: string
  kind: string
  name: string
  request_id: string | null
  expires_at: number
  revoked_at: number | null
  created_at: number
}

export interface ApprovalRow {
  id: string
  kind: 'proposal' | 'access' | 'setting' | 'loop'
  ref_id: string
  expires_at: number
  used_at: number | null
  used_by: string | null
}

export interface ChatRow {
  id: string
  surface: string
  chat_ref: string
  surface_msg_id: string | null
  direction: 'in' | 'out'
  operator_id: string | null
  thread_id: string | null
  body_ref: string
  state: 'received' | 'triaged' | 'routed' | 'pending_send' | 'sending' | 'sent' | 'failed'
  dedupe_id: string
  meta_json: string
  received_at: number
  acked_at: number | null
  sent_at: number | null
}

export type ThreadState = 'open' | 'running' | 'waiting_owner' | 'done' | 'failed' | 'stopped'

export type ScheduledState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled'

/** A request only some nodes can run, kept and tried again until one of them does it (5.30). */
export interface ScheduledTaskRow {
  id: string
  seq: number
  title: string
  request_json: string
  /** The node the master named as the one to do it, or null when any capable node may. */
  node: string | null
  /** Labels of the nodes whose policy and accounts allow the request. */
  capable_json: string
  state: ScheduledState
  attempts: number
  max_attempts: number
  retry_minutes: number
  next_attempt_at: number
  thread_id: string | null
  solution: string | null
  note: string | null
  surface: string | null
  chat_ref: string | null
  opened_by_message_id: string | null
  created_by: string
  created_at: number
  ended_at: number | null
}

export type AttemptOutcome = 'waiting' | 'started' | 'done' | 'failed' | 'stopped'

export interface ScheduledAttemptRow {
  id: number
  task_id: string
  n: number
  at: number
  node: string | null
  outcome: AttemptOutcome
  reason: string | null
  thread_id: string | null
  ended_at: number | null
}

export interface ThreadRow {
  id: string
  seq: number
  title: string
  surface: string | null
  chat_ref: string | null
  chat_topic_ref: string | null
  state: ThreadState
  opened_by_message_id: string | null
  project: string | null
  request_json: string
  note: string | null
  last_activity_at: number
  last_report_at: number | null
  result_summary: string | null
  created_at: number
  ended_at: number | null
}

export interface ProjectTaskRow extends ThreadRow {
  node_id: string | null
  account_id: string | null
  model: string | null
  effort: string | null
}

export interface LoopRow {
  id: string
  name: string
  project: string
  queue_json: string
  node_id: string | null
  account_id: string | null
  scope_json: string
  max_parallel: number
  budget_json: string
  report_at: string
  state: 'running' | 'paused' | 'backoff' | 'idle' | 'stopped' | 'done'
  note: string | null
  approved_by: string | null
  backoff_until: number | null
  backoff_since: number | null
  backoff_step: number
  backoff_ms: number
  failures: number
  reported_at: number | null
  created_by: string
  created_at: number
}

export interface LoopTaskRow {
  id: string
  loop_id: string
  queue_key: string
  source_ref: string | null
  title: string
  state: 'pending' | 'claimed' | 'done' | 'failed' | 'released'
  worker_id: string | null
  result_summary: string | null
  claimed_at: number | null
  ended_at: number | null
  created_at: number
}

export interface SettingRow {
  scope_kind: 'global' | 'node' | 'project'
  scope_id: string
  key: string
  value_json: string
  updated_by: string
  updated_at: number
}

export interface StoreOptions {
  /** Everything written to the audit log and events passes through it. */
  redactor?: Redactor
  now?: () => number
}

/**
 * All SQL lives here. The rest of the conductor calls these methods, so another database
 * can replace SQLite by reimplementing this class.
 */
export class Store {
  readonly db: Database.Database
  readonly now: () => number
  private readonly redactor?: Redactor

  constructor(path: string, options: StoreOptions = {}) {
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.now = options.now ?? Date.now
    this.redactor = options.redactor
    this.migrate()
  }

  close(): void {
    this.db.close()
  }

  /** Applies migrations/NNN_*.sql in order, each once, each in its own transaction. */
  private migrate(): void {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
    )
    const applied = new Set(
      this.all<{ name: string }>('SELECT name FROM schema_migrations').map((row) => row.name),
    )
    const files = readdirSync(MIGRATIONS)
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort()
    // A store a newer release wrote (a restore or a move onto an older install): this code
    // does not know its schema and could damage it, so it does not run on it.
    const newer = [...applied].filter((name) => !files.includes(name)).sort()
    if (newer.length > 0) {
      this.db.close()
      throw new Error(
        `this store was written by a newer Fleetmind (migration ${newer.at(-1)}); install that release or a later one`,
      )
    }
    for (const name of files) {
      if (applied.has(name)) continue
      this.tx(() => {
        this.db.exec(readFileSync(MIGRATIONS + name, 'utf8'))
        this.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', name, this.now())
      })
    }
  }

  tx<T>(work: () => T): T {
    return this.db.transaction(work)()
  }

  protected get<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  protected all<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  protected run(sql: string, ...params: unknown[]): Database.RunResult {
    return this.db.prepare(sql).run(...params)
  }

  // --- audit: append-only, each row hashes the one before it -------------------------------

  private readonly quietAudits = new Map<string, number>()

  /**
   * A refusal anyone can cause without signing in (a scanner on the sign-in page, a made-up
   * token): one row a minute per action and reason, since the audit log is never pruned.
   * `why` must be one of a fixed set of words, never text from the request.
   */
  auditRefusal(action: string, why: string): void {
    const key = `${action}\n${why}`
    const now = this.now()
    if (now - (this.quietAudits.get(key) ?? Number.NEGATIVE_INFINITY) < 60_000) return
    this.quietAudits.set(key, now)
    this.audit('web', action, null, { why })
  }

  audit(actor: string, action: string, target: string | null, detail: object = {}): void {
    const safe = this.redactor ? this.redactor.redactDeep(detail) : detail
    const detailJson = JSON.stringify(safe)
    const ts = this.now()
    this.tx(() => {
      const last = this.get<{ hash: string }>('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')
      const prev = last?.hash ?? ''
      const hash = sha256Hex(JSON.stringify([prev, ts, actor, action, target, detailJson]))
      this.run(
        'INSERT INTO audit (owner_id, ts, actor, action, target, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        OWNER,
        ts,
        actor,
        action,
        target,
        detailJson,
        prev,
        hash,
      )
    })
  }

  /** Newest first. */
  /**
   * Newest first. `action` is a LIKE pattern; `about` keeps the entries whose target is one of
   * the values or whose detail names one (a node by id or label, a worker).
   */
  auditRows(options: { limit?: number; action?: string; about?: string[] } = {}): AuditRow[] {
    const { limit = 50, action, about = [] } = options
    const where: string[] = []
    const params: (string | number)[] = []
    if (action) {
      where.push('action LIKE ?')
      params.push(action)
    }
    if (about.length > 0) {
      where.push(
        `(${about.map(() => "target = ? OR detail_json LIKE ? ESCAPE '\\'").join(' OR ')})`,
      )
      for (const value of about) {
        params.push(value, `%"${value.replace(/[\\%_]/g, '\\$&')}"%`)
      }
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    return this.all(`SELECT * FROM audit ${clause} ORDER BY id DESC LIMIT ?`, ...params, limit)
  }

  /** Recomputes the chain. A changed, removed or inserted row breaks it. */
  verifyAudit(): { ok: true; rows: number } | { ok: false; brokenAt: number } {
    let prev = ''
    let rows = 0
    for (const row of this.db
      .prepare('SELECT * FROM audit ORDER BY id')
      .iterate() as Iterable<AuditRow>) {
      const expected = sha256Hex(
        JSON.stringify([prev, row.ts, row.actor, row.action, row.target, row.detail_json]),
      )
      if (row.prev_hash !== prev || row.hash !== expected) return { ok: false, brokenAt: row.id }
      prev = row.hash
      rows += 1
    }
    return { ok: true, rows }
  }

  // --- small state ---------------------------------------------------------------------------

  kvGet(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value
  }

  kvDelete(key: string): void {
    this.run('DELETE FROM kv WHERE key = ?', key)
  }

  kvSet(key: string, value: string): void {
    this.run(
      'INSERT INTO kv (key, owner_id, value) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      OWNER,
      value,
    )
  }

  // --- enrolment -----------------------------------------------------------------------------

  addEnrolment(codeHash: string, label: string, expiresAt: number): void {
    this.run(
      'INSERT INTO enrolments (code_hash, owner_id, node_label, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
      codeHash,
      OWNER,
      label,
      expiresAt,
      this.now(),
    )
  }

  enrolment(codeHash: string): EnrolmentRow | undefined {
    return this.get('SELECT * FROM enrolments WHERE code_hash = ?', codeHash)
  }

  burnEnrolment(codeHash: string): void {
    this.run('UPDATE enrolments SET used_at = ? WHERE code_hash = ?', this.now(), codeHash)
  }

  // --- nodes ---------------------------------------------------------------------------------

  addNode(node: {
    id: string
    label: string
    pubkey: string
    boxPubkey: string
    agentVersion?: string
    platform?: string
  }): void {
    this.run(
      "INSERT INTO nodes (id, owner_id, label, pubkey, box_pubkey, status, agent_version, platform, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)",
      node.id,
      OWNER,
      node.label,
      node.pubkey,
      node.boxPubkey,
      node.agentVersion ?? null,
      node.platform ?? null,
      this.now(),
    )
  }

  node(id: string): NodeRow | undefined {
    return this.get('SELECT * FROM nodes WHERE id = ?', id)
  }

  nodeByLabel(label: string): NodeRow | undefined {
    return this.get("SELECT * FROM nodes WHERE label = ? AND status = 'active'", label)
  }

  nodes(): NodeRow[] {
    return this.all("SELECT * FROM nodes WHERE status = 'active' ORDER BY label")
  }

  /** Revocation: the keys are deleted and the label is freed for a later enrolment. */
  removeNode(id: string): void {
    this.run(
      "UPDATE nodes SET status = 'removed', pubkey = NULL, box_pubkey = NULL, label = label || '~' || id WHERE id = ?",
      id,
    )
  }

  setNodeKeys(id: string, pubkey: string, boxPubkey: string): void {
    this.run('UPDATE nodes SET pubkey = ?, box_pubkey = ? WHERE id = ?', pubkey, boxPubkey, id)
  }

  setNodeAgent(id: string, agentVersion: string, platform: string): void {
    this.run(
      'UPDATE nodes SET agent_version = ?, platform = ? WHERE id = ?',
      agentVersion,
      platform,
      id,
    )
  }

  setNodePaused(id: string, by: string | null): void {
    this.run(
      'UPDATE nodes SET paused_at = ?, paused_by = ? WHERE id = ?',
      by === null ? null : this.now(),
      by,
      id,
    )
  }

  setNodePlacement(id: string, preference: number): void {
    this.run('UPDATE nodes SET preference = ? WHERE id = ?', preference, id)
  }

  nodeSeen(id: string, metricsJson?: string): void {
    if (metricsJson === undefined) {
      this.run('UPDATE nodes SET last_seen = ? WHERE id = ?', this.now(), id)
    } else {
      const tags = JSON.stringify((JSON.parse(metricsJson) as { tags?: string[] }).tags ?? [])
      this.run(
        'UPDATE nodes SET last_seen = ?, last_metrics_json = ?, tags = ? WHERE id = ?',
        this.now(),
        metricsJson,
        tags,
        id,
      )
    }
  }

  /**
   * Reserves the next instruction counter for a node. It never goes backwards, and the clock
   * floor keeps it ahead of the node even if this database is restored from an older backup.
   */
  reserveInstruction(nodeId: string): number {
    const floor = this.now() * 1000
    const row = this.get<{ instr_counter: number }>(
      'UPDATE nodes SET instr_counter = max(instr_counter + 1, ?) WHERE id = ? RETURNING instr_counter',
      floor,
      nodeId,
    )
    if (!row) throw new Error(`unknown node ${nodeId}`)
    return row.instr_counter
  }

  /** A node that moved here from another conductor: its last instruction came from that one. */
  syncInstruction(nodeId: string, counter: number, hash: string): void {
    this.run(
      'UPDATE nodes SET instr_counter = max(instr_counter, ?), instr_hash = ? WHERE id = ?',
      counter,
      hash,
      nodeId,
    )
  }

  // --- moving the conductor (PLAN 5.19) --------------------------------------------------------

  /** A consistent copy of the store, taken while it is in use. */
  backup(path: string): Promise<unknown> {
    return this.db.backup(path)
  }

  // --- account usage (PLAN 5.24) ---------------------------------------------------------------

  setAccountUsage(
    accountId: string,
    nodeId: string,
    window: { window: string; usedPercent?: number; resetAt?: number },
  ): void {
    this.run(
      'INSERT INTO account_usage (owner_id, account_id, window, node_id, used_percent, reset_at, reported_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, window, node_id) DO UPDATE SET used_percent = excluded.used_percent, reset_at = excluded.reset_at, reported_at = excluded.reported_at',
      OWNER,
      accountId,
      window.window,
      nodeId,
      window.usedPercent ?? null,
      window.resetAt ?? null,
      this.now(),
    )
    if (window.usedPercent !== undefined)
      this.run(
        'INSERT INTO account_usage_days (owner_id, account_id, window, day, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account_id, window, day) DO UPDATE SET peak = max(peak, excluded.peak)',
        OWNER,
        accountId,
        window.window,
        new Date(this.now()).toISOString().slice(0, 10),
        window.usedPercent,
      )
  }

  /** The fullest each window of the account got per UTC day, oldest first, from `sinceDay` on. */
  accountUsageDays(
    accountId: string,
    sinceDay: string,
  ): Array<{ window: string; day: string; peak: number }> {
    return this.all(
      'SELECT window, day, peak FROM account_usage_days WHERE account_id = ? AND day >= ? ORDER BY day',
      accountId,
      sinceDay,
    )
  }

  accountUsage(accountId?: string): AccountUsageRow[] {
    return accountId
      ? this.all<AccountUsageRow>('SELECT * FROM account_usage WHERE account_id = ?', accountId)
      : this.all<AccountUsageRow>('SELECT * FROM account_usage')
  }

  // --- backups (PLAN 5.21) ---------------------------------------------------------------------

  addBackupRun(row: { id: string; kind: 'backup' | 'test'; started_by: string }): void {
    this.run(
      'INSERT INTO backup_runs (id, owner_id, kind, state, started_by, started_at) VALUES (?, ?, ?, ?, ?, ?)',
      row.id,
      OWNER,
      row.kind,
      'running',
      row.started_by,
      this.now(),
    )
  }

  finishBackupRun(
    id: string,
    result: { state: 'ok' | 'failed'; archive?: string; bytes?: number; error?: string },
  ): void {
    this.run(
      'UPDATE backup_runs SET state = ?, archive = ?, bytes = ?, error = ?, finished_at = ? WHERE id = ?',
      result.state,
      result.archive ?? null,
      result.bytes ?? null,
      result.error === undefined ? null : this.safe(result.error),
      this.now(),
      id,
    )
  }

  /**
   * Settles the runs a stopped conductor left `running`: none can still run when it starts. A
   * restored store holds, still running, the run that made its archive: `made` names it.
   */
  settleBackupRuns(made?: { archive: string; bytes: number }): void {
    const open = this.all<BackupRunRow>("SELECT * FROM backup_runs WHERE state = 'running'")
    for (const row of open) {
      if (made && row.kind === 'backup') this.finishBackupRun(row.id, { state: 'ok', ...made })
      else this.finishBackupRun(row.id, { state: 'failed', error: STOPPED_WITH_CONDUCTOR })
    }
  }

  /** The newest backup run (not a test restore) that finished, other than `exceptId`. */
  lastFinishedBackup(exceptId: string): BackupRunRow | undefined {
    return this.get<BackupRunRow>(
      `SELECT * FROM backup_runs WHERE kind = 'backup' AND state IN ('ok', 'failed') AND id != ?
       AND coalesce(error, '') != ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      exceptId,
      // A run settled at start was never told, so it does not start a failure streak.
      STOPPED_WITH_CONDUCTOR,
    )
  }

  backupRuns(limit = 20): BackupRunRow[] {
    return this.all<BackupRunRow>(
      'SELECT * FROM backup_runs ORDER BY started_at DESC, rowid DESC LIMIT ?',
      limit,
    )
  }

  addMove(row: { id: string; target_node_id: string; new_url: string; started_by: string }): void {
    this.run(
      'INSERT INTO conductor_transfers (id, owner_id, target_node_id, new_url, state, started_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row.id,
      OWNER,
      row.target_node_id,
      row.new_url,
      'checking',
      row.started_by,
      this.now(),
    )
  }

  move(id: string): MoveRow | undefined {
    return this.get<MoveRow>('SELECT * FROM conductor_transfers WHERE id = ?', id)
  }

  /** The move in progress, if any: at most one at a time. */
  activeMove(): MoveRow | undefined {
    return this.get<MoveRow>(
      "SELECT * FROM conductor_transfers WHERE state NOT IN ('done', 'rolled_back') ORDER BY created_at DESC LIMIT 1",
    )
  }

  setMove(id: string, patch: Partial<Omit<MoveRow, 'id'>>): void {
    const keys = Object.keys(patch)
    if (keys.length === 0) return
    this.run(
      `UPDATE conductor_transfers SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
      ...keys.map((key) => (patch as Record<string, unknown>)[key]),
      id,
    )
  }

  setInstructionHash(nodeId: string, hash: string): void {
    this.run('UPDATE nodes SET instr_hash = ? WHERE id = ?', hash, nodeId)
  }

  // --- node policies: every change is a new signed version -----------------------------------

  addPolicy(policy: {
    id: string
    nodeId: string
    bodyJson: string
    sign: (version: number) => string
    createdBy: string
  }): PolicyRow {
    return this.tx(() => {
      const last = this.get<{ version: number }>(
        'SELECT max(version) AS version FROM node_policies WHERE node_id = ?',
        policy.nodeId,
      )
      const version = (last?.version ?? 0) + 1
      this.run('UPDATE node_policies SET active = 0 WHERE node_id = ?', policy.nodeId)
      this.run(
        'INSERT INTO node_policies (id, owner_id, node_id, version, body_json, signature, created_by, created_at, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        policy.id,
        OWNER,
        policy.nodeId,
        version,
        policy.bodyJson,
        policy.sign(version),
        policy.createdBy,
        this.now(),
      )
      this.run('UPDATE nodes SET policy_id = ? WHERE id = ?', policy.id, policy.nodeId)
      return this.get<PolicyRow>('SELECT * FROM node_policies WHERE id = ?', policy.id) as PolicyRow
    })
  }

  activePolicy(nodeId: string): PolicyRow | undefined {
    return this.get('SELECT * FROM node_policies WHERE node_id = ? AND active = 1', nodeId)
  }

  policyVersions(nodeId: string): PolicyRow[] {
    return this.all('SELECT * FROM node_policies WHERE node_id = ? ORDER BY version DESC', nodeId)
  }

  // --- accounts ------------------------------------------------------------------------------

  addAccount(account: {
    id: string
    provider: string
    kind: AccountRow['kind']
    label: string
    credentialMode: AccountRow['credential_mode']
    pinned: boolean
    maxConcurrent: number
    capsJson: string
  }): void {
    this.run(
      'INSERT INTO accounts (id, owner_id, provider, kind, label, credential_mode, pinned, max_concurrent, caps_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      account.id,
      OWNER,
      account.provider,
      account.kind,
      account.label,
      account.credentialMode,
      account.pinned ? 1 : 0,
      account.maxConcurrent,
      account.capsJson,
      this.now(),
    )
  }

  account(id: string): AccountRow | undefined {
    return this.get('SELECT * FROM accounts WHERE id = ?', id)
  }

  accounts(): AccountRow[] {
    return this.all('SELECT * FROM accounts ORDER BY id')
  }

  updateAccount(id: string, fields: { maxConcurrent?: number; capsJson?: string }): void {
    if (fields.maxConcurrent !== undefined) {
      this.run('UPDATE accounts SET max_concurrent = ? WHERE id = ?', fields.maxConcurrent, id)
    }
    if (fields.capsJson !== undefined) {
      this.run('UPDATE accounts SET caps_json = ? WHERE id = ?', fields.capsJson, id)
    }
  }

  setAccountPinned(id: string, pinned: boolean): void {
    this.run('UPDATE accounts SET pinned = ? WHERE id = ?', pinned ? 1 : 0, id)
  }

  setAccountHealth(id: string, health: AccountRow['health'], until: number | null = null): void {
    this.run(
      'UPDATE accounts SET health = ?, health_at = ?, health_until = ? WHERE id = ?',
      health,
      this.now(),
      until,
      id,
    )
  }

  /** Node ids the account may run on (its allowedNodes). */
  accountNodes(accountId: string): string[] {
    return this.all<{ node_id: string }>(
      'SELECT node_id FROM account_nodes WHERE account_id = ? ORDER BY node_id',
      accountId,
    ).map((row) => row.node_id)
  }

  setAccountNodes(accountId: string, nodeIds: string[]): void {
    this.tx(() => {
      this.run('DELETE FROM account_nodes WHERE account_id = ?', accountId)
      for (const nodeId of nodeIds) {
        this.run(
          'INSERT INTO account_nodes (account_id, node_id, owner_id) VALUES (?, ?, ?)',
          accountId,
          nodeId,
          OWNER,
        )
      }
    })
  }

  // --- long text -----------------------------------------------------------------------------

  addText(id: string, body: string): string {
    const safe = this.redactor ? this.redactor.redact(body) : body
    this.run(
      'INSERT INTO texts (id, owner_id, body, created_at) VALUES (?, ?, ?, ?)',
      id,
      OWNER,
      safe,
      this.now(),
    )
    return id
  }

  text(id: string): string | undefined {
    return this.get<{ body: string }>('SELECT body FROM texts WHERE id = ?', id)?.body
  }

  // --- workers, tasks, events ----------------------------------------------------------------

  addWorker(worker: {
    id: string
    nodeId: string
    accountId: string
    adapter: string
    purpose: string
    scopeJson: string
    settingsJson?: string
    ttlSeconds: number
    spawnedBy: string
    project?: string
    keep: boolean
    loopId?: string
    profileId?: string
    model?: string
    effort?: string
    modelFrom?: ModelFrom
    effortFrom?: ModelFrom
  }): void {
    this.run(
      "INSERT INTO workers (id, owner_id, node_id, account_id, profile_id, adapter, purpose, effective_scope_json, effective_settings_json, ttl_seconds, state, spawned_by, project, keep, loop_id, model, effort, model_from, effort_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      worker.id,
      OWNER,
      worker.nodeId,
      worker.accountId,
      worker.profileId ?? null,
      worker.adapter,
      this.safe(worker.purpose),
      worker.scopeJson,
      worker.settingsJson ?? '{}',
      worker.ttlSeconds,
      worker.spawnedBy,
      worker.project ?? null,
      worker.keep ? 1 : 0,
      worker.loopId ?? null,
      worker.model ?? null,
      worker.effort ?? null,
      worker.modelFrom ?? null,
      worker.effortFrom ?? null,
      this.now(),
    )
  }

  /** A worker's pair for its next turn, with the level each part came from. */
  setWorkerModel(
    id: string,
    model: string | null,
    effort: string | null,
    modelFrom: ModelFrom | null,
    effortFrom: ModelFrom | null,
  ): void {
    this.run(
      'UPDATE workers SET model = ?, effort = ?, model_from = ?, effort_from = ? WHERE id = ?',
      model,
      effort,
      modelFrom,
      effortFrom,
      id,
    )
  }

  worker(id: string): WorkerRow | undefined {
    return this.get('SELECT * FROM workers WHERE id = ?', id)
  }

  /** Workers that hold a slot: starting or running. */
  activeWorkers(
    filter: { nodeId?: string; accountId?: string; loopId?: string } = {},
  ): WorkerRow[] {
    const where = ["state IN ('starting', 'running')"]
    const params: string[] = []
    if (filter.loopId) {
      where.push('loop_id = ?')
      params.push(filter.loopId)
    }
    if (filter.nodeId) {
      where.push('node_id = ?')
      params.push(filter.nodeId)
    }
    if (filter.accountId) {
      where.push('account_id = ?')
      params.push(filter.accountId)
    }
    return this.all(
      `SELECT * FROM workers WHERE ${where.join(' AND ')} ORDER BY created_at`,
      ...params,
    )
  }

  workersOnNode(nodeId: string, states: WorkerState[]): WorkerRow[] {
    const marks = states.map(() => '?').join(', ')
    return this.all(
      `SELECT * FROM workers WHERE node_id = ? AND state IN (${marks}) ORDER BY created_at`,
      nodeId,
      ...states,
    )
  }

  recentWorkers(limit = 50): WorkerRow[] {
    return this.all('SELECT * FROM workers ORDER BY created_at DESC LIMIT ?', limit)
  }

  /** Moves a worker to a state. Ended states record when and why; they are never left again. */
  setWorkerState(id: string, state: WorkerState, reason?: string): void {
    const ended = state !== 'starting' && state !== 'running'
    this.run(
      'UPDATE workers SET state = ?, end_reason = ?, ended_at = ? WHERE id = ?',
      state,
      reason === undefined ? null : this.safe(reason),
      ended ? this.now() : null,
      id,
    )
  }

  setWorkerSession(id: string, sessionRef: string): void {
    this.run('UPDATE workers SET session_ref = ? WHERE id = ?', sessionRef, id)
  }

  addTask(id: string, workerId: string, promptRef: string): void {
    this.run(
      "INSERT INTO tasks (id, owner_id, worker_id, prompt_ref, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
      id,
      OWNER,
      workerId,
      promptRef,
      this.now(),
    )
  }

  task(id: string): TaskRow | undefined {
    return this.get('SELECT * FROM tasks WHERE id = ?', id)
  }

  tasks(workerId: string): TaskRow[] {
    return this.all('SELECT * FROM tasks WHERE worker_id = ? ORDER BY created_at, rowid', workerId)
  }

  /** Tasks started under an account since a point in time. */
  tasksSince(accountId: string, since: number): number {
    const row = this.get<{ n: number }>(
      'SELECT count(*) AS n FROM tasks t JOIN workers w ON w.id = t.worker_id WHERE w.account_id = ? AND t.created_at >= ?',
      accountId,
      since,
    )
    return row?.n ?? 0
  }

  setTaskState(
    id: string,
    state: TaskRow['state'],
    result: { summary?: string; usageJson?: string } = {},
  ): void {
    const now = this.now()
    if (state === 'running') {
      this.run(
        'UPDATE tasks SET state = ?, started_at = ?, model = (SELECT model FROM workers WHERE workers.id = tasks.worker_id), effort = (SELECT effort FROM workers WHERE workers.id = tasks.worker_id) WHERE id = ?',
        state,
        now,
        id,
      )
      return
    }
    const summary = result.summary === undefined ? null : this.safe(result.summary)
    this.run(
      'UPDATE tasks SET state = ?, ended_at = ?, result_summary = ?, usage_json = ? WHERE id = ?',
      state,
      now,
      summary,
      result.usageJson ?? null,
      id,
    )
  }

  private safe(text: string): string {
    return this.redactor ? this.redactor.redact(text) : text
  }

  /** Stores one worker event. Returns false when the node sent it before (same seq). */
  addEvent(event: {
    workerId: string
    taskId: string
    seq: number
    ts: number
    type: string
    payload: object
  }): boolean {
    const payload = this.redactor ? this.redactor.redactDeep(event.payload) : event.payload
    const done = this.run(
      'INSERT OR IGNORE INTO events (owner_id, worker_id, task_id, seq, ts, type, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      OWNER,
      event.workerId,
      event.taskId,
      event.seq,
      event.ts,
      event.type,
      JSON.stringify(payload),
    )
    return done.changes === 1
  }

  /** Oldest first. `last` keeps only the newest N. */
  events(workerId: string, options: { last?: number } = {}): EventRow[] {
    if (options.last === undefined) {
      return this.all('SELECT * FROM events WHERE worker_id = ? ORDER BY seq', workerId)
    }
    return this.all<EventRow>(
      'SELECT * FROM events WHERE worker_id = ? ORDER BY seq DESC LIMIT ?',
      workerId,
      options.last,
    ).reverse()
  }

  pruneEvents(olderThan: number): number {
    return this.run('DELETE FROM events WHERE ts < ?', olderThan).changes
  }

  /** Sign-in links and web sessions past their end. Kept a day, so an old link still says "expired". */
  pruneWebSignIns(olderThan: number): void {
    this.run('DELETE FROM web_logins WHERE expires_at <= ? OR used_at <= ?', olderThan, olderThan)
    this.run('DELETE FROM web_sessions WHERE expires_at <= ?', olderThan)
  }

  // --- generic helpers for the tables below (names come from this file, never from input) ----

  private insert(table: string, row: Record<string, unknown>, orIgnore = false): boolean {
    const keys = Object.keys(row)
    const marks = keys.map(() => '?').join(', ')
    const verb = orIgnore ? 'INSERT OR IGNORE' : 'INSERT'
    const sql = `${verb} INTO ${table} (owner_id, ${keys.join(', ')}) VALUES (?, ${marks})`
    return this.run(sql, OWNER, ...this.safeValues(row)).changes === 1
  }

  private update(table: string, id: string, fields: Record<string, unknown>): void {
    const keys = Object.keys(fields)
    if (keys.length === 0) return
    const sets = keys.map((key) => `${key} = ?`).join(', ')
    this.run(`UPDATE ${table} SET ${sets} WHERE id = ?`, ...this.safeValues(fields), id)
  }

  /** Every text written through these helpers passes the redactor, whatever column it is for. */
  private safeValues(row: Record<string, unknown>): unknown[] {
    return Object.values(row).map((value) => (typeof value === 'string' ? this.safe(value) : value))
  }

  // --- operators and the master ---------------------------------------------------------------

  addOperator(operator: { id: string; surface: string; userId: string; chatRef: string }): void {
    this.insert('operators', {
      id: operator.id,
      chat_surface: operator.surface,
      chat_user_id: operator.userId,
      chat_ref: operator.chatRef,
      created_at: this.now(),
    })
  }

  setOperatorChat(id: string, chatRef: string): void {
    this.run('UPDATE operators SET chat_ref = ? WHERE id = ?', chatRef, id)
  }

  operator(surface: string, userId: string): OperatorRow | undefined {
    return this.get(
      'SELECT * FROM operators WHERE chat_surface = ? AND chat_user_id = ?',
      surface,
      userId,
    )
  }

  operators(): OperatorRow[] {
    return this.all('SELECT * FROM operators ORDER BY created_at')
  }

  master(): MasterRow {
    const row = this.get<MasterRow>("SELECT * FROM master WHERE id = 'master'")
    if (row) return row
    this.insert('master', { id: 'master', state: 'off', created_at: this.now() })
    return this.master()
  }

  setMaster(fields: Partial<Omit<MasterRow, 'id'>>): void {
    this.master()
    this.update('master', 'master', fields)
  }

  // --- account credentials: ciphertext only ---------------------------------------------------

  putCredential(accountId: string, ciphertext: Buffer, keyId: string): void {
    const now = this.now()
    this.run(
      'INSERT INTO account_credentials (account_id, owner_id, ciphertext, key_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET ciphertext = excluded.ciphertext, key_id = excluded.key_id, rotated_at = ?, revoked_at = NULL',
      accountId,
      OWNER,
      ciphertext,
      keyId,
      now,
      now,
    )
  }

  credential(accountId: string): CredentialRow | undefined {
    return this.get('SELECT * FROM account_credentials WHERE account_id = ?', accountId)
  }

  deleteCredential(accountId: string): boolean {
    return this.run('DELETE FROM account_credentials WHERE account_id = ?', accountId).changes === 1
  }

  setAccountExpiry(id: string, expiresAt: number | null): void {
    this.run('UPDATE accounts SET expires_at = ? WHERE id = ?', expiresAt, id)
  }

  setProfileHealth(nodeId: string, accountId: string, loggedIn: boolean): void {
    const now = this.now()
    this.run(
      'INSERT INTO node_account_dirs (node_id, account_id, owner_id, dir_ref, logged_in, last_login_at, sign_in_state, sign_in_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, account_id) DO UPDATE SET logged_in = excluded.logged_in, last_login_at = CASE WHEN excluded.logged_in = 1 THEN excluded.last_login_at ELSE last_login_at END, sign_in_state = excluded.sign_in_state, sign_in_checked_at = excluded.sign_in_checked_at, sign_in_link = NULL, sign_in_code = NULL, sign_in_until = NULL',
      nodeId,
      accountId,
      OWNER,
      `accounts/${accountId}`,
      loggedIn ? 1 : 0,
      loggedIn ? now : null,
      // A profile that was signed in and no longer is has expired; one never signed in has not.
      loggedIn
        ? 'signed_in'
        : this.signIn(nodeId, accountId)?.last_login_at
          ? 'expired'
          : 'not_signed_in',
      now,
    )
  }

  profileHealth(nodeId: string, accountId: string): { logged_in: number } | undefined {
    return this.get(
      'SELECT logged_in FROM node_account_dirs WHERE node_id = ? AND account_id = ?',
      nodeId,
      accountId,
    )
  }

  // --- proposals, access requests, grants, one-time approvals ---------------------------------

  addProposal(proposal: {
    id: string
    proposedBy: string
    targetKind: ProposalRow['target_kind']
    targetId: string
    diffJson: string
    reason: string
  }): void {
    this.insert('policy_proposals', {
      id: proposal.id,
      proposed_by: proposal.proposedBy,
      target_kind: proposal.targetKind,
      target_id: proposal.targetId,
      diff_json: proposal.diffJson,
      reason: this.safe(proposal.reason),
      state: 'pending',
      created_at: this.now(),
    })
  }

  proposal(id: string): ProposalRow | undefined {
    return this.get('SELECT * FROM policy_proposals WHERE id = ?', id)
  }

  proposals(state: ProposalRow['state'] = 'pending'): ProposalRow[] {
    return this.all('SELECT * FROM policy_proposals WHERE state = ? ORDER BY created_at', state)
  }

  /** Decides a pending proposal. Returns false when it was already decided. */
  decideProposal(id: string, state: 'approved' | 'denied', by: string): boolean {
    const done = this.run(
      "UPDATE policy_proposals SET state = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
      state,
      by,
      this.now(),
      id,
    )
    return done.changes === 1
  }

  addAccessRequest(request: {
    id: string
    workerId: string
    requestedBy: string
    kind: string
    name: string
    reason: string
  }): void {
    this.insert('access_requests', {
      id: request.id,
      worker_id: request.workerId,
      requested_by: request.requestedBy,
      kind: request.kind,
      name: request.name,
      reason: this.safe(request.reason),
      state: 'pending',
      created_at: this.now(),
    })
  }

  accessRequest(id: string): AccessRequestRow | undefined {
    return this.get('SELECT * FROM access_requests WHERE id = ?', id)
  }

  accessRequests(state?: AccessRequestRow['state']): AccessRequestRow[] {
    return state
      ? this.all('SELECT * FROM access_requests WHERE state = ? ORDER BY created_at', state)
      : this.all('SELECT * FROM access_requests ORDER BY created_at DESC LIMIT 100')
  }

  pendingAccessRequests(workerId: string): AccessRequestRow[] {
    return this.all(
      "SELECT * FROM access_requests WHERE worker_id = ? AND state = 'pending' ORDER BY created_at",
      workerId,
    )
  }

  /** Decides a pending request. Returns false when it was already decided. */
  decideAccessRequest(
    id: string,
    state: 'granted' | 'denied',
    by: string,
    reason: string | null,
    expiresAt: number | null = null,
  ): boolean {
    const done = this.run(
      "UPDATE access_requests SET state = ?, state_reason = ?, decided_by = ?, decided_at = ?, expires_at = ? WHERE id = ? AND state = 'pending'",
      state,
      reason,
      by,
      this.now(),
      expiresAt,
      id,
    )
    return done.changes === 1
  }

  addGrant(grant: {
    id: string
    workerId: string
    kind: string
    name: string
    requestId?: string
    expiresAt: number
  }): void {
    this.insert('grants', {
      id: grant.id,
      worker_id: grant.workerId,
      kind: grant.kind,
      name: grant.name,
      request_id: grant.requestId ?? null,
      expires_at: grant.expiresAt,
      created_at: this.now(),
    })
  }

  /** Grants that are neither expired nor revoked. */
  activeGrants(workerId?: string): GrantRow[] {
    const now = this.now()
    return workerId
      ? this.all(
          'SELECT * FROM grants WHERE worker_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at',
          workerId,
          now,
        )
      : this.all(
          'SELECT * FROM grants WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at',
          now,
        )
  }

  revokeGrant(id: string): boolean {
    const done = this.run(
      'UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      this.now(),
      id,
    )
    return done.changes === 1
  }

  /** Revoking a node invalidates every grant held by its workers. */
  revokeGrantsOfNode(nodeId: string): number {
    return this.run(
      'UPDATE grants SET revoked_at = ? WHERE revoked_at IS NULL AND worker_id IN (SELECT id FROM workers WHERE node_id = ?)',
      this.now(),
      nodeId,
    ).changes
  }

  addApproval(approval: {
    id: string
    kind: ApprovalRow['kind']
    refId: string
    expiresAt: number
  }): void {
    this.insert('approvals', {
      id: approval.id,
      kind: approval.kind,
      ref_id: approval.refId,
      expires_at: approval.expiresAt,
      created_at: this.now(),
    })
  }

  /** Approvals nobody answered yet that have not expired: what waits on the operator. */
  openApprovals(): ApprovalRow[] {
    return this.all(
      'SELECT * FROM approvals WHERE used_at IS NULL AND expires_at > ? ORDER BY expires_at',
      this.now(),
    )
  }

  /** The chat message that carried an approval's buttons: it says what is asked and why. */
  approvalMessage(id: string): ChatRow | undefined {
    return this.get(
      "SELECT * FROM chat_messages WHERE direction = 'out' AND json_extract(meta_json, '$.approvalId') = ? ORDER BY received_at LIMIT 1",
      id,
    )
  }

  approval(id: string): ApprovalRow | undefined {
    return this.get('SELECT * FROM approvals WHERE id = ?', id)
  }

  /** Closes the open approvals of one request, once it was decided another way (by its id). */
  closeApprovals(kind: ApprovalRow['kind'], refId: string, by: string): void {
    this.run(
      'UPDATE approvals SET used_at = ?, used_by = ? WHERE kind = ? AND ref_id = ? AND used_at IS NULL',
      this.now(),
      by,
      kind,
      refId,
    )
  }

  /** Burns a one-time approval id. Returns false when it was used before or has expired. */
  useApproval(id: string, by: string): boolean {
    const now = this.now()
    const done = this.run(
      'UPDATE approvals SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?',
      now,
      by,
      id,
      now,
    )
    return done.changes === 1
  }

  // --- durable chat: inbox and outbox (PLAN 5.0) -----------------------------------------------

  /** Stores a message once: a second row with the same `dedupeId` is ignored (returns false). */
  addChatMessage(message: {
    id: string
    surface: string
    chatRef: string
    surfaceMsgId?: string
    direction: 'in' | 'out'
    operatorId?: string
    threadId?: string
    body: string
    dedupeId: string
    meta?: object
    /** Not sent before this time (quiet hours). */
    holdUntil?: number
  }): boolean {
    return this.tx(() => {
      if (this.get('SELECT 1 FROM chat_messages WHERE dedupe_id = ?', message.dedupeId))
        return false
      const bodyRef = this.addText(`txt_${message.id}`, message.body)
      return this.insert('chat_messages', {
        id: message.id,
        surface: message.surface,
        chat_ref: message.chatRef,
        surface_msg_id: message.surfaceMsgId ?? null,
        direction: message.direction,
        operator_id: message.operatorId ?? null,
        thread_id: message.threadId ?? null,
        body_ref: bodyRef,
        state: message.direction === 'in' ? 'received' : 'pending_send',
        dedupe_id: message.dedupeId,
        meta_json: JSON.stringify(message.meta ?? {}),
        hold_until: message.holdUntil ?? null,
        received_at: this.now(),
      })
    })
  }

  /** The text and details of a message known only after it was stored (a voice message). */
  setChatBody(id: string, body: string, meta: object): void {
    const row = this.chatMessage(id)
    if (!row) return
    const safe = this.redactor ? this.redactor.redact(body) : body
    this.tx(() => {
      this.run('UPDATE texts SET body = ? WHERE id = ?', safe, row.body_ref)
      this.run('UPDATE chat_messages SET meta_json = ? WHERE id = ?', JSON.stringify(meta), id)
    })
  }

  chatMessage(id: string): ChatRow | undefined {
    return this.get('SELECT * FROM chat_messages WHERE id = ?', id)
  }

  chatBySurfaceId(surface: string, chatRef: string, surfaceMsgId: string): ChatRow | undefined {
    return this.get(
      'SELECT * FROM chat_messages WHERE surface = ? AND chat_ref = ? AND surface_msg_id = ?',
      surface,
      chatRef,
      surfaceMsgId,
    )
  }

  /** Oldest first. */
  chatQueue(direction: 'in' | 'out', states: ChatRow['state'][]): ChatRow[] {
    const marks = states.map(() => '?').join(', ')
    return this.all(
      `SELECT * FROM chat_messages WHERE direction = ? AND state IN (${marks}) ORDER BY received_at, rowid`,
      direction,
      ...states,
    )
  }

  /** The next outgoing message that may be sent now; held ones (quiet hours) wait their time. */
  /** The oldest message due to be sent, on a surface not in `skip` (one backing off). */
  chatDue(skip: string[] = []): ChatRow | undefined {
    return this.get(
      `SELECT * FROM chat_messages WHERE direction = 'out' AND state IN ('sending', 'pending_send') AND (hold_until IS NULL OR hold_until <= ?) AND surface NOT IN (${skip.map(() => '?').join(', ')}) ORDER BY received_at, rowid LIMIT 1`,
      this.now(),
      ...skip,
    )
  }

  recentChat(chatRef: string, limit: number): ChatRow[] {
    return this.all<ChatRow>(
      'SELECT * FROM chat_messages WHERE chat_ref = ? ORDER BY received_at DESC, rowid DESC LIMIT ?',
      chatRef,
      limit,
    ).reverse()
  }

  setChat(
    id: string,
    fields: Partial<
      Pick<ChatRow, 'state' | 'acked_at' | 'sent_at' | 'thread_id' | 'surface_msg_id'>
    >,
  ): void {
    this.update('chat_messages', id, fields)
  }

  // --- web chats and projects (PLAN 5.18) ----------------------------------------------------------

  addWebChat(chat: {
    id: string
    targetKind: WebChatRow['target_kind']
    targetId?: string
    projectId?: string
  }): void {
    const now = this.now()
    this.insert('chats', {
      id: chat.id,
      target_kind: chat.targetKind,
      target_id: chat.targetId ?? null,
      project_id: chat.projectId ?? null,
      created_at: now,
      last_activity_at: now,
    })
  }

  webChat(id: string): WebChatRow | undefined {
    return this.get('SELECT * FROM chats WHERE id = ?', id)
  }

  webChatFor(
    kind: string,
    targetId: string | null,
    projectId: string | null,
  ): WebChatRow | undefined {
    return this.get(
      'SELECT * FROM chats WHERE target_kind = ? AND target_id IS ? AND project_id IS ? ORDER BY created_at LIMIT 1',
      kind,
      targetId,
      projectId,
    )
  }

  /** The newest thread opened from one chat on one surface. */
  lastThreadIn(surface: string, chatRef: string): ThreadRow | undefined {
    return this.get(
      'SELECT * FROM threads WHERE surface = ? AND chat_ref = ? ORDER BY seq DESC LIMIT 1',
      surface,
      chatRef,
    )
  }

  webChats(): WebChatRow[] {
    return this.all('SELECT * FROM chats ORDER BY last_activity_at DESC, rowid DESC')
  }

  setWebChatModel(id: string, model: string | null, effort: string | null): void {
    this.run('UPDATE chats SET model = ?, effort = ? WHERE id = ?', model, effort, id)
  }

  touchWebChat(id: string): void {
    this.run('UPDATE chats SET last_activity_at = ? WHERE id = ?', this.now(), id)
  }

  /** Every message of one chat on one surface, oldest first. */
  chatLog(surface: string, chatRef: string, limit = 500): ChatRow[] {
    return this.all<ChatRow>(
      'SELECT * FROM chat_messages WHERE surface = ? AND chat_ref = ? ORDER BY received_at DESC, rowid DESC LIMIT ?',
      surface,
      chatRef,
      limit,
    ).reverse()
  }

  /** The approval still open for a request, if any: what a web card answers with. */
  openApproval(kind: string, refId: string): ApprovalRow | undefined {
    return this.get(
      'SELECT * FROM approvals WHERE kind = ? AND ref_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1',
      kind,
      refId,
      this.now(),
    )
  }

  addProject(project: { id: string; repoUrl?: string; classification?: string }): boolean {
    return this.insert(
      'projects',
      {
        id: project.id,
        repo_url: project.repoUrl ?? null,
        classification: project.classification ?? null,
        created_at: this.now(),
      },
      true,
    )
  }

  project(id: string): ProjectRow | undefined {
    return this.get('SELECT * FROM projects WHERE id = ?', id)
  }

  projects(): ProjectRow[] {
    return this.all('SELECT * FROM projects ORDER BY archived_at IS NOT NULL, id')
  }

  setProject(
    id: string,
    fields: Partial<Pick<ProjectRow, 'repo_url' | 'classification' | 'archived_at'>>,
  ): void {
    this.update('projects', id, fields)
  }

  projectPins(id: string): { nodeIds: string[]; accountIds: string[] } {
    return {
      nodeIds: this.all<{ node_id: string }>(
        'SELECT node_id FROM project_nodes WHERE project_id = ? ORDER BY node_id',
        id,
      ).map((row) => row.node_id),
      accountIds: this.all<{ account_id: string }>(
        'SELECT account_id FROM project_accounts WHERE project_id = ? ORDER BY account_id',
        id,
      ).map((row) => row.account_id),
    }
  }

  pinProject(id: string, kind: 'node' | 'account', ref: string, on: boolean): boolean {
    const table = kind === 'node' ? 'project_nodes' : 'project_accounts'
    const column = kind === 'node' ? 'node_id' : 'account_id'
    const sql = on
      ? `INSERT OR IGNORE INTO ${table} (project_id, ${column}) VALUES (?, ?)`
      : `DELETE FROM ${table} WHERE project_id = ? AND ${column} = ?`
    return this.run(sql, id, ref).changes === 1
  }

  /** Every sign-in row: what the Accounts screen lists per node. */
  signIns(): SignInRow[] {
    return this.all('SELECT * FROM node_account_dirs ORDER BY node_id, account_id')
  }

  signIn(nodeId: string, accountId: string): SignInRow | undefined {
    return this.get(
      'SELECT * FROM node_account_dirs WHERE node_id = ? AND account_id = ?',
      nodeId,
      accountId,
    )
  }

  /** A sign-in started from the web: the device link and code wait here until it ends. */
  setSignIn(
    nodeId: string,
    accountId: string,
    fields: {
      state: SignInRow['sign_in_state']
      link?: string | null
      code?: string | null
      until?: number | null
    },
  ): void {
    const now = this.now()
    this.run(
      `INSERT INTO node_account_dirs (node_id, account_id, owner_id, dir_ref, logged_in, sign_in_state, sign_in_checked_at, sign_in_link, sign_in_code, sign_in_until)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
       ON CONFLICT (node_id, account_id) DO UPDATE SET sign_in_state = excluded.sign_in_state, sign_in_checked_at = excluded.sign_in_checked_at,
         sign_in_link = excluded.sign_in_link, sign_in_code = excluded.sign_in_code, sign_in_until = excluded.sign_in_until`,
      nodeId,
      accountId,
      OWNER,
      `accounts/${accountId}`,
      fields.state,
      now,
      fields.link ?? null,
      fields.code ?? null,
      fields.until ?? null,
    )
  }

  // --- threads --------------------------------------------------------------------------------

  addThread(thread: {
    id: string
    title: string
    surface?: string
    chatRef?: string
    openedByMessageId?: string
    project?: string
    requestJson: string
  }): ThreadRow {
    return this.tx(() => {
      const last = this.get<{ seq: number }>('SELECT max(seq) AS seq FROM threads')
      const now = this.now()
      this.insert('threads', {
        id: thread.id,
        seq: (last?.seq ?? 0) + 1,
        title: this.safe(thread.title),
        surface: thread.surface ?? null,
        chat_ref: thread.chatRef ?? null,
        state: 'open',
        opened_by_message_id: thread.openedByMessageId ?? null,
        project: thread.project ?? null,
        request_json: thread.requestJson,
        last_activity_at: now,
        created_at: now,
      })
      return this.thread(thread.id) as ThreadRow
    })
  }

  thread(id: string): ThreadRow | undefined {
    return this.get('SELECT * FROM threads WHERE id = ?', id)
  }

  threadBySeq(seq: number): ThreadRow | undefined {
    return this.get('SELECT * FROM threads WHERE seq = ?', seq)
  }

  threadByMessage(messageId: string): ThreadRow | undefined {
    return this.get('SELECT * FROM threads WHERE opened_by_message_id = ?', messageId)
  }

  /** The thread `threads.restart` opened to run this one again, the latest first. */
  threadRestartOf(threadId: string): ThreadRow | undefined {
    return this.get(
      "SELECT * FROM threads WHERE json_extract(request_json, '$.restartOf') = ? ORDER BY seq DESC",
      threadId,
    )
  }

  threadByTopic(surface: string, topicRef: string): ThreadRow | undefined {
    return this.get(
      'SELECT * FROM threads WHERE surface = ? AND chat_topic_ref = ? ORDER BY seq DESC',
      surface,
      topicRef,
    )
  }

  /**
   * The tasks of a project (`null`: work outside any project), newest first, each with its
   * latest worker's node, account, model and effort (PLAN 5.18, project task history).
   */
  projectTasks(
    project: string | null,
    filter: {
      states?: ThreadState[]
      nodeId?: string
      model?: string
      from?: number
      to?: number
      text?: string
      limit?: number
      offset?: number
    } = {},
  ): { rows: ProjectTaskRow[]; total: number } {
    const where = [project === null ? 't.project IS NULL' : 't.project = ?']
    const params: (string | number)[] = project === null ? [] : [project]
    if (filter.states?.length) {
      where.push(`t.state IN (${filter.states.map(() => '?').join(', ')})`)
      params.push(...filter.states)
    }
    if (filter.nodeId) {
      where.push('w.node_id = ?')
      params.push(filter.nodeId)
    }
    if (filter.model) {
      where.push('w.model = ?')
      params.push(filter.model)
    }
    if (filter.from !== undefined) {
      where.push('t.created_at >= ?')
      params.push(filter.from)
    }
    if (filter.to !== undefined) {
      where.push('t.created_at < ?')
      params.push(filter.to)
    }
    if (filter.text) {
      where.push("(t.title LIKE ? ESCAPE '\\' OR t.result_summary LIKE ? ESCAPE '\\')")
      const like = `%${filter.text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      params.push(like, like)
    }
    const from = `FROM threads t
      LEFT JOIN workers w ON w.id = (
        SELECT tw.worker_id FROM thread_workers tw JOIN workers x ON x.id = tw.worker_id
        WHERE tw.thread_id = t.id ORDER BY x.created_at DESC LIMIT 1)
      WHERE ${where.join(' AND ')}`
    const total = this.get<{ n: number }>(`SELECT count(*) AS n ${from}`, ...params)?.n ?? 0
    const rows = this.all<ProjectTaskRow>(
      `SELECT t.*, w.node_id, w.account_id, w.model, w.effort ${from} ORDER BY t.created_at DESC, t.seq DESC LIMIT ? OFFSET ?`,
      ...params,
      filter.limit ?? 50,
      filter.offset ?? 0,
    )
    return { rows, total }
  }

  /** The nodes and models a project's workers used, for the history's filter menus. */
  projectTaskFacets(project: string | null): { nodeIds: string[]; models: string[] } {
    const where = project === null ? 'project IS NULL' : 'project = ?'
    const params = project === null ? [] : [project]
    const column = (name: string) =>
      this.all<{ v: string }>(
        `SELECT DISTINCT ${name} AS v FROM workers WHERE ${where} AND ${name} IS NOT NULL ORDER BY v`,
        ...params,
      ).map((row) => row.v)
    return { nodeIds: column('node_id'), models: column('model') }
  }

  projectWorkerIds(project: string): string[] {
    return this.all<{ id: string }>('SELECT id FROM workers WHERE project = ?', project).map(
      (row) => row.id,
    )
  }

  /** How many tasks of a project are in each state. */
  projectTaskCounts(project: string | null): Partial<Record<ThreadState, number>> {
    const rows = this.all<{ state: ThreadState; n: number }>(
      `SELECT state, count(*) AS n FROM threads WHERE ${project === null ? 'project IS NULL' : 'project = ?'} GROUP BY state`,
      ...(project === null ? [] : [project]),
    )
    return Object.fromEntries(rows.map((row) => [row.state, row.n]))
  }

  threads(states?: ThreadState[]): ThreadRow[] {
    if (!states) return this.all('SELECT * FROM threads ORDER BY seq DESC LIMIT 100')
    const marks = states.map(() => '?').join(', ')
    return this.all(`SELECT * FROM threads WHERE state IN (${marks}) ORDER BY seq`, ...states)
  }

  setThread(
    id: string,
    fields: Partial<
      Pick<
        ThreadRow,
        | 'state'
        | 'note'
        | 'chat_topic_ref'
        | 'last_activity_at'
        | 'last_report_at'
        | 'result_summary'
        | 'ended_at'
        | 'request_json'
      >
    >,
  ): void {
    const safe = { ...fields }
    if (typeof safe.request_json === 'string') safe.request_json = this.safe(safe.request_json)
    if (typeof safe.result_summary === 'string')
      safe.result_summary = this.safe(safe.result_summary)
    if (typeof safe.note === 'string') safe.note = this.safe(safe.note)
    this.update('threads', id, safe)
  }

  addThreadWorker(threadId: string, workerId: string): void {
    this.insert('thread_workers', { thread_id: threadId, worker_id: workerId }, true)
  }

  threadWorkers(threadId: string): WorkerRow[] {
    return this.all(
      'SELECT w.* FROM workers w JOIN thread_workers t ON t.worker_id = w.id WHERE t.thread_id = ? ORDER BY w.created_at',
      threadId,
    )
  }

  // --- scheduled tasks (5.30) ---------------------------------------------------------------

  addScheduledTask(task: {
    id: string
    title: string
    requestJson: string
    node?: string
    capable: string[]
    maxAttempts: number
    retryMinutes: number
    surface?: string
    chatRef?: string
    openedByMessageId?: string
    createdBy: string
  }): ScheduledTaskRow {
    return this.tx(() => {
      const last = this.get<{ seq: number }>('SELECT max(seq) AS seq FROM scheduled_tasks')
      const now = this.now()
      this.insert('scheduled_tasks', {
        id: task.id,
        seq: (last?.seq ?? 0) + 1,
        title: task.title,
        request_json: task.requestJson,
        node: task.node ?? null,
        capable_json: JSON.stringify(task.capable),
        state: 'waiting',
        max_attempts: task.maxAttempts,
        retry_minutes: task.retryMinutes,
        next_attempt_at: now,
        surface: task.surface ?? null,
        chat_ref: task.chatRef ?? null,
        opened_by_message_id: task.openedByMessageId ?? null,
        created_by: task.createdBy,
        created_at: now,
      })
      return this.scheduledTask(task.id) as ScheduledTaskRow
    })
  }

  scheduledTask(id: string): ScheduledTaskRow | undefined {
    return this.get('SELECT * FROM scheduled_tasks WHERE id = ?', id)
  }

  scheduledTaskBySeq(seq: number): ScheduledTaskRow | undefined {
    return this.get('SELECT * FROM scheduled_tasks WHERE seq = ?', seq)
  }

  scheduledTaskByMessage(messageId: string): ScheduledTaskRow | undefined {
    return this.get('SELECT * FROM scheduled_tasks WHERE opened_by_message_id = ?', messageId)
  }

  /** With states, the oldest first; without, the latest 50. */
  scheduledTasks(states?: ScheduledState[]): ScheduledTaskRow[] {
    if (!states) return this.all('SELECT * FROM scheduled_tasks ORDER BY seq DESC LIMIT 50')
    const marks = states.map(() => '?').join(', ')
    return this.all(
      `SELECT * FROM scheduled_tasks WHERE state IN (${marks}) ORDER BY seq`,
      ...states,
    )
  }

  setScheduledTask(
    id: string,
    fields: Partial<
      Pick<
        ScheduledTaskRow,
        'state' | 'attempts' | 'next_attempt_at' | 'thread_id' | 'solution' | 'note' | 'ended_at'
      >
    >,
  ): void {
    this.update('scheduled_tasks', id, fields)
  }

  addScheduledAttempt(attempt: Omit<ScheduledAttemptRow, 'id' | 'ended_at'>): void {
    this.insert('scheduled_task_attempts', { ...attempt })
  }

  /** Closes the attempt that started a thread, with what came of it. */
  endScheduledAttempt(
    taskId: string,
    threadId: string,
    outcome: AttemptOutcome,
    reason: string | null,
  ): void {
    this.run(
      "UPDATE scheduled_task_attempts SET outcome = ?, reason = ?, ended_at = ? WHERE task_id = ? AND thread_id = ? AND outcome = 'started'",
      outcome,
      reason === null ? null : this.safe(reason),
      this.now(),
      taskId,
      threadId,
    )
  }

  lastScheduledAttempt(taskId: string): ScheduledAttemptRow | undefined {
    return this.get(
      'SELECT * FROM scheduled_task_attempts WHERE task_id = ? ORDER BY n DESC LIMIT 1',
      taskId,
    )
  }

  scheduledAttempts(taskId: string): ScheduledAttemptRow[] {
    return this.all('SELECT * FROM scheduled_task_attempts WHERE task_id = ? ORDER BY n', taskId)
  }

  threadOfWorker(workerId: string): ThreadRow | undefined {
    return this.get(
      'SELECT t.* FROM threads t JOIN thread_workers w ON w.thread_id = t.id WHERE w.worker_id = ?',
      workerId,
    )
  }

  // --- profiles: saved presets, never an authority of their own -------------------------------

  addProfile(profile: {
    id: string
    name: string
    accountId: string
    tier: string
    /** Scope fields besides the tier: fsRoots, network, secrets, tools. */
    capabilities?: Record<string, string[]>
    nodes: string[]
  }): void {
    this.insert('profiles', {
      id: profile.id,
      name: profile.name,
      account_id: profile.accountId,
      tier: profile.tier,
      capabilities_json: JSON.stringify(profile.capabilities ?? {}),
      allowed_nodes_json: JSON.stringify(profile.nodes),
    })
  }

  /** A profile resolved into the request fields it fills in (PLAN 5.5b). It grants nothing. */
  profileRequest(
    name: string,
  ): { account: string; nodes: string[]; scope: Record<string, unknown> } | undefined {
    const profile = this.profile(name)
    if (!profile) return undefined
    return {
      account: profile.account_id,
      nodes: JSON.parse(profile.allowed_nodes_json) as string[],
      scope: { ...JSON.parse(profile.capabilities_json), tier: profile.tier },
    }
  }

  profile(name: string): ProfileRow | undefined {
    return this.get('SELECT * FROM profiles WHERE name = ?', name)
  }

  profiles(): ProfileRow[] {
    return this.all('SELECT * FROM profiles ORDER BY name')
  }

  deleteProfile(name: string): boolean {
    return this.run('DELETE FROM profiles WHERE name = ?', name).changes === 1
  }

  setWorkerToken(workerId: string, tokenHash: string): void {
    this.run('UPDATE workers SET mcp_token_hash = ? WHERE id = ?', tokenHash, workerId)
  }

  workerTokenHash(workerId: string): string | undefined {
    return (
      this.get<{ mcp_token_hash: string | null }>(
        'SELECT mcp_token_hash FROM workers WHERE id = ?',
        workerId,
      )?.mcp_token_hash ?? undefined
    )
  }

  // --- loops (PLAN 5.14) -------------------------------------------------------------------------

  addLoop(loop: {
    id: string
    name: string
    project: string
    queueJson: string
    nodeId?: string
    accountId?: string
    scopeJson: string
    budgetJson: string
    reportAt: string
    state: LoopRow['state']
    note?: string
    approvedBy?: string
    createdBy: string
  }): void {
    this.insert('loops', {
      id: loop.id,
      name: loop.name,
      project: loop.project,
      queue_json: loop.queueJson,
      node_id: loop.nodeId ?? null,
      account_id: loop.accountId ?? null,
      scope_json: loop.scopeJson,
      budget_json: loop.budgetJson,
      report_at: loop.reportAt,
      state: loop.state,
      note: loop.note ?? null,
      approved_by: loop.approvedBy ?? null,
      created_by: loop.createdBy,
      created_at: this.now(),
    })
  }

  loop(id: string): LoopRow | undefined {
    return this.get('SELECT * FROM loops WHERE id = ? OR name = ?', id, id)
  }

  loops(states?: LoopRow['state'][]): LoopRow[] {
    if (!states) return this.all('SELECT * FROM loops ORDER BY created_at')
    const marks = states.map(() => '?').join(', ')
    return this.all(`SELECT * FROM loops WHERE state IN (${marks}) ORDER BY created_at`, ...states)
  }

  setLoop(
    id: string,
    fields: Partial<
      Pick<
        LoopRow,
        | 'state'
        | 'note'
        | 'approved_by'
        | 'backoff_until'
        | 'backoff_since'
        | 'backoff_step'
        | 'backoff_ms'
        | 'failures'
        | 'reported_at'
      >
    >,
  ): void {
    this.update('loops', id, fields)
  }

  /**
   * Adds a task row. For a claim (`state: claimed`) it returns false when another loop holds
   * the same item of the same queue: the database, not the caller, decides who got it.
   */
  addLoopTask(task: {
    id: string
    loopId: string
    queueKey: string
    sourceRef?: string
    title: string
    state: LoopTaskRow['state']
    workerId?: string | null
    summary?: string
    claimedAt?: number | null
    endedAt?: number
    createdAt?: number
  }): boolean {
    try {
      return this.insert('loop_tasks', {
        id: task.id,
        loop_id: task.loopId,
        queue_key: task.queueKey,
        source_ref: task.sourceRef ?? null,
        title: task.title,
        state: task.state,
        worker_id: task.workerId ?? null,
        result_summary: task.summary ?? null,
        claimed_at: task.claimedAt ?? (task.state === 'claimed' ? this.now() : null),
        ended_at: task.endedAt ?? null,
        created_at: task.createdAt ?? this.now(),
      })
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return false
      throw error
    }
  }

  loopTask(id: string): LoopTaskRow | undefined {
    return this.get('SELECT * FROM loop_tasks WHERE id = ?', id)
  }

  loopTasks(loopId: string, states?: LoopTaskRow['state'][]): LoopTaskRow[] {
    if (!states) {
      return this.all(
        'SELECT * FROM loop_tasks WHERE loop_id = ? ORDER BY created_at, rowid',
        loopId,
      )
    }
    const marks = states.map(() => '?').join(', ')
    return this.all(
      `SELECT * FROM loop_tasks WHERE loop_id = ? AND state IN (${marks}) ORDER BY created_at, rowid`,
      loopId,
      ...states,
    )
  }

  loopTaskOfWorker(workerId: string): LoopTaskRow | undefined {
    return this.get('SELECT * FROM loop_tasks WHERE worker_id = ?', workerId)
  }

  /** Items of a queue that some loop holds right now, or that were finished before. */
  takenRefs(queueKey: string, states: LoopTaskRow['state'][]): string[] {
    const marks = states.map(() => '?').join(', ')
    return this.all<{ source_ref: string }>(
      `SELECT source_ref FROM loop_tasks WHERE queue_key = ? AND source_ref IS NOT NULL AND state IN (${marks})`,
      queueKey,
      ...states,
    ).map((row) => row.source_ref)
  }

  setLoopTask(
    id: string,
    fields: Partial<
      Pick<LoopTaskRow, 'state' | 'worker_id' | 'result_summary' | 'claimed_at' | 'ended_at'>
    >,
  ): void {
    this.update('loop_tasks', id, fields)
  }

  /** Workers started by loops that hold a slot on a node. */
  loopWorkersOnNode(nodeId: string): number {
    const row = this.get<{ n: number }>(
      "SELECT count(*) AS n FROM workers WHERE node_id = ? AND loop_id IS NOT NULL AND state IN ('starting', 'running')",
      nodeId,
    )
    return row?.n ?? 0
  }

  /** Attempts of a loop that ended at or after `since`, oldest first. */
  loopTasksEnded(loopId: string, since: number): LoopTaskRow[] {
    return this.all(
      'SELECT * FROM loop_tasks WHERE loop_id = ? AND ended_at >= ? ORDER BY ended_at, rowid',
      loopId,
      since,
    )
  }

  /** How many tasks a loop started at or after `since`. */
  loopTasksStarted(loopId: string, since: number): number {
    const row = this.get<{ n: number }>(
      'SELECT count(*) AS n FROM loop_tasks WHERE loop_id = ? AND claimed_at >= ?',
      loopId,
      since,
    )
    return row?.n ?? 0
  }

  /** How many attempts of a loop are in each state. */
  loopTaskCounts(loopId: string): Partial<Record<LoopTaskRow['state'], number>> {
    const rows = this.all<{ state: LoopTaskRow['state']; n: number }>(
      'SELECT state, count(*) AS n FROM loop_tasks WHERE loop_id = ? GROUP BY state',
      loopId,
    )
    return Object.fromEntries(rows.map((row) => [row.state, row.n]))
  }

  /** The latest attempt of a loop that ended and left something to read. */
  lastLoopHandoff(loopId: string): LoopTaskRow | undefined {
    return this.get(
      "SELECT * FROM loop_tasks WHERE loop_id = ? AND ended_at IS NOT NULL AND result_summary IS NOT NULL AND result_summary <> '' ORDER BY ended_at DESC, rowid DESC LIMIT 1",
      loopId,
    )
  }

  dropLoopTask(id: string): void {
    this.run('DELETE FROM loop_tasks WHERE id = ?', id)
  }

  /** What the provider reported for the tasks a loop's workers finished since `since`. */
  loopUsage(loopId: string, since: number): string[] {
    return this.all<{ usage_json: string }>(
      'SELECT t.usage_json FROM tasks t JOIN workers w ON w.id = t.worker_id WHERE w.loop_id = ? AND t.ended_at >= ? AND t.usage_json IS NOT NULL',
      loopId,
      since,
    ).map((row) => row.usage_json)
  }

  // --- settings (PLAN 5.16) --------------------------------------------------------------------

  setting(scopeKind: string, scopeId: string, key: string): SettingRow | undefined {
    return this.get(
      'SELECT * FROM settings WHERE scope_kind = ? AND scope_id = ? AND key = ?',
      scopeKind,
      scopeId,
      key,
    )
  }

  /** Every override, most general first. */
  settingRows(): SettingRow[] {
    return this.all('SELECT * FROM settings ORDER BY scope_kind, scope_id, key')
  }

  putSetting(
    scopeKind: string,
    scopeId: string,
    key: string,
    valueJson: string,
    updatedBy: string,
  ): void {
    this.run(
      'INSERT INTO settings (owner_id, scope_kind, scope_id, key, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (scope_kind, scope_id, key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
      OWNER,
      scopeKind,
      scopeId,
      key,
      this.safe(valueJson),
      updatedBy,
      this.now(),
    )
  }

  deleteSetting(scopeKind: string, scopeId: string, key: string): void {
    this.run(
      'DELETE FROM settings WHERE scope_kind = ? AND scope_id = ? AND key = ?',
      scopeKind,
      scopeId,
      key,
    )
  }

  // --- connections (PLAN 5.15) -------------------------------------------------------------------

  addConnection(connection: {
    id: string
    kind: string
    service: string
    label: string
    classification?: string
    brandsOutput: string
    brandNote?: string
    writeRouteId?: string
    configJson: string
  }): void {
    this.insert('connections', {
      id: connection.id,
      kind: connection.kind,
      service: connection.service,
      label: connection.label,
      classification: connection.classification ?? null,
      brands_output: connection.brandsOutput,
      brand_note: connection.brandNote ?? null,
      write_route_id: connection.writeRouteId ?? null,
      config_json: connection.configJson,
      created_at: this.now(),
    })
  }

  connection(id: string): ConnectionRow | undefined {
    return this.get('SELECT * FROM connections WHERE id = ?', id)
  }

  connections(): ConnectionRow[] {
    return this.all('SELECT * FROM connections ORDER BY id')
  }

  setConnection(
    id: string,
    fields: Partial<
      Pick<ConnectionRow, 'brands_output' | 'brand_note' | 'write_route_id' | 'classification'>
    >,
  ): void {
    this.update('connections', id, fields)
  }

  setConnectionProjects(id: string, projects: string[]): void {
    this.run('UPDATE connections SET projects_json = ? WHERE id = ?', JSON.stringify(projects), id)
  }

  setConnectionConfig(id: string, configJson: string, state?: string): void {
    this.update('connections', id, { config_json: configJson, ...(state ? { state } : {}) })
  }

  setConnectionState(id: string, state: string): void {
    this.update('connections', id, { state })
  }

  addActionCard(
    row: Omit<ActionCardRow, 'owner_id' | 'state' | 'result' | 'used_at' | 'created_at'>,
  ): void {
    this.insert('action_cards', { ...row, created_at: this.now() })
  }

  actionCard(id: string): ActionCardRow | undefined {
    return this.get('SELECT * FROM action_cards WHERE id = ?', id)
  }

  /** Marks an open card used; false when it was used already. */
  takeActionCard(id: string): boolean {
    return (
      this.run(
        "UPDATE action_cards SET state = 'used', used_at = ? WHERE id = ? AND state = 'open'",
        this.now(),
        id,
      ).changes === 1
    )
  }

  /** Gives back a card whose answers were refused before anything was done with them. */
  reopenActionCard(id: string): void {
    this.run(
      "UPDATE action_cards SET state = 'open', used_at = NULL WHERE id = ? AND state = 'used'",
      id,
    )
  }

  finishActionCard(id: string, state: 'done' | 'failed', result: string): void {
    this.update('action_cards', id, { state, result: result.slice(0, 2000) })
  }

  addOAuthState(row: Omit<OAuthStateRow, 'used_at' | 'created_at' | 'owner_id'>): void {
    this.insert('oauth_states', { ...row, created_at: this.now() })
  }

  /** Marks a state used and returns it, once: a second call for the same state finds nothing. */
  takeOAuthState(stateHash: string): OAuthStateRow | undefined {
    const row = this.get<OAuthStateRow>(
      'SELECT * FROM oauth_states WHERE state_hash = ? AND used_at IS NULL',
      stateHash,
    )
    if (!row) return undefined
    const taken = this.run(
      'UPDATE oauth_states SET used_at = ? WHERE state_hash = ? AND used_at IS NULL',
      this.now(),
      stateHash,
    )
    return taken.changes === 1 ? row : undefined
  }

  deleteConnection(id: string): boolean {
    this.run('UPDATE connections SET write_route_id = NULL WHERE write_route_id = ?', id)
    return this.run('DELETE FROM connections WHERE id = ?', id).changes === 1
  }

  connectionAccounts(id: string): string[] {
    return this.all<{ account_id: string }>(
      'SELECT account_id FROM connection_accounts WHERE connection_id = ? ORDER BY account_id',
      id,
    ).map((row) => row.account_id)
  }

  connectionNodes(id: string): string[] {
    return this.all<{ node_id: string }>(
      'SELECT node_id FROM connection_nodes WHERE connection_id = ? ORDER BY node_id',
      id,
    ).map((row) => row.node_id)
  }

  setConnectionAccounts(id: string, accountIds: string[]): void {
    this.run('DELETE FROM connection_accounts WHERE connection_id = ?', id)
    for (const accountId of new Set(accountIds)) {
      this.insert('connection_accounts', { connection_id: id, account_id: accountId })
    }
  }

  setConnectionNodes(id: string, nodeIds: string[]): void {
    this.run('DELETE FROM connection_nodes WHERE connection_id = ?', id)
    for (const nodeId of new Set(nodeIds)) {
      this.insert('connection_nodes', { connection_id: id, node_id: nodeId })
    }
  }

  // --- writes that wait for a route (PLAN 5.17) -------------------------------------------------

  addPendingWrite(write: {
    id: string
    threadId?: string
    workerId: string
    service: string
    summary: string
  }): void {
    this.insert('pending_writes', {
      id: write.id,
      thread_id: write.threadId ?? null,
      worker_id: write.workerId,
      service: write.service,
      summary: write.summary,
      state: 'waiting',
      created_at: this.now(),
    })
  }

  pendingWrites(filter: { workerId?: string; service?: string } = {}): PendingWriteRow[] {
    const where = ["state = 'waiting'"]
    const params: string[] = []
    if (filter.workerId) {
      where.push('worker_id = ?')
      params.push(filter.workerId)
    }
    if (filter.service) {
      where.push('service = ?')
      params.push(filter.service)
    }
    return this.all(
      `SELECT * FROM pending_writes WHERE ${where.join(' AND ')} ORDER BY created_at, rowid`,
      ...params,
    )
  }

  resolvePendingWrite(id: string, state: 'retried' | 'dropped'): void {
    this.run(
      "UPDATE pending_writes SET state = ?, resolved_at = ? WHERE id = ? AND state = 'waiting'",
      state,
      this.now(),
      id,
    )
  }

  // --- web sign-in (PLAN 5.9) -------------------------------------------------------------------

  addWebLogin(tokenHash: string, operatorId: string, expiresAt: number): void {
    this.insert('web_logins', {
      token_hash: tokenHash,
      operator_id: operatorId,
      expires_at: expiresAt,
    })
  }

  /** A login link's state without using it: a preview or prefetch must not burn it. */
  webLoginState(tokenHash: string): 'valid' | 'expired' | 'used' | undefined {
    const row = this.get<{ used_at: number | null; expires_at: number }>(
      'SELECT used_at, expires_at FROM web_logins WHERE token_hash = ?',
      tokenHash,
    )
    if (!row) return undefined
    if (row.used_at !== null) return 'used'
    return row.expires_at > this.now() ? 'valid' : 'expired'
  }

  /** Burns a login link. Returns its operator once, and only before it expires. */
  useWebLogin(tokenHash: string): string | undefined {
    const used = this.run(
      'UPDATE web_logins SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
      this.now(),
      tokenHash,
      this.now(),
    )
    if (used.changes !== 1) return undefined
    return this.get<{ operator_id: string }>(
      'SELECT operator_id FROM web_logins WHERE token_hash = ?',
      tokenHash,
    )?.operator_id
  }

  addWebSession(idHash: string, operatorId: string, csrf: string, expiresAt: number): void {
    this.insert('web_sessions', {
      id_hash: idHash,
      operator_id: operatorId,
      csrf,
      created_at: this.now(),
      expires_at: expiresAt,
    })
  }

  webSession(idHash: string): { operator_id: string; csrf: string } | undefined {
    return this.get(
      'SELECT operator_id, csrf FROM web_sessions WHERE id_hash = ? AND expires_at > ?',
      idHash,
      this.now(),
    )
  }

  addPasskey(row: Omit<PasskeyRow, 'owner_id' | 'sign_count' | 'last_used_at'>): void {
    this.insert('web_passkeys', { ...row, sign_count: 0 })
  }

  passkey(id: string): PasskeyRow | undefined {
    return this.get('SELECT * FROM web_passkeys WHERE id = ?', id)
  }

  passkeys(): PasskeyRow[] {
    return this.all('SELECT * FROM web_passkeys ORDER BY created_at')
  }

  usePasskey(id: string, signCount: number): void {
    this.run(
      'UPDATE web_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?',
      signCount,
      this.now(),
      id,
    )
  }

  removePasskey(id: string): number {
    return this.run('DELETE FROM web_passkeys WHERE id = ?', id).changes
  }

  /** The operator's theme: `light`, `dark` or `system` (PLAN 5.27). */
  theme(operatorId: string): string {
    return (
      this.get<{ theme: string }>(
        'SELECT theme FROM operator_prefs WHERE operator_id = ?',
        operatorId,
      )?.theme ?? 'system'
    )
  }

  setTheme(operatorId: string, theme: string): void {
    this.run(
      `INSERT INTO operator_prefs (operator_id, theme, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (operator_id) DO UPDATE SET theme = excluded.theme, updated_at = excluded.updated_at`,
      operatorId,
      theme,
      this.now(),
    )
  }

  /** Whether the operator keeps the sidebar usage meter open (PLAN 5.24); closed by default. */
  usageOpen(operatorId: string): boolean {
    return (
      this.get<{ usage_open: number }>(
        'SELECT usage_open FROM operator_prefs WHERE operator_id = ?',
        operatorId,
      )?.usage_open === 1
    )
  }

  setUsageOpen(operatorId: string, open: boolean): void {
    this.run(
      `INSERT INTO operator_prefs (operator_id, usage_open, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (operator_id) DO UPDATE SET usage_open = excluded.usage_open, updated_at = excluded.updated_at`,
      operatorId,
      open ? 1 : 0,
      this.now(),
    )
  }

  addPushSubscription(endpoint: string, p256dh: string, auth: string): void {
    this.run('DELETE FROM web_push WHERE endpoint = ?', endpoint)
    this.insert('web_push', { endpoint, p256dh, auth, created_at: this.now() })
  }

  pushSubscriptions(): Array<{
    endpoint: string
    p256dh: string
    auth: string
    created_at: number
  }> {
    return this.all('SELECT endpoint, p256dh, auth, created_at FROM web_push ORDER BY created_at')
  }

  removePushSubscription(endpoint: string): number {
    return this.run('DELETE FROM web_push WHERE endpoint = ?', endpoint).changes
  }

  /** Open web sessions, newest first. Only times: the ids are hashes and stay here. */
  webSessions(): Array<{ created_at: number; expires_at: number }> {
    return this.all(
      'SELECT created_at, expires_at FROM web_sessions WHERE expires_at > ? ORDER BY created_at DESC',
      this.now(),
    )
  }

  /** Ends one session, or every session when no id is given. Old links and sessions go too. */
  endWebSessions(idHash?: string): number {
    // Signing out everywhere also kills links not opened yet: a leaked one would sign in again.
    if (idHash) {
      this.run('DELETE FROM web_logins WHERE expires_at <= ? OR used_at IS NOT NULL', this.now())
    } else this.run('DELETE FROM web_logins')
    this.run('DELETE FROM web_sessions WHERE expires_at <= ?', this.now())
    return idHash
      ? this.run('DELETE FROM web_sessions WHERE id_hash = ?', idHash).changes
      : this.run('DELETE FROM web_sessions').changes
  }

  /** What the operator wrote in a thread: the message that opened it and the follow-ups. */
  threadMessages(threadId: string, openedBy: string | null): ChatRow[] {
    return this.all(
      "SELECT * FROM chat_messages WHERE direction = 'in' AND (thread_id = ? OR id = ?) ORDER BY received_at, rowid",
      threadId,
      openedBy ?? '',
    )
  }

  // --- artifacts (PLAN 5.12): metadata only, the content stays on the nodes ----------------------

  artifact(id: string): ArtifactRow | undefined {
    return this.get('SELECT * FROM artifacts WHERE id = ?', id)
  }

  /** Newest first. `nodeId` keeps the artifacts with a copy on that node. */
  artifactList(
    filter: { workerIds?: string[]; nodeId?: string; limit?: number } = {},
  ): ArtifactRow[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.workerIds) {
      where.push(`worker_id IN (${filter.workerIds.map(() => '?').join(', ') || 'NULL'})`)
      params.push(...filter.workerIds)
    }
    if (filter.nodeId) {
      where.push('id IN (SELECT artifact_id FROM artifact_copies WHERE node_id = ?)')
      params.push(filter.nodeId)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    return this.all(
      `SELECT * FROM artifacts ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...params,
      filter.limit ?? 100,
    )
  }

  addArtifact(row: Omit<ArtifactRow, 'owner_id' | 'deleted_at'>): void {
    this.insert('artifacts', row)
  }

  setArtifact(
    id: string,
    fields: Partial<Omit<ArtifactRow, 'id' | 'owner_id' | 'origin_node_id' | 'worker_id'>>,
  ): void {
    this.update('artifacts', id, fields)
  }

  /** Live artifacts whose retention ran out. */
  artifactsExpired(now: number): ArtifactRow[] {
    return this.all(
      "SELECT * FROM artifacts WHERE expires_at IS NOT NULL AND expires_at <= ? AND state NOT IN ('expired', 'deleted')",
      now,
    )
  }

  artifactCopies(artifactId: string): CopyRow[] {
    return this.all(
      'SELECT * FROM artifact_copies WHERE artifact_id = ? ORDER BY verified_at',
      artifactId,
    )
  }

  copiesOnNode(nodeId: string): CopyRow[] {
    return this.all('SELECT * FROM artifact_copies WHERE node_id = ?', nodeId)
  }

  putCopy(artifactId: string, nodeId: string, pathRef: string): void {
    this.run(
      'INSERT INTO artifact_copies (artifact_id, node_id, owner_id, path_ref, verified_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (artifact_id, node_id) DO UPDATE SET path_ref = excluded.path_ref, verified_at = excluded.verified_at',
      artifactId,
      nodeId,
      OWNER,
      pathRef,
      this.now(),
    )
  }

  dropCopy(artifactId: string, nodeId: string): boolean {
    return (
      this.run(
        'DELETE FROM artifact_copies WHERE artifact_id = ? AND node_id = ?',
        artifactId,
        nodeId,
      ).changes === 1
    )
  }

  addTransfer(row: Omit<TransferRow, 'owner_id' | 'attempts' | 'finished_at' | 'reason'>): void {
    this.insert('transfers', row)
  }

  transfer(id: string): TransferRow | undefined {
    return this.get('SELECT * FROM transfers WHERE id = ?', id)
  }

  /** Oldest first. */
  transferList(
    filter: { states?: TransferRow['state'][]; artifactId?: string } = {},
  ): TransferRow[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.states) {
      where.push(`state IN (${filter.states.map(() => '?').join(', ')})`)
      params.push(...filter.states)
    }
    if (filter.artifactId) {
      where.push('artifact_id = ?')
      params.push(filter.artifactId)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    return this.all(`SELECT * FROM transfers ${clause} ORDER BY created_at, rowid`, ...params)
  }

  setTransfer(
    id: string,
    fields: Partial<
      Pick<TransferRow, 'state' | 'chunks_done_bitmap' | 'attempts' | 'reason' | 'finished_at'>
    >,
  ): void {
    this.update('transfers', id, fields)
  }

  // --- shared context (PLAN 5.13): the index of the note files ---------------------------------

  contextNote(path: string): ContextNoteRow | undefined {
    return this.get('SELECT * FROM context_notes WHERE path = ?', path)
  }

  /** Newest first. */
  contextNotes(
    filter: { prefix?: string; project?: string; workerId?: string } = {},
  ): ContextNoteRow[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.prefix) {
      where.push('substr(path, 1, ?) = ?')
      params.push(filter.prefix.length, filter.prefix)
    }
    if (filter.project) {
      where.push('project = ?')
      params.push(filter.project)
    }
    if (filter.workerId) {
      where.push('worker_id = ?')
      params.push(filter.workerId)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    return this.all(
      `SELECT * FROM context_notes ${clause} ORDER BY updated_at DESC, rowid DESC`,
      ...params,
    )
  }

  /** Adds or replaces the index entry of one note, with its searchable text. */
  putContextNote(row: Omit<ContextNoteRow, 'owner_id'>, body: string): void {
    this.tx(() => {
      this.run('DELETE FROM context_notes WHERE path = ?', row.path)
      this.run('DELETE FROM context_fts WHERE note_id = ?', row.id)
      this.insert('context_notes', row)
      this.run(
        'INSERT INTO context_fts (note_id, title, summary, body) VALUES (?, ?, ?, ?)',
        row.id,
        this.safe(row.title),
        this.safe(row.summary),
        this.safe(body),
      )
    })
  }

  dropContextNote(path: string): void {
    const row = this.contextNote(path)
    if (!row) return
    this.tx(() => {
      this.run('DELETE FROM context_notes WHERE id = ?', row.id)
      this.run('DELETE FROM context_fts WHERE note_id = ?', row.id)
    })
  }

  /** Every match of an FTS5 query, best first, with a snippet of where it matched. */
  contextSearch(match: string): (ContextNoteRow & { snippet: string })[] {
    return this.all(
      "SELECT n.*, snippet(context_fts, 3, '', '', ' ... ', 16) AS snippet FROM context_fts JOIN context_notes n ON n.id = context_fts.note_id WHERE context_fts MATCH ? ORDER BY bm25(context_fts, 0, 5, 2, 1)",
      match,
    )
  }

  addContextConflict(row: Omit<ContextConflictRow, 'owner_id'>): void {
    this.insert('context_conflicts', row)
  }

  contextConflicts(state?: ContextConflictRow['state']): ContextConflictRow[] {
    return state
      ? this.all('SELECT * FROM context_conflicts WHERE state = ? ORDER BY created_at', state)
      : this.all('SELECT * FROM context_conflicts ORDER BY created_at')
  }

  resolveContextConflicts(incomingRef: string): void {
    this.run(
      "UPDATE context_conflicts SET state = 'resolved' WHERE incoming_ref = ? AND state = 'open'",
      incomingRef,
    )
  }
}

export interface ArtifactRow {
  id: string
  owner_id: string
  kind: string
  name: string
  size: number
  sha256: string
  worker_id: string
  task_id: string | null
  account_id: string
  origin_node_id: string
  home_node_id: string | null
  classification: string
  rule_json: string
  retention_json: string
  restricted: number
  final: number
  state: 'local' | 'moving' | 'homed' | 'expired' | 'deleted'
  created_at: number
  expires_at: number | null
  deleted_at: number | null
}

export interface CopyRow {
  artifact_id: string
  node_id: string
  path_ref: string
  verified_at: number
}

export interface TransferRow {
  id: string
  owner_id: string
  artifact_id: string
  src_node_id: string
  dst_node_id: string
  mode: 'move' | 'copy'
  /** committed: the destination verified its copy; a move still deletes the source copy. */
  state:
    | 'queued'
    | 'running'
    | 'committed'
    | 'done'
    | 'failed'
    | 'refused'
    | 'cancelled'
    | 'expired'
  chunk_size: number
  chunks_total: number
  chunks_done_bitmap: string
  attempts: number
  reason: string | null
  requested_by: string
  created_at: number
  expires_at: number
  finished_at: number | null
}

export interface ActionCardRow {
  id: string
  owner_id: string
  kind: string
  params_json: string
  surface: string
  chat_ref: string
  operator_id: string
  created_by: string
  state: 'open' | 'used' | 'done' | 'failed' | 'expired'
  result: string | null
  expires_at: number
  used_at: number | null
  created_at: number
}

export interface OAuthStateRow {
  state_hash: string
  owner_id: string
  connection_id: string
  operator_id: string
  verifier: string
  redirect_uri: string
  expires_at: number
  used_at: number | null
  created_at: number
}

export interface ConnectionRow {
  id: string
  kind: 'mcp-stdio' | 'mcp-http' | 'api' | 'cli'
  service: string
  label: string
  classification: string | null
  credential_mode: string
  pinned: number
  brands_output: 'no' | 'yes' | 'unknown'
  brand_note: string | null
  write_route_id: string | null
  config_json: string
  projects_json: string
  state: string
  created_at: number
}

export interface PendingWriteRow {
  id: string
  thread_id: string | null
  worker_id: string
  service: string
  summary: string
  state: 'waiting' | 'retried' | 'dropped'
  created_at: number
  resolved_at: number | null
}

export interface ContextNoteRow {
  id: string
  owner_id: string
  path: string
  classification: string | null
  project: string | null
  status: string | null
  title: string
  summary: string
  version: number
  author: string
  worker_id: string | null
  /** JSON array of the front matter's tags, or null. */
  tags_json: string | null
  hash: string
  updated_at: number
}

export interface ContextConflictRow {
  id: string
  owner_id: string
  note_id: string
  base_version: number | null
  incoming_ref: string
  author: string
  state: 'open' | 'resolved'
  created_at: number
}

export interface WebChatRow {
  id: string
  owner_id: string
  target_kind: 'master' | 'thread' | 'node'
  target_id: string | null
  project_id: string | null
  created_at: number
  last_activity_at: number
  /** Node chats: the pair the next agent there starts with. */
  model: string | null
  effort: string | null
}

export interface ProjectRow {
  id: string
  owner_id: string
  repo_url: string | null
  classification: string | null
  created_at: number
  archived_at: number | null
}

export interface SignInRow {
  node_id: string
  account_id: string
  dir_ref: string
  logged_in: number
  last_login_at: number | null
  sign_in_state: 'signed_in' | 'expired' | 'not_signed_in' | 'pending'
  sign_in_checked_at: number | null
  expires_at: number | null
  sign_in_link: string | null
  sign_in_code: string | null
  sign_in_until: number | null
}
