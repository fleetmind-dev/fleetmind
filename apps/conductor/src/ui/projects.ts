import { HttpError } from '../http.js'
import { TASK_STATUS, type TaskStatus, WebProjects } from '../web-projects.js'
import { loopState, mdl, modelText } from './chat.js'
import { chatList } from './chat-list.js'
import {
  av,
  badge,
  btn,
  clock,
  empty,
  type Html,
  html,
  ibtn,
  ic,
  kv,
  page,
  pageTop,
  raw,
  sec,
  select,
  shell,
  type Tone,
  tag,
} from './html.js'
import { t } from './messages.js'
import { shellState, type View } from './view.js'

/*
 * The Projects screens (PLAN 5.18), from the approved mockups: projects.html, projects-empty.html,
 * project.html and project-history.html with its empty state. Read-only; the pins are edited
 * in Settings.
 */

const TONE: Record<TaskStatus, Tone> = {
  running: 'run',
  waiting: 'wait',
  done: 'ok',
  failed: 'bad',
  cancelled: 'off',
}
const LABEL: Record<TaskStatus, Parameters<typeof t>[0]> = {
  running: 'task.running',
  waiting: 'task.waiting',
  done: 'task.done',
  failed: 'task.failed',
  cancelled: 'task.cancelled',
}

const duration = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 60
    ? t('time.durationMin', { n: minutes })
    : t('time.durationHours', { h: Math.floor(minutes / 60), m: minutes % 60 })
}

const stats = (pairs: Array<[number, string]>) =>
  html`<div class="stats">${pairs.map(([n, label]) => html`<div class="stat"><span class="stat__n">${n}</span><span class="stat__l">${label}</span></div>`)}</div>`

export function projectsPage(view: View): Html {
  const { c } = view
  const data = new WebProjects(c).list()
  const live = data.projects.filter((project) => !project.archived)
  const summary = (counts: Record<TaskStatus, number>) =>
    t('projects.summary', { running: counts.running, waiting: counts.waiting, done: counts.done })
  const cards = live.map(
    (project) =>
      html`<a class="card card__head" href="/projects/${project.project}">${av('folder')}<span class="card__grow"><span class="card__title clip">${project.project}</span><span class="card__sub clip">${project.repoUrl ?? t('projects.noRepo')}</span><span class="card__sub">${summary(project.tasks)}</span></span>${project.classification ? tag(project.classification) : ''}</a>`,
  )
  const outside = Object.values(data.noProject.tasks).reduce((a, b) => a + b, 0)
  const main = live.length
    ? html`${pageTop({ icon: 'folder', title: t('projects.title'), sub: t(live.length === 1 ? 'projects.countOne' : 'projects.count', { n: live.length }) })}
${page(html`<p class="muted">${t('projects.about')}</p>
<div class="cols">${cards}</div>
${sec(t('projects.outside'), html`<a class="card card__head" href="/projects/-/tasks">${av('inbox')}<span class="card__grow"><span class="card__title">${t(outside === 1 ? 'projects.tasksOne' : 'projects.tasks', { n: outside })}</span><span class="card__sub">${t('projects.outsideAbout')}</span></span></a>`)}`)}`
    : html`${pageTop({ icon: 'folder', title: t('projects.title') })}
${page(empty({ icon: 'folder', title: t('projects.emptyTitle'), body: t('projects.emptyBody'), extra: btn(t('projects.howToStart'), { href: '/settings/projects', kind: 'primary' }) }))}`
  return shell({
    title: t('projects.title'),
    section: 'projects',
    state: shellState(view),
    side: chatList(view, ''),
    main,
  })
}

const taskHref = (thread: string) => `/chats/task/${thread}`

export function projectPage(view: View, name: string): Html | undefined {
  const { c } = view
  let data: ReturnType<WebProjects['overview']>
  try {
    data = new WebProjects(c).overview(name)
  } catch (error) {
    if (error instanceof HttpError) return undefined
    throw error
  }
  const counts = data.tasks
  const tasks = data.recent.length
    ? html`<ul class="list card card--flush">${data.recent.map(
        (task) =>
          html`<li>${av('server', { size: 'sm', accent: task.node ? 'av--node' : 'av--off' })}<a class="list__b" href="${taskHref(task.thread)}"><span class="list__t clip">${task.title}</span><span class="list__s clip">${task.node ?? t('chat.notPlaced')} · ${modelText(task.model, task.effort)} · ${task.result ?? clock(task.startedAt)}</span></a><span class="list__e">${badge(TONE[task.status], t(LABEL[task.status]))}</span></li>`,
      )}</ul>`
    : html`<div class="card"><p class="muted">${t('projects.noTasks')}</p></div>`
  const loops = data.loops.length
    ? data.loops.map(
        (loop) =>
          html`<div class="card card__head"><span class="av av--sm av--off">${ic('loop')}</span><span class="card__grow"><span class="card__title">${loop.loop}</span><span class="card__sub">${loopState(loop.state)}${loop.note ? ` · ${loop.note}` : ''}</span></span></div>`,
      )
    : html`<div class="card"><p class="muted">${t('projects.noLoop')}</p></div>`
  // On a phone the button is an icon, so the project's name keeps the header.
  const newChat = `/?project=${encodeURIComponent(data.project)}`
  const main = html`${pageTop({ icon: 'folder', title: data.project, sub: data.repoUrl ?? '', back: '/projects', right: html`<span class="only-desktop">${btn(t('projects.newChat'), { href: newChat, kind: 'primary', icon: 'chat' })}</span>${ibtn('chat', t('projects.newChat'), { href: newChat, cls: 'only-phone' })}` })}
${page(html`${stats([
  [counts.running, t('task.running')],
  [counts.waiting, t('task.waiting')],
  [data.loops.length, t('projects.loops')],
  [data.files, t('projects.files')],
])}
${sec(t('projects.tasksTitle'), tasks, html`<a class="link" href="/projects/${data.project}/tasks">${t('projects.allTasks')}</a>`)}
${sec(t(data.loops.length > 1 ? 'projects.loops' : 'projects.loop'), loops)}
<div class="cols">
${sec(
  t('projects.mayRun'),
  html`<div class="card stack">${kv([
    [t('projects.nodes'), data.nodes.length ? data.nodes.join(', ') : t('projects.anyNode')],
    [
      t('projects.accounts'),
      data.accounts.length ? data.accounts.join(', ') : t('projects.anyAccount'),
    ],
    [t('projects.notAllowed'), data.notAllowed.length ? data.notAllowed.join(', ') : '-'],
  ])}<p class="small muted">${t('projects.pinAbout')}</p><div class="acts">${btn(t('projects.edit'), { href: '/settings/projects', kind: 'quiet' })}</div></div>`,
)}
${sec(
  t('projects.shared'),
  html`<div class="card stack">${kv([
    [t('projects.notes'), String(data.notes)],
    [t('projects.handoff'), data.lastHandoff ?? '-'],
    [
      t('projects.filesLabel'),
      html`<a class="link" href="/artifacts?project=${data.project}">${t('projects.filesIn', { n: data.files })}</a>`,
    ],
  ])}</div>`,
)}
</div>`)}`
  return shell({
    title: data.project,
    section: 'projects',
    state: shellState(view),
    side: chatList(view, ''),
    main,
  })
}

const DATE_RANGES: Array<[string, Parameters<typeof t>[0]]> = [
  ['30', 'history.last30'],
  ['7', 'history.last7'],
  ['1', 'history.today'],
  ['365', 'history.year'],
  ['', 'history.allTime'],
]

export function historyPage(view: View, name: string): Html | undefined {
  const { c, url } = view
  const q = url.searchParams
  const query = new URLSearchParams(q)
  if (!q.has('days')) query.set('days', '30')
  let data: ReturnType<WebProjects['history']>
  let problem = ''
  try {
    data = new WebProjects(c).history(name, query)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 404) return undefined
    problem = error.message
    data = new WebProjects(c).history(name, new URLSearchParams())
  }
  const label = name === '-' ? t('chats.noProject') : name
  const days = q.has('days') ? (q.get('days') ?? '') : '30'
  const tools = html`<form class="toolbar" method="get" action="/projects/${name}/tasks" data-autosubmit><label class="search">${ic('search', 'ic--sm')}<span class="sr">${t('history.search')}</span><input type="search" name="q" value="${q.get('q') ?? ''}" placeholder="${t('history.search')}"></label>${select(t('history.status'), 'status', [['', t('history.allStatuses')], ...(Object.keys(TASK_STATUS) as TaskStatus[]).map((s): [string, string] => [s, t(LABEL[s])])], q.get('status') ?? '')}${select(t('history.node'), 'node', [['', t('history.allNodes')], ...data.nodes.map((n): [string, string] => [n, n])], q.get('node') ?? '')}${select(t('history.model'), 'model', [['', t('history.allModels')], ...data.models.map((m): [string, string] => [m, m])], q.get('model') ?? '')}${select(
    t('history.range'),
    'days',
    DATE_RANGES.map(([v, k]): [string, string] => [v, t(k)]),
    days,
  )}<noscript><button class="btn" type="submit">${t('history.apply')}</button></noscript></form>`
  const rows = data.items.map(
    (task) =>
      html`<tr><td class="hist__task"><a class="hist__t" href="${taskHref(task.thread)}">${task.title}</a><span class="hist__r">${task.result ?? ''}</span></td><td class="hist__st">${badge(TONE[task.status], t(LABEL[task.status]))}</td><td>${task.node ? html`${av('server', { size: 'xs', accent: 'av--node' })} ${task.node}` : t('chat.notPlaced')}</td><td>${mdl(task.model, task.effort)}</td><td>${task.account ?? '-'}</td><td class="num hist__when">${clock(task.startedAt)}<span class="hist__r">${duration(task.durationMs)}</span></td></tr>`,
  )
  const offset = Number(q.get('offset') ?? 0) || 0
  const next = new URLSearchParams(q)
  next.set('offset', String(offset + data.items.length))
  const table = data.items.length
    ? html`<div class="tablewrap"><table class="table table--stack"><thead><tr><th>${t('history.taskAndResult')}</th><th>${t('history.status')}</th><th>${t('history.node')}</th><th>${t('history.model')}</th><th>${t('history.account')}</th><th>${t('history.when')}</th></tr></thead><tbody>
${rows}
</tbody></table></div>
<div class="acts hist__more"><span class="small muted">${t('history.shown', { shown: offset + data.items.length, total: data.total })}</span>${offset + data.items.length < data.total ? btn(t('history.more'), { href: `?${next}`, kind: 'quiet' }) : ''}</div>`
    : empty({
        icon: 'clock',
        title: t('history.noneTitle'),
        body: t('history.noneBody'),
        extra: btn(t('history.clear'), { href: `/projects/${name}/tasks` }),
      })
  const counts = data.tasks
  const main = html`${pageTop({ icon: 'clock', title: t('history.title'), sub: t(data.total === 1 ? 'history.subOne' : 'history.sub', { project: label, n: data.total }), back: name === '-' ? '/projects' : `/projects/${name}`, right: ibtn('folder', t('chats.openProject', { project: label }), { href: name === '-' ? '/projects' : `/projects/${name}` }) })}
${page(
  html`${problem ? html`<div class="banner banner--bad" role="alert">${ic('alert')}<div><p class="banner__t">${problem}</p></div>${raw('<span></span>')}</div>` : ''}${stats(
    [
      [counts.done, t('task.done')],
      [counts.failed, t('task.failed')],
      [counts.cancelled, t('task.cancelled')],
      [counts.running + counts.waiting, t('task.running')],
    ],
  )}${tools}${table}`,
  { wide: true },
)}`
  return shell({
    title: t('history.title'),
    section: 'projects',
    state: shellState(view),
    side: chatList(view, ''),
    main,
  })
}
