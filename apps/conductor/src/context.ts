import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { type Logger, newId, type Redactor, sha256Hex } from '@fleetmind/core'
import { z } from 'zod'
import type { AccountCaps, Accounts } from './accounts.js'
import type { Actor, Capability } from './capabilities.js'
import type { CommandContext } from './commands.js'
import type { Config } from './config.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { ContextNoteRow, Store, WorkerRow } from './store.js'

/** What a list or a search shows of a note. */
export interface NoteMeta {
  /** Relative to the store, for example `projects/site/hub.md`. Also the note's id. */
  path: string
  title: string
  summary: string
  project?: string
  /** Unset for a store without classifications: `context.mapping` decides then. */
  classification?: string
  status?: string
  updated: number
  author?: string
  version?: number
  /** The job a handoff belongs to. */
  workerId?: string
  tags?: string[]
}

export interface Note extends NoteMeta {
  body: string
}

export interface Hit extends NoteMeta {
  snippet: string
}

/** A new entry. Agents only ever add; nothing they write replaces a note. */
export interface NewNote {
  folder: 'inbox' | 'handoffs'
  title: string
  summary: string
  body: string
  project?: string
  classification: string
  author: string
  workerId?: string
  /** The note this entry proposes to change. */
  edits?: string
  baseVersion?: number
}

/**
 * A store of notes (PLAN 5.13). It knows nothing about who asks: the scoping in `Context`
 * wraps every provider, so a store with no notion of classification can still be used.
 */
export interface ContextProvider {
  /** The rules of this store and every note in it. */
  context(): { rules: string; notes: NoteMeta[] }
  /** Best first. `allow` runs before ranking and limiting: a refused note never counts. */
  search(query: string, allow: (note: NoteMeta) => boolean, limit: number): Hit[]
  read(path: string): Note | undefined
  /** Writes a new entry under `inbox/` or `handoffs/` with a unique name. */
  capture(note: NewNote): NoteMeta
  /** Handoffs of a project, newest first. */
  listHandoffs(project: string): NoteMeta[]
  /** Moves an inbox entry to a canonical place (the operator's command). */
  promote?(from: string, to: string, author: string): NoteMeta
}

// --- notes as files ------------------------------------------------------------------------------

const PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.md$/

/** The path when it is a well-formed relative note path (no `..`, no hidden parts), else undefined. */
export const notePath = (path: string): string | undefined =>
  PATH.test(path) && path.length <= 300 ? path : undefined

/** Canonical notes are everything outside the inbox and the handoffs. */
export const isCanonical = (path: string): boolean =>
  !path.startsWith('inbox/') && !path.startsWith('handoffs/')

/** Front matter is `key: value` lines; values are written as JSON strings, which YAML reads too. */
export function parseNote(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of (match[1] as string).split(/\r?\n/)) {
    const field = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!field) continue
    let value = (field[2] as string).trim()
    if (value.startsWith('"')) {
      try {
        value = String(JSON.parse(value))
      } catch {}
    }
    fields[field[1] as string] = value
  }
  return { fields, body: (match[2] as string).replace(/^\r?\n/, '') }
}

export function formatNote(fields: Record<string, string | undefined>, body: string): string {
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
  return `---\n${lines.join('\n')}\n---\n\n${body.trimEnd()}\n`
}

/** `tags: a, b`, `tags: [a, b]` or `tags: ["a", "b"]` as a list of tags. */
export const parseTags = (value: string | undefined): string[] =>
  (value ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((tag) => tag.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'note'

const iso = (ms: number): string => new Date(ms).toISOString()

/** Words of free text as an FTS5 query: any word may match, so no input is a syntax error. */
export function ftsQuery(text: string): string | undefined {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0, 32)
  return words.length > 0 ? words.map((word) => `"${word}"`).join(' OR ') : undefined
}

const RULES_FILES =
  'Notes are Markdown files with front matter (title, summary, project, classification, status, updated), grouped as projects/<name>/ (hub, status, decisions), inbox/, handoffs/, decisions/ and resources/.'

/**
 * The built-in store: a directory of Markdown files, one git commit per write where git is
 * available, and an FTS5 index in the conductor store that is rebuilt from the files.
 */
export class FileContextProvider implements ContextProvider {
  /** The git command, or undefined when the store keeps no history. */
  readonly git?: string

  constructor(
    readonly dir: string,
    private readonly store: Store,
    private readonly log: Logger,
    git = 'git',
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.git = this.initGit(git)
    this.reindex()
  }

  private initGit(command: string): string | undefined {
    try {
      execFileSync(command, ['--version'], { stdio: 'ignore' })
    } catch {
      this.log.warn('git is not available: the context store works without history', {
        dir: this.dir,
      })
      return undefined
    }
    if (!existsSync(join(this.dir, '.git'))) {
      try {
        execFileSync(command, ['init', '-q'], { cwd: this.dir, stdio: 'ignore', env: gitEnv() })
      } catch (error) {
        this.log.warn('git init of the context store failed; it keeps no history', { err: error })
        return undefined
      }
    }
    return command
  }

  /** One commit per write, authored by whoever wrote. A failure costs history, not the note. */
  private commit(paths: string[], message: string, author: string): void {
    if (!this.git) return
    // Bounded: these run on the conductor's only thread, and a hung git would stall it all.
    const options = {
      cwd: this.dir,
      stdio: 'ignore' as const,
      env: gitEnv(author),
      timeout: 15_000,
    }
    try {
      execFileSync(this.git, ['add', '-A', '--', ...paths], options)
      execFileSync(this.git, ['commit', '-q', '--no-verify', '-m', message], options)
    } catch (error) {
      this.log.warn('committing a context note failed', { err: error })
    }
  }

  /** Size and change time of each file at its last indexing, so an unchanged file is not read. */
  private readonly stamps = new Map<string, string>()

  /**
   * Brings the index in line with the files: new and changed files in, removed ones out. Runs
   * before every listing, so a note the operator adds, edits or deletes by hand counts at once.
   */
  reindex(): void {
    const seen = new Set<string>()
    for (const [path, stamp] of this.files()) {
      seen.add(path)
      if (this.stamps.get(path) === stamp) continue
      const text = readFileSync(join(this.dir, path), 'utf8')
      if (this.store.contextNote(path)?.hash !== sha256Hex(text)) this.index(path, text)
      this.stamps.set(path, stamp)
    }
    for (const row of this.store.contextNotes()) {
      if (!seen.has(row.path)) this.store.dropContextNote(row.path)
    }
    for (const path of this.stamps.keys()) if (!seen.has(path)) this.stamps.delete(path)
  }

  private files(prefix = ''): [path: string, stamp: string][] {
    const out: [string, string][] = []
    for (const name of readdirSync(join(this.dir, prefix))) {
      if (name.startsWith('.')) continue
      const path = prefix ? `${prefix}/${name}` : name
      const stat = statSync(join(this.dir, path))
      if (stat.isDirectory()) out.push(...this.files(path))
      else if (notePath(path)) out.push([path, `${stat.mtimeMs}:${stat.size}`])
    }
    return out
  }

  private index(path: string, text: string, author?: string): ContextNoteRow {
    const { fields, body } = parseNote(text)
    const row = this.store.contextNote(path)
    const tags = parseTags(fields.tags)
    const next = {
      id: row?.id ?? newId('note'),
      path,
      classification: fields.classification || null,
      project: fields.project || null,
      status: fields.status || null,
      title: fields.title || basename(path, '.md'),
      summary: fields.summary ?? '',
      version: (row?.version ?? 0) + 1,
      // A file changed by hand is the operator's.
      author: author ?? fields.author ?? 'operator',
      worker_id: fields.worker || null,
      tags_json: tags.length > 0 ? JSON.stringify(tags) : null,
      hash: sha256Hex(text),
      updated_at: Date.parse(fields.updated ?? '') || this.store.now(),
    }
    this.store.putContextNote(next, body)
    return { ...next, owner_id: '' }
  }

  /** Writes a note file and indexes it. `exclusive`: fail rather than replace an existing file. */
  write(
    path: string,
    fields: Record<string, string | undefined>,
    body: string,
    author: string,
    exclusive = false,
  ): NoteMeta {
    if (!notePath(path)) throw new Error(`not a note path: ${path}`)
    const file = join(this.dir, path)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const text = formatNote({ updated: iso(this.store.now()), author, ...fields }, body)
    writeFileSync(file, text, { flag: exclusive ? 'wx' : 'w', mode: 0o600 })
    const row = this.index(path, text, author)
    this.commit([path], `${author}: ${path}`, author)
    return rowMeta(row)
  }

  context(): { rules: string; notes: NoteMeta[] } {
    this.reindex()
    return { rules: RULES_FILES, notes: this.store.contextNotes().map(rowMeta) }
  }

  search(query: string, allow: (note: NoteMeta) => boolean, limit: number): Hit[] {
    const match = ftsQuery(query)
    if (!match) return []
    this.reindex()
    const hits: Hit[] = []
    // shortcut: ranks every match before filtering, fine for thousands of notes; page it past that.
    for (const row of this.store.contextSearch(match)) {
      const meta = rowMeta(row)
      if (!allow(meta)) continue
      hits.push({ ...meta, snippet: row.snippet })
      if (hits.length >= limit) break
    }
    return hits
  }

  /** Metadata and body from the same text: a note edited by hand is never served under its old label. */
  read(path: string): Note | undefined {
    if (!notePath(path)) return undefined
    let text: string
    try {
      text = readFileSync(join(this.dir, path), 'utf8')
    } catch {
      if (this.store.contextNote(path)) this.store.dropContextNote(path)
      return undefined
    }
    let row = this.store.contextNote(path)
    if (row?.hash !== sha256Hex(text)) row = this.index(path, text)
    return { ...rowMeta(row), body: parseNote(text).body }
  }

  capture(note: NewNote): NoteMeta {
    const day = iso(this.store.now()).slice(0, 10)
    // A fresh random part per entry: two captures at the same moment never share a file.
    const path = `${note.folder}/${day}-${slug(note.title)}-${newId('n').slice(2, 14)}.md`
    const fields = {
      title: note.title,
      summary: note.summary,
      project: note.project,
      classification: note.classification,
      status: note.folder === 'handoffs' ? 'handoff' : 'new',
      worker: note.workerId,
      edits: note.edits,
      base_version: note.baseVersion === undefined ? undefined : String(note.baseVersion),
    }
    return this.write(path, fields, note.body, note.author, true)
  }

  listHandoffs(project: string): NoteMeta[] {
    this.reindex()
    return this.store.contextNotes({ prefix: 'handoffs/', project }).map(rowMeta)
  }

  promote(from: string, to: string, author: string): NoteMeta {
    if (!from.startsWith('inbox/') || !this.store.contextNote(from)) {
      throw new Error(r('context.noInbox', { path: from }))
    }
    if (!notePath(to) || !isCanonical(to)) {
      throw new Error(r('context.badTarget'))
    }
    const { fields, body } = parseNote(readFileSync(join(this.dir, from), 'utf8'))
    const { edits: _edits, base_version: _base, ...kept } = fields
    const text = formatNote(
      { ...kept, status: 'current', updated: iso(this.store.now()), promoted_by: author },
      body,
    )
    const file = join(this.dir, to)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, text, { mode: 0o600 })
    unlinkSync(join(this.dir, from))
    this.store.dropContextNote(from)
    const row = this.index(to, text, author)
    this.commit([from, to], `${author}: promote ${from} to ${to}`, author)
    return rowMeta(row)
  }
}

/** Git without the host's user and system configuration: no hooks, signing or identity from there. */
function gitEnv(author = 'conductor'): Record<string, string | undefined> {
  const email = `${author.toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}@fleetmind.invalid`
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: 'fleetmind',
    GIT_COMMITTER_EMAIL: 'conductor@fleetmind.invalid',
  }
}

function rowMeta(row: ContextNoteRow): NoteMeta {
  return {
    path: row.path,
    title: row.title,
    summary: row.summary,
    ...(row.project ? { project: row.project } : {}),
    ...(row.classification ? { classification: row.classification } : {}),
    ...(row.status ? { status: row.status } : {}),
    updated: row.updated_at,
    author: row.author,
    version: row.version,
    ...(row.worker_id ? { workerId: row.worker_id } : {}),
    ...(row.tags_json ? { tags: JSON.parse(row.tags_json) as string[] } : {}),
  }
}

// --- scoping -------------------------------------------------------------------------------------

export interface ContextAccess {
  read: string[]
  write: string[]
}

/** A classification is allowed only where the node policy and the account (if it says) both allow it. */
export function contextAccess(
  node: ContextAccess | undefined,
  account: AccountCaps['context'],
): ContextAccess {
  const both = (mine: string[], theirs?: string[]) =>
    theirs ? mine.filter((label) => theirs.includes(label)) : mine
  return {
    read: both(node?.read ?? [], account?.read),
    write: both(node?.write ?? [], account?.write),
  }
}

/** Who is asking, and what they may see. */
export interface Reader extends ContextAccess {
  /** What the audit log and the notes' author field show. */
  name: string
  /** The master also sees titles and status of every class, for routing. */
  titles: boolean
  workerId?: string
  project?: string
  /** Classification of a capture that names none. */
  defaultClass?: string
}

export interface CaptureInput {
  title: string
  body: string
  summary?: string
  project?: string
  classification?: string
  kind: 'note' | 'handoff'
  edits?: string
  baseVersion?: number
}

export interface ContextDeps {
  provider: ContextProvider
  store: Store
  policies: Policies
  accounts: Accounts
  config: Config
  redactor: Redactor
  log: Logger
  notify: (text: string, key: string) => void
}

const CHARS_PER_TOKEN = 4

/**
 * Shared context (PLAN 5.13) as callers see it: every read goes through the classification
 * filter, every write through the secret check, and agents only ever add new entries.
 */
export class Context {
  /** Replaceable: the scoping below does not depend on which store sits behind it. */
  provider: ContextProvider
  private closed = false

  constructor(private readonly deps: ContextDeps) {
    this.provider = deps.provider
  }

  close(): void {
    this.closed = true
  }

  /** The scope of a caller, from the live node policy and account. */
  reader(actor: Actor): Reader {
    const { store, accounts, config } = this.deps
    if (actor.kind === 'master') {
      const caps = accounts.get(config.master.account)?.caps
      const access = { read: caps?.context?.read ?? [], write: caps?.context?.write ?? [] }
      return { name: actor.name, titles: true, ...access, defaultClass: defaultClass(access) }
    }
    const worker = actor.workerId ? store.worker(actor.workerId) : undefined
    if (!worker) return { name: actor.name, titles: false, read: [], write: [] }
    return this.workerReader(worker)
  }

  private workerReader(worker: WorkerRow): Reader {
    const policy = this.deps.policies.active(worker.node_id)?.policy
    const caps = this.deps.accounts.get(worker.account_id)?.caps
    const access = contextAccess(policy?.context, caps?.context)
    const preferred = caps?.classification ?? policy?.classification
    return {
      name: `worker:${worker.id}`,
      titles: false,
      ...access,
      workerId: worker.id,
      ...(worker.project ? { project: worker.project } : {}),
      defaultClass:
        preferred && access.write.includes(preferred) ? preferred : defaultClass(access),
    }
  }

  /** The operator's mapping first (by folder or tag), then the note's own label. */
  classOf(note: NoteMeta): string | undefined {
    for (const rule of this.deps.config.context.mapping) {
      if (!rule.folder && !rule.tag) continue
      const folder = rule.folder?.replace(/\/+$/, '')
      if (folder && !note.path.startsWith(`${folder}/`)) continue
      if (rule.tag && !note.tags?.includes(rule.tag)) continue
      return rule.classification
    }
    return note.classification
  }

  /** An unclassified note is readable by nobody but the operator. */
  canRead(reader: Reader, note: NoteMeta): boolean {
    const label = this.classOf(note)
    return label !== undefined && reader.read.includes(label)
  }

  private view(note: NoteMeta) {
    return {
      path: note.path,
      title: note.title,
      ...(note.summary ? { summary: note.summary } : {}),
      ...(note.project ? { project: note.project } : {}),
      classification: this.classOf(note),
      ...(note.status ? { status: note.status } : {}),
      updated: iso(note.updated),
      ...(note.version !== undefined ? { version: note.version } : {}),
    }
  }

  /** The `context` tool: the rules, and an index of what this caller may see. */
  overview(reader: Reader, project?: string) {
    const { rules, notes } = this.provider.context()
    const inProject = notes.filter((note) => !project || note.project === project)
    const readable = inProject.filter((note) => this.canRead(reader, note))
    const can = (labels: string[]) => (labels.length > 0 ? labels.join(', ') : 'nothing')
    return {
      rules: [
        rules,
        `You may read: ${can(reader.read)}. You may write: ${can(reader.write)}.`,
        'capture adds a new entry to inbox/ (with kind "handoff": to handoffs/) and never changes an existing note. To propose a change to a note, capture the new text with edits set to its path: it waits in the inbox for the operator.',
        'Never write the value of a secret, a password or a token; name it instead. A note that contains a known secret value is refused.',
      ].join('\n'),
      notes: readable.slice(0, 200).map((note) => this.view(note)),
      // Routing metadata only: no summary, no body, no search over these.
      ...(reader.titles
        ? {
            titlesOnly: inProject
              .filter((note) => !this.canRead(reader, note) && this.classOf(note))
              .slice(0, 200)
              .map((note) => ({
                path: note.path,
                title: note.title,
                classification: this.classOf(note),
                ...(note.status ? { status: note.status } : {}),
              })),
          }
        : {}),
    }
  }

  search(reader: Reader, query: string, options: { project?: string; limit?: number } = {}) {
    const allow = (note: NoteMeta) =>
      this.canRead(reader, note) && (!options.project || note.project === options.project)
    return this.provider
      .search(query, allow, options.limit ?? 10)
      .map((hit) => ({ ...this.view(hit), snippet: hit.snippet }))
  }

  read(reader: Reader, path: string) {
    const note = this.readable(reader, path)
    return { ...this.view(note), body: note.body }
  }

  /** The same answer for a missing note and a restricted one, so a refusal reveals nothing. */
  private readable(reader: Reader, path: string): Note {
    const valid = notePath(path)
    const note = valid ? this.provider.read(valid) : undefined
    if (!note || !this.canRead(reader, note)) throw new Error(`there is no note ${path}`)
    return note
  }

  capture(reader: Reader, input: CaptureInput): { path: string; note?: string } {
    const { store, redactor } = this.deps
    if (input.kind === 'handoff' && !reader.workerId) {
      throw new Error('only a worker writes a handoff; capture a note instead')
    }
    // A worker writes into its own project only: a note there lands in that project's packs.
    if (reader.workerId && input.project && input.project !== reader.project) {
      throw new Error(`you may write notes for your own project only (${reader.project ?? 'none'})`)
    }
    const label = input.classification ?? reader.defaultClass
    const may = reader.write.length > 0 ? `you may write ${reader.write.join(', ')}` : ''
    if (!label) throw new Error(may ? `name a classification: ${may}` : 'you may not write notes')
    if (!reader.write.includes(label)) {
      throw new Error(`you may not write ${label} notes${may ? `; ${may}` : ''}`)
    }
    const folder = input.kind === 'handoff' ? 'handoffs' : 'inbox'
    // A mapping by folder relabels the entry: it must still land in a class the caller may write.
    const stored = this.classOf({
      path: `${folder}/new.md`,
      title: '',
      summary: '',
      updated: 0,
      classification: label,
    })
    if (stored !== undefined && !reader.write.includes(stored)) {
      throw new Error(
        `notes in ${folder}/ are ${stored} notes here, and you may not write ${stored} notes`,
      )
    }
    const text = [input.title, input.summary, input.project, input.body].join('\n')
    if (redactor.matches(text)) {
      store.audit(reader.name, 'context.refused', null, { reason: 'secret_value' })
      throw new Error(
        'refused: the note contains the value of a secret. Name the secret instead of writing its value.',
      )
    }
    const target = input.edits ? this.readable(reader, input.edits) : undefined
    const entry = this.provider.capture({
      folder,
      title: input.title,
      summary: input.summary ?? '',
      body: input.body,
      project: input.project ?? reader.project,
      classification: label,
      author: reader.name,
      workerId: reader.workerId,
      edits: target?.path,
      baseVersion: input.baseVersion,
    })
    store.audit(reader.name, 'context.captured', entry.path, {
      classification: label,
      ...(target ? { edits: target.path } : {}),
    })
    if (!target) return { path: entry.path }
    // Canonical notes are never overwritten by an agent: the text waits for the operator.
    store.addContextConflict({
      id: newId('ccf'),
      note_id: target.path,
      base_version: input.baseVersion ?? null,
      incoming_ref: entry.path,
      author: reader.name,
      state: 'open',
      created_at: store.now(),
    })
    this.deps.notify(
      r('context.conflict', { who: reader.name, note: target.path, entry: entry.path }),
      `context-conflict:${entry.path}`,
    )
    return {
      path: entry.path,
      note: 'canonical notes are not edited directly: your text waits in the inbox for the operator',
    }
  }

  conflicts() {
    return this.deps.store.contextConflicts('open')
  }

  /** The operator's command: an inbox entry becomes a canonical note. */
  promote(from: string, to: string, actor: string): NoteMeta {
    if (!this.provider.promote) throw new Error(r('context.noPromotion'))
    const note = this.provider.promote(from, to, actor)
    this.deps.store.resolveContextConflicts(from)
    this.deps.store.audit(actor, 'context.promoted', to, { from })
    return note
  }

  /**
   * The context pack of a job (PLAN 5.13): hub, latest handoff, decisions for the project and
   * the best hits for the task, all through the worker's own scope, cut to the size budget.
   */
  pack(worker: WorkerRow, prompt: string): string | undefined {
    try {
      return this.buildPack(worker, prompt)
    } catch (error) {
      // A job without its context is better than a job that does not start.
      this.deps.log.error('building a context pack failed', { worker: worker.id, err: error })
      return undefined
    }
  }

  private buildPack(worker: WorkerRow, prompt: string): string | undefined {
    const project = worker.project
    if (!project) return undefined
    const reader = this.workerReader(worker)
    const { provider } = this
    const used = new Set<string>()
    const sections: string[] = []
    const add = (heading: string, note: Note | undefined) => {
      if (!note || used.has(note.path) || !this.canRead(reader, note)) return
      used.add(note.path)
      const label = this.classOf(note)
      sections.push(
        `## ${heading}: ${note.title}\n\n(${note.path}, ${label}, updated ${iso(note.updated)})\n\n${note.body.trim()}\n`,
      )
    }
    add('Project hub', provider.read(`projects/${project}/hub.md`))
    const handoff = provider.listHandoffs(project).find((note) => this.canRead(reader, note))
    add('Latest handoff', handoff && provider.read(handoff.path))
    const decisions = provider
      .context()
      .notes.filter(
        (note) =>
          note.path.startsWith(`projects/${project}/decisions`) ||
          (note.path.startsWith('decisions/') && note.project === project),
      )
    for (const note of decisions) add('Decision', provider.read(note.path))
    const allow = (note: NoteMeta) => this.canRead(reader, note) && !used.has(note.path)
    for (const hit of provider.search(prompt, allow, 5)) add('Related', provider.read(hit.path))
    if (sections.length === 0) return undefined

    const budget = this.deps.config.context.packTokens * CHARS_PER_TOKEN
    let out = `# Context for this job (project ${project})\n\nOnly notes this job may read are here. More through the context, search and read tools.\n\n`
    for (const section of sections) {
      if (out.length + section.length <= budget) {
        out += `${section}\n`
        continue
      }
      const room = budget - out.length
      if (room > 200)
        out += `${section.slice(0, room - 60)}\n\n(cut to fit; read the note for the rest)\n`
      break
    }
    return out
  }

  /** A job ended: it must leave a handoff. Written after the event's transaction, not in it. */
  ended(worker: WorkerRow): void {
    if (!worker.project) return
    setImmediate(() => {
      if (this.closed) return
      try {
        this.ensureHandoff(worker.id)
      } catch (error) {
        this.deps.log.error('writing a handoff failed', { worker: worker.id, err: error })
      }
    })
  }

  /** Keeps the worker's own handoff; without one, writes it from the job's event log. */
  ensureHandoff(workerId: string): NoteMeta | undefined {
    const { store, redactor, log } = this.deps
    const worker = store.worker(workerId)
    if (!worker?.project) return undefined
    const existing = this.provider
      .listHandoffs(worker.project)
      .find((note) => note.workerId === worker.id)
    if (existing) return existing
    const reader = this.workerReader(worker)
    const label = reader.defaultClass ?? reader.write[0]
    if (!label) {
      log.warn('a job ended without a handoff, and its scope may not write one', {
        worker: worker.id,
      })
      return undefined
    }
    const tasks = store.tasks(worker.id).map((task) => {
      const result = task.result_summary?.trim() || 'no result'
      return `- ${task.state}: ${result}`
    })
    const output = store
      .events(worker.id, { last: 20 })
      .filter((event) => event.type === 'text')
      .slice(-5)
      .map(
        (event) => `- ${(JSON.parse(event.payload_json) as { text: string }).text.slice(0, 500)}`,
      )
    const body = [
      `The job ended (${worker.state}${worker.end_reason ? `: ${worker.end_reason}` : ''}) without a handoff from the worker. The conductor wrote this one from the job's event log.`,
      `## Tasks\n\n${tasks.join('\n') || '- none'}`,
      `## Last output\n\n${output.join('\n') || '- none'}`,
      '## Not reported\n\nWhat is not tested, what waits on the operator and the next step.',
    ].join('\n\n')
    const note = this.provider.capture({
      folder: 'handoffs',
      title: redactor.redact(
        `Handoff: ${worker.purpose.split('\n')[0]?.slice(0, 80) ?? worker.id}`,
      ),
      summary: redactor.redact(tasks[0]?.slice(2, 200) ?? ''),
      // Already redacted in the store; the redactor runs again for values learned since.
      body: redactor.redact(body),
      project: worker.project,
      classification: label,
      author: 'conductor',
      workerId: worker.id,
    })
    store.audit('conductor', 'context.handoff_written', note.path, { worker: worker.id })
    return note
  }
}

function defaultClass(access: ContextAccess): string | undefined {
  return access.write.length === 1 ? access.write[0] : undefined
}

// --- the four tools (PLAN 5.13) ------------------------------------------------------------------

const Project = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'a project name: letters, digits, . _ -')

/** `context`, `search`, `read`, `capture` for the master and workers. All synchronous. */
export function contextCapabilities(context: Context): Capability[] {
  const define = <S extends z.ZodType>(
    name: string,
    description: string,
    input: S,
    run: (actor: Actor, args: z.output<S>) => unknown,
  ): Capability => ({
    name,
    actors: ['master', 'worker'],
    description,
    input,
    run: ((actor: Actor, args: z.output<S>) => run(actor, args)) as Capability['run'],
  })
  return [
    define(
      'context',
      'The rules of the shared context, and an index of the notes you may read. Start here.',
      z.strictObject({ project: Project.optional().describe('Only notes of this project') }),
      (actor, args) => context.overview(context.reader(actor), args.project),
    ),
    define(
      'search',
      'Full-text search of the shared context notes you may read. Returns paths, titles and snippets.',
      z.strictObject({
        query: z.string().min(1).max(500),
        project: Project.optional(),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      (actor, args) => context.search(context.reader(actor), args.query, args),
    ),
    define(
      'read',
      'Reads one shared context note by its path.',
      z.strictObject({ path: z.string().min(1).max(300) }),
      (actor, args) => context.read(context.reader(actor), args.path),
    ),
    define(
      'capture',
      'Adds a note to the shared context: to inbox/, or with kind "handoff" to handoffs/. It never changes an existing note; to propose a change, set edits to the note path.',
      z.strictObject({
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(100_000),
        summary: z.string().max(500).optional(),
        project: Project.optional().describe('Defaults to the project of this job'),
        classification: z.string().min(1).max(60).optional(),
        kind: z.enum(['note', 'handoff']).default('note'),
        edits: z.string().min(1).max(300).optional().describe('The note this text would replace'),
        baseVersion: z.number().int().nonnegative().optional(),
      }),
      (actor, args) => context.capture(context.reader(actor), args),
    ),
  ]
}

// --- operator commands ---------------------------------------------------------------------------

type CommandHandler = (
  args: string[],
  flags: Record<string, string>,
  ctx: CommandContext,
) => string | Promise<string>

/** `context`, `context show`, `context conflicts`, `context promote`: the operator sees everything. */
export function contextCommands(context: Context): Record<string, CommandHandler> {
  const label = (note: NoteMeta) => context.classOf(note) ?? r('context.unclassified')
  return {
    context: ([prefix]) => {
      const notes = context.provider
        .context()
        .notes.filter((note) => !prefix || note.path.startsWith(prefix))
      const lines = notes.map((note) =>
        [note.path, label(note), note.status ?? '-', note.title].join('  '),
      )
      return lines.join('\n') || r('context.noNotes')
    },
    'context show': ([path]) => {
      if (!path) throw new Error(r('context.usageShow'))
      const note = context.provider.read(path)
      if (!note) throw new Error(r('context.noNote', { path }))
      const head = [note.title, `${note.path}  ${label(note)}  ${note.status ?? '-'}`]
      return `${head.join('\n')}\n\n${note.body.trim()}`
    },
    'context conflicts': () =>
      context
        .conflicts()
        .map((row) =>
          r('context.conflictRow', {
            note: row.note_id,
            incoming: row.incoming_ref,
            author: row.author,
          }),
        )
        .join('\n') || r('context.noConflicts'),
    'context promote': ([from, to], _flags, ctx) => {
      if (!from || !to) throw new Error(r('context.usagePromote'))
      const note = context.promote(from, to, ctx.actor)
      return r('context.promoted', { from, path: note.path, version: note.version ?? 1 })
    },
  }
}
