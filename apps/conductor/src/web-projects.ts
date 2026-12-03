import type { Conductor } from './conductor.js'
import { HttpError } from './http.js'
import type { ProjectTaskRow, ThreadState } from './store.js'

/** How the task history names thread states (PLAN 5.18). */
export const TASK_STATUS = {
  running: ['open', 'running'],
  waiting: ['waiting_owner'],
  done: ['done'],
  failed: ['failed'],
  cancelled: ['stopped'],
} as const satisfies Record<string, ThreadState[]>
export type TaskStatus = keyof typeof TASK_STATUS

const statusOf = (state: ThreadState): TaskStatus =>
  (Object.keys(TASK_STATUS) as TaskStatus[]).find((key) =>
    (TASK_STATUS[key] as readonly ThreadState[]).includes(state),
  ) ?? 'running'

const DAY = 86_400_000
const PAGE = 50

/**
 * What the Projects screens read (PLAN 5.18): the list, one project's overview and its task
 * history. `null` stands for work outside any project ("No project").
 */
export class WebProjects {
  constructor(private readonly c: Conductor) {}

  private counts(project: string | null): Record<TaskStatus, number> {
    const raw = this.c.store.projectTaskCounts(project)
    const out = { running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0 }
    for (const [state, n] of Object.entries(raw)) out[statusOf(state as ThreadState)] += n ?? 0
    return out
  }

  list() {
    return {
      projects: this.c.projects.list().map((project) => ({
        ...project,
        tasks: this.counts(project.project),
      })),
      noProject: { tasks: this.counts(null) },
    }
  }

  private task(row: ProjectTaskRow) {
    const end = row.ended_at ?? this.c.store.now()
    return {
      thread: this.c.threads.tag(row),
      title: row.title,
      status: statusOf(row.state),
      node: row.node_id ? (this.c.store.node(row.node_id)?.label ?? null) : null,
      account: row.account_id,
      model: row.model,
      effort: row.effort,
      startedAt: row.created_at,
      durationMs: end - row.created_at,
      result: row.note ?? row.result_summary,
    }
  }

  private name(ref: string): string | null {
    if (ref === '-') return null
    if (!this.c.store.project(ref)) throw new HttpError(404, `there is no project named ${ref}`)
    return ref
  }

  /** One project: what runs, what waits, its loops, pins, notes and files. */
  overview(ref: string) {
    const { store, projects } = this.c
    const name = this.name(ref)
    if (name === null) throw new HttpError(404, 'work outside a project has no overview')
    const view = projects.view(projects.get(name))
    const loops = store
      .loops()
      .filter((loop) => loop.project === name && loop.state !== 'stopped' && loop.state !== 'done')
    const workerIds = store.projectWorkerIds(name)
    const handoffs = store.contextNotes({ prefix: 'handoffs/', project: name })
    const pinned = new Set(view.nodes)
    return {
      ...view,
      tasks: this.counts(name),
      recent: store.projectTasks(name, { limit: 8 }).rows.map((row) => this.task(row)),
      loops: loops.map((loop) => ({ loop: loop.name, state: loop.state, note: loop.note })),
      // An empty pin list means every node the policies allow.
      notAllowed: pinned.size
        ? store
            .nodes()
            .map((node) => node.label)
            .filter((label) => !pinned.has(label))
        : [],
      notes: store.contextNotes({ project: name }).length,
      lastHandoff: handoffs.at(-1)?.title ?? null,
      files: workerIds.length ? store.artifactList({ workerIds }).length : 0,
    }
  }

  /**
   * The task history, filtered: `q` (title or result), `status`, `node`, `model`, `days`
   * (the last N days) or `from`/`to` (epoch ms), and `offset` for the next page.
   */
  history(ref: string, query: URLSearchParams) {
    const { store } = this.c
    const project = this.name(ref)
    const status = query.get('status') ?? ''
    if (status && !Object.hasOwn(TASK_STATUS, status))
      throw new HttpError(400, `unknown status ${status}`)
    const nodeLabel = query.get('node') ?? ''
    const node = nodeLabel ? store.nodeByLabel(nodeLabel) : undefined
    if (nodeLabel && !node) throw new HttpError(400, `there is no node named ${nodeLabel}`)
    const number = (key: string) => {
      const value = query.get(key)
      if (value === null || value === '') return undefined
      const n = Number(value)
      if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `${key} must be a number`)
      return n
    }
    const days = number('days')
    const found = store.projectTasks(project, {
      states: status ? [...TASK_STATUS[status as TaskStatus]] : undefined,
      nodeId: node?.id,
      model: query.get('model') || undefined,
      from: days !== undefined ? store.now() - days * DAY : number('from'),
      to: number('to'),
      text: (query.get('q') ?? '').trim().slice(0, 200) || undefined,
      limit: PAGE,
      offset: number('offset') ?? 0,
    })
    const facets = store.projectTaskFacets(project)
    return {
      project,
      total: found.total,
      tasks: this.counts(project),
      items: found.rows.map((row) => this.task(row)),
      // What the filter menus offer: the nodes and models this project's tasks used.
      nodes: facets.nodeIds.map((id) => store.node(id)?.label ?? id),
      models: facets.models,
    }
  }
}
