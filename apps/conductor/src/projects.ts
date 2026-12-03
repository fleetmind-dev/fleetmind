import type { Accounts } from './accounts.js'
import { r } from './replies.js'
import type { ProjectRow, Store } from './store.js'

/** Project names are typed in the chat and on the host: short, no spaces, no path characters. */
export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

export interface ProjectView {
  project: string
  repoUrl: string | null
  classification: string | null
  archived: boolean
  /** Node labels. Empty: any node the policy allows. */
  nodes: string[]
  /** Account ids. Empty: any account the policy allows. */
  accounts: string[]
}

/**
 * Projects (PLAN 5.18): a first-class division of the work. Threads, loops, workers, artifacts
 * and context notes carry their project by name. A project can pin the nodes and accounts its
 * work may use; a pin only narrows what the node policies allow, never widens it.
 */
export class Projects {
  constructor(
    private readonly store: Store,
    private readonly accounts: Accounts,
  ) {}

  /** Registers a project the first time work names it, so every piece of work has one. */
  ensure(name: string, actor: string): ProjectRow {
    if (!PROJECT_NAME.test(name)) throw new Error(r('project.invalidName', { name }))
    if (this.store.addProject({ id: name })) this.store.audit(actor, 'project.created', name)
    return this.store.project(name) as ProjectRow
  }

  create(
    name: string,
    fields: { repoUrl?: string; classification?: string },
    actor: string,
  ): ProjectView {
    if (this.store.project(name)) throw new Error(r('project.exists', { name }))
    if (fields.repoUrl && !/^(https:\/\/|git@)\S+$/.test(fields.repoUrl)) {
      throw new Error(r('project.badRepo'))
    }
    this.ensure(name, actor)
    this.store.setProject(name, {
      repo_url: fields.repoUrl ?? null,
      classification: fields.classification ?? null,
    })
    return this.view(this.get(name))
  }

  get(name: string): ProjectRow {
    const row = this.store.project(name)
    if (!row) throw new Error(r('project.noProject', { name }))
    return row
  }

  list(): ProjectView[] {
    return this.store.projects().map((row) => this.view(row))
  }

  view(row: ProjectRow): ProjectView {
    const pins = this.store.projectPins(row.id)
    return {
      project: row.id,
      repoUrl: row.repo_url,
      classification: row.classification,
      archived: row.archived_at !== null,
      // By name: ids are random, so their order would change from one install to the next.
      nodes: pins.nodeIds.map((id) => this.store.node(id)?.label ?? id).sort(),
      accounts: pins.accountIds,
    }
  }

  /** Pins (or unpins) a node by label or an account by id. Only the operator calls this. */
  pin(name: string, kind: 'node' | 'account', ref: string, on: boolean, actor: string): string {
    this.get(name)
    let id = ref
    if (kind === 'node') {
      // A removed node keeps its pins (dropping them would widen where the project runs), so
      // unpinning also finds a pinned node by the label it was given on removal.
      const node =
        this.store.nodeByLabel(ref) ??
        (on
          ? undefined
          : this.store
              .projectPins(name)
              .nodeIds.map((pinned) => this.store.node(pinned))
              .find((pinned) => pinned?.label === ref))
      if (!node) throw new Error(r('project.noNode', { ref }))
      id = node.id
    } else if (!this.accounts.get(ref)) {
      throw new Error(r('project.noAccount', { ref }))
    }
    const changed = this.store.pinProject(name, kind, id, on)
    if (changed)
      this.store.audit(actor, on ? 'project.pinned' : 'project.unpinned', name, { kind, ref })
    const verb = on ? r('project.pinnedTo') : r('project.unpinnedFrom')
    return changed
      ? r('project.pinChanged', { kind, ref, verb, name })
      : r('project.pinUnchanged', {
          kind,
          ref,
          state: on ? r('project.pinned') : r('project.notPinned'),
        })
  }

  archive(name: string, archived: boolean, actor: string): string {
    this.get(name)
    this.store.setProject(name, { archived_at: archived ? this.store.now() : null })
    this.store.audit(actor, archived ? 'project.archived' : 'project.restored', name)
    return archived ? r('project.archived', { name }) : r('project.restored', { name })
  }

  /**
   * What placement must respect for this project: its pins, or that it takes no new work.
   * Undefined for work outside any project and for a project not registered yet.
   */
  constraint(
    name?: string,
  ): { nodeIds: string[]; accountIds: string[]; archived: boolean } | undefined {
    if (!name) return undefined
    const row = this.store.project(name)
    if (!row) return undefined
    return { ...this.store.projectPins(name), archived: row.archived_at !== null }
  }
}
