import type { ScheduledAttemptRow, ScheduledTaskRow } from '../store.js'
import { chatList } from './chat-list.js'
import {
  av,
  badge,
  banner,
  btn,
  clock,
  empty,
  type Html,
  html,
  ic,
  kv,
  page,
  pageTop,
  sec,
  select,
  shell,
  type Tone,
} from './html.js'
import { t } from './messages.js'
import { shellState, type View } from './view.js'

/** A task's state: its tone and word (docs/mockups-clean scheduled*.html). */
const STATE: Record<ScheduledTaskRow['state'], [Tone, string]> = {
  waiting: ['wait', 'sched.state.waiting'],
  running: ['run', 'sched.state.running'],
  done: ['ok', 'sched.state.done'],
  failed: ['bad', 'sched.state.failed'],
  cancelled: ['off', 'sched.state.cancelled'],
}
const OUTCOME: Record<ScheduledAttemptRow['outcome'], [Tone, string]> = {
  waiting: ['wait', 'sched.outcome.waiting'],
  started: ['run', 'sched.outcome.started'],
  done: ['ok', 'sched.outcome.done'],
  failed: ['bad', 'sched.outcome.failed'],
  stopped: ['off', 'sched.outcome.stopped'],
}
const stateBadge = (state: ScheduledTaskRow['state']) =>
  badge(STATE[state][0], t(STATE[state][1] as never))
const nodeName = (label: string) =>
  html`<span class="table__name">${av('server', { size: 'xs', accent: 'av--node' })}${label}</span>`
const capableOf = (task: ScheduledTaskRow) => JSON.parse(task.capable_json) as string[]
const responsible = (task: ScheduledTaskRow) => task.node ?? capableOf(task).join(', ')
const WEEK_MS = 7 * 24 * 60 * 60_000

/** The last word on a task: how it was solved, why it waits, or where it started. */
function lastLine(view: View, task: ScheduledTaskRow): string {
  if (task.state === 'done') return task.solution ?? ''
  if (task.state === 'running') {
    const node = view.c.store.lastScheduledAttempt(task.id)?.node
    return node ? t('sched.startedOn', { node }) : ''
  }
  return task.note ?? ''
}

/** When it tries next, or when it started or ended. */
function whenOf(view: View, task: ScheduledTaskRow): string {
  if (task.state === 'waiting') return clock(task.next_attempt_at)
  if (task.state === 'running') {
    const at = view.c.store.lastScheduledAttempt(task.id)?.at
    return at ? clock(at) : ''
  }
  return task.ended_at ? clock(task.ended_at) : ''
}

/** Every scheduled task, filtered by state, node and words (docs/mockups-clean scheduled.html). */
export function scheduledPage(view: View): Html {
  const { c, url } = view
  const q = url.searchParams
  const state = q.get('state') ?? ''
  const nodeLabel = q.get('node') ?? ''
  const search = (q.get('q') ?? '').trim().toLowerCase()
  const all = c.store.scheduledTasks()
  const now = c.store.now()
  const count = (s: ScheduledTaskRow['state']) => all.filter((task) => task.state === s).length
  const doneWeek = all.filter(
    (task) => task.state === 'done' && (task.ended_at ?? 0) > now - WEEK_MS,
  ).length
  const rows = all.filter(
    (task) =>
      (!state || task.state === state) &&
      (!nodeLabel ||
        task.node === nodeLabel ||
        (!task.node && capableOf(task).includes(nodeLabel))) &&
      (!search || task.title.toLowerCase().includes(search)),
  )
  const main = (inner: Html, sub?: string) =>
    html`${pageTop({ icon: 'clock', title: t('sched.title'), sub })}
${page(inner, { wide: true })}`
  if (all.length === 0) {
    return frame(
      view,
      t('sched.title'),
      main(
        empty({
          icon: 'clock',
          title: t('sched.emptyTitle'),
          body: t('sched.emptyBody'),
          extra: btn(t('sched.openChat'), { href: '/', kind: 'primary', icon: 'chat' }),
        }),
      ),
    )
  }
  const stat = (n: number, label: string) =>
    html`<div class="stat"><span class="stat__n">${n}</span><span class="stat__l">${label}</span></div>`
  const stats = html`<div class="stats">${stat(count('waiting'), t('sched.state.waiting'))}${stat(count('running'), t('sched.state.running'))}${stat(doneWeek, t('sched.doneWeek'))}${stat(count('failed'), t('sched.state.failed'))}</div>`
  const nodes = c.store.nodes().filter((node) => node.status === 'active')
  const states = Object.keys(STATE) as Array<ScheduledTaskRow['state']>
  const tools = html`<form class="toolbar" method="get" action="/scheduled" data-autosubmit><label class="search">${ic('search', 'ic--sm')}<span class="sr">${t('sched.search')}</span><input type="search" name="q" value="${q.get('q') ?? ''}" placeholder="${t('sched.search')}"></label>${select(t('sched.stateFilter'), 'state', [['', t('sched.allStates')], ...states.map((s): [string, string] => [s, t(STATE[s][1] as never)])], state)}${select(t('artifacts.node'), 'node', [['', t('artifacts.allNodes')], ...nodes.map((n): [string, string] => [n.label, n.label])], nodeLabel)}<noscript><button class="btn" type="submit">${t('artifacts.filter')}</button></noscript></form>`
  const table = rows.length
    ? html`<div class="tablewrap"><table class="table"><thead><tr><th>${t('sched.col.task')}</th><th>${t('sched.col.node')}</th><th>${t('sched.col.state')}</th><th>${t('sched.col.attempts')}</th><th>${t('sched.col.when')}</th></tr></thead><tbody>
${rows.map(
  (task) =>
    html`<tr><td><a class="table__name" href="/scheduled/s${task.seq}">${ic('clock')}${task.title}</a><span class="small muted">${lastLine(view, task)}</span></td><td>${nodeName(responsible(task))}</td><td>${stateBadge(task.state)}</td><td class="num">${t('sched.attemptsOf', { n: task.attempts, max: task.max_attempts })}</td><td class="num">${whenOf(view, task)}</td></tr>`,
)}
</tbody></table></div>`
    : empty({
        icon: 'clock',
        title: t('sched.noMatch'),
        body: t('sched.noMatchBody'),
        extra: btn(t('audit.clear'), { href: '/scheduled' }),
      })
  const help = html`<p class="small muted">${t('sched.help')}</p>`
  return frame(
    view,
    t('sched.title'),
    main(
      html`${stats}${tools}${table}${help}`,
      t('sched.sub', { n: all.length, waiting: count('waiting') }),
    ),
  )
}

/** One task: why it waits or how it was solved, and every attempt (scheduled-task, -done). */
export function scheduledTaskPage(view: View, seq: number): Html | undefined {
  const { c } = view
  const task = c.store.scheduledTaskBySeq(seq)
  if (!task) return undefined
  const request = JSON.parse(task.request_json) as {
    prompt?: string
    account?: string
    project?: string
    scope?: unknown
  }
  const capable = capableOf(task)
  const attempts = c.store.scheduledAttempts(task.id)
  const thread = task.thread_id ? c.store.thread(task.thread_id) : undefined
  const from = task.surface === 'telegram' ? 'Telegram' : t('sched.fromChat')
  const sub = [
    t('sched.scheduledAt', { when: clock(task.created_at), from }),
    task.ended_at
      ? `${t(STATE[task.state][1] as never).toLowerCase()} ${clock(task.ended_at)}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const open = task.state === 'waiting' || task.state === 'running'
  const right = open
    ? html`<form method="post" action="/api/scheduled/s${task.seq}/cancel"><input type="hidden" name="csrf" value="${view.csrf}"><input type="hidden" name="back" value="/scheduled/s${task.seq}"><button class="ibtn" type="submit" aria-label="${t('sched.cancel')}" title="${t('sched.cancel')}">${ic('stop')}</button></form>`
    : thread
      ? btn(t('sched.openTaskChat'), {
          href: `/chats/task/${c.threads.tag(thread)}`,
          kind: 'primary',
          icon: 'chat',
        })
      : ''
  const who = task.node ?? capable[0] ?? '?'
  const state = (() => {
    if (task.state === 'waiting') {
      const next = t('sched.nextTry', { at: clock(task.next_attempt_at) })
      return banner({
        kind: 'warn',
        icon: 'clock',
        title: t('sched.waitingFor', { node: task.node ?? capable.join(', ') }),
        body: [task.note, next].filter(Boolean).join(' '),
      })
    }
    if (task.state === 'failed')
      return banner({ kind: 'bad', icon: 'alert', title: t('sched.gaveUp'), body: task.note ?? '' })
    if (task.state === 'cancelled')
      return banner({ icon: 'stop', title: t('sched.state.cancelled'), body: task.note ?? '' })
    return ''
  })()
  const facts = kv([
    [t('sched.request'), `“${request.prompt ?? task.title}”`],
    [
      t('sched.responsible'),
      html`${av('server', { size: 'xs', accent: 'av--node' })} ${task.node ?? capable.join(', ')}${capable.length === 1 ? ` (${t('sched.onlyCapable')})` : ''}`,
    ],
    ...(request.account ? [[t('sched.account'), request.account] as [string, string]] : []),
    ...(request.project ? [[t('sched.project'), request.project] as [string, string]] : []),
    [t('sched.retry'), t('sched.retryEvery', { n: task.retry_minutes, max: task.max_attempts })],
    [t('sched.col.state'), stateBadge(task.state)],
  ])
  const taskSec = sec(t('sched.task'), html`<div class="card stack">${facts}</div>`)
  let side: Html
  if (task.state === 'done') {
    const last = attempts.findLast((a) => a.outcome === 'done')
    const took = last?.ended_at ? Math.max(1, Math.round((last.ended_at - last.at) / 60_000)) : 0
    side = sec(
      t('sched.solved'),
      html`<div class="card stack"><p>${task.solution ?? ''}</p>${kv([
        [
          t('sched.doneBy'),
          html`${av('server', { size: 'xs', accent: 'av--node' })} ${last?.node ?? who}`,
        ],
        ...(request.account ? [[t('sched.account'), request.account] as [string, string]] : []),
        ...(took ? [[t('sched.took'), t('sched.minutes', { n: took })] as [string, string]] : []),
      ])}</div>`,
    )
  } else {
    // Every node and why it can or cannot take this request (the same check as placement).
    const nodes = c.store.nodes().filter((node) => node.status === 'active')
    const rows = nodes.map((node) => {
      const ok = capable.includes(node.label)
      const plan = c.workers.planFor({
        node: node.label,
        account: request.account,
        project: request.project,
        scope: request.scope,
      })
      const line = ok
        ? plan.ok
          ? t('sched.canNow')
          : t('sched.allowedBut', { why: plan.message })
        : plan.ok
          ? ''
          : plan.message
      return html`<li>${av('server', { size: 'sm', accent: ok ? 'av--node' : 'av--off' })}<span class="list__b"><span class="list__t">${node.label}</span><span class="list__s">${line}</span></span>${ic(ok ? 'check' : 'x')}</li>`
    })
    side = sec(
      capable.length === 1 ? t('sched.whyOnly', { node: who }) : t('sched.whichNodes'),
      html`<ul class="list card card--flush">${rows}</ul>`,
    )
  }
  const table = attempts.length
    ? html`<div class="tablewrap"><table class="table"><thead><tr><th>#</th><th>${t('sched.col.time')}</th><th>${t('sched.col.asked')}</th><th>${t('sched.col.outcome')}</th><th>${t('sched.col.why')}</th></tr></thead><tbody>
${attempts.map(
  (a) =>
    html`<tr><td class="num">${a.n}</td><td class="num">${clock(a.at)}</td><td>${a.node ? nodeName(a.node) : ''}</td><td>${badge(OUTCOME[a.outcome][0], t(OUTCOME[a.outcome][1] as never))}</td><td class="small">${a.reason ?? ''}</td></tr>`,
)}
</tbody></table></div>`
    : html`<p class="small muted">${t('sched.noAttempts')}</p>`
  const main = html`${pageTop({ icon: 'clock', title: task.title, sub, back: '/scheduled', right })}
${page(html`${state}<div class="cols">
${task.state === 'done' ? html`${side}${taskSec}` : html`${taskSec}${side}`}
</div>
${sec(t('sched.attempts'), table, t('sched.attemptsOf', { n: task.attempts, max: task.max_attempts }))}`)}`
  return frame(view, task.title, main)
}

const frame = (view: View, title: string, main: Html): Html =>
  shell({
    title,
    section: 'scheduled',
    state: shellState(view),
    side: chatList(view),
    main,
    refresh: true,
  })
