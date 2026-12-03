import type { ThreadRow } from '../store.js'
import { av, clock, type Html, html, ibtn, ic, raw, sdot } from './html.js'
import { t } from './messages.js'
import { usageNav } from './usage.js'
import type { View } from './view.js'

const ACTIVE = ['open', 'running', 'waiting_owner']
const DAY = 86_400_000

/**
 * The chat list beside every page that is not settings (mockup `chat.html`, left column, from
 * `sidebar` in docs/mockups/src/lib.mjs): a project switcher, search, All and Waiting, the nodes
 * you can talk to, the master pinned on top, then tasks grouped by project. `active` is
 * `master`, `node:<label>`, `task:<thread id>` or `waiting`. `?project=` limits it to one
 * project, `?q=` searches titles.
 */
export function chatList(view: View, active = ''): Html {
  const { c, url } = view
  const scope = url.searchParams.get('project') ?? ''
  const search = (url.searchParams.get('q') ?? '').trim().toLowerCase()
  const list = c.webChats.list()
  const cur = (on: boolean) => (on ? raw(' aria-current="page"') : '')
  const projects = c.projects.list().filter((project) => !project.archived)
  const waiting = c.store.openApprovals().length
  const match = (text: string) => text.toLowerCase().includes(search)
  const keep = (path: string) => (scope ? `${path}?project=${encodeURIComponent(scope)}` : path)

  const scopeMenu = html`<div class="menu">
<p class="menu__label">${t('chats.showChats')}</p>
<a class="menu__item" href="${url.pathname}"${cur(!scope)}>${av('fleet', { size: 'sm' })}<span class="menu__b"><span class="menu__name">${t('chats.allProjects')}</span></span>${scope ? raw('<span></span>') : ic('check')}</a>
${projects.map((project) => html`<a class="menu__item" href="${url.pathname}?project=${encodeURIComponent(project.project)}"${cur(scope === project.project)}>${av('folder', { size: 'sm' })}<span class="menu__b"><span class="menu__name clip">${project.project}</span><span class="menu__sub clip">${project.repoUrl ?? ''}</span></span>${scope === project.project ? ic('check') : raw('<span></span>')}</a>`)}
<div class="menu__foot"><a class="link" href="/projects">${t('chats.manageProjects')}</a></div>
</div>`
  const head = html`<div class="side__head"><button class="ibtn only-phone" type="button" popovertarget="drawer" aria-label="${t('nav.openMenu')}">${ic('panel')}</button>
<details class="scope"><summary aria-label="${t('chats.scopeLabel', { scope: scope || t('chats.allProjects') })}">${av(scope ? 'folder' : 'fleet', { size: 'sm' })}<span class="clip">${scope || t('chats.allProjects')}</span>${ic('chev-down', 'ic--sm')}</summary>${scopeMenu}</details>
${ibtn('edit', t('chats.new'), { href: '/' })}</div>`
  const tools = html`<form class="search" method="get" action="${url.pathname}" role="search">${ic('search', 'ic--sm')}<span class="sr">${t('chats.search')}</span>${scope ? html`<input type="hidden" name="project" value="${scope}">` : ''}<input type="search" name="q" value="${url.searchParams.get('q') ?? ''}" placeholder="${t('chats.search')}" aria-keyshortcuts="Meta+K Control+K"><kbd class="search__key only-desktop" aria-hidden="true">⌘K</kbd></form>
<nav class="tabs" aria-label="${t('chats.filter')}"><a href="${keep('/')}"${cur(active !== 'waiting')}>${t('chats.all')}</a><a href="/waiting"${cur(active === 'waiting')}>${t('chats.waiting')}${waiting ? html` <span class="count count--wait">${waiting}</span>` : ''}</a></nav>`

  // The one search field covers chats, projects and nodes (docs/mockups-clean).
  const strip = list.nodes.length
    ? html`<nav class="strip" aria-label="${t('chats.talkToNode')}">${list.nodes
        .filter((node) => !search || match(node.node))
        .map((node) => {
          const ok = node.available === true
          return html`<a href="/chats/node/${node.node}"${cur(active === `node:${node.node}`)}>${av('server', { size: 'lg', accent: ok ? 'av--node' : 'av--off', dot: ok ? true : 'off' })}<span class="strip__name clip">${node.node}</span><span class="strip__sub clip">${ok ? t('chats.online') : t('chats.unavailable')}</span></a>`
        })}</nav>`
    : ''

  const masterChat = list.master
  const last = masterChat ? c.webChats.items(c.webChats.get(masterChat.id)).at(-1) : undefined
  const master = html`<a class="row row--pin" href="/"${cur(active === 'master')}>${av('mark', { accent: 'av--master' })}<span class="row__b"><span class="row__top"><span class="row__title clip">${t('chats.master')}</span><span class="row__time">${last ? clock(last.ts) : ''}</span></span><span class="row__sub clip">${t('chats.mainChat')}</span><span class="row__last clip">${last?.text ?? t('chats.masterHint')}</span></span></a>`

  // Tasks that run, wait, or ended in the last day; node chats; each under its project.
  const since = c.store.now() - DAY
  const tasks = c.store
    .threads()
    .filter((thread) => ACTIVE.includes(thread.state) || (thread.ended_at ?? 0) >= since)
    .filter((thread) => !search || match(thread.title) || match(thread.project ?? ''))
  const nodeChats = list.projects.flatMap((group) =>
    group.chats.filter((chat) => chat.target === 'node'),
  )
  const keys = [...projects.map((project) => project.project as string | null), null].filter(
    (key) => !scope || key === scope,
  )
  const groups = keys.map((key) => {
    const mine = tasks.filter((thread) => thread.project === key)
    const chats = nodeChats.filter(
      (chat) =>
        (chat.project ?? null) === key &&
        (!search || match(chat.node ?? '') || match(chat.project ?? '')),
    )
    if (!mine.length && !chats.length) return ''
    const wait = mine.filter((thread) => thread.state === 'waiting_owner').length
    return html`<details class="group" open><summary>${ic(key ? 'folder' : 'inbox')}<span class="clip">${key ?? t('chats.noProject')}</span>${ic('chev-down', 'group__chev')}${wait ? html`<span class="count count--wait">${wait}<span class="sr"> ${t('nav.waitingSr')}</span></span>` : ''}${key ? html`<a class="group__more" href="/projects/${key}/tasks" aria-label="${t('chats.historyOf', { project: key })}">${ic('clock')}</a><a class="group__more" href="/projects/${key}" aria-label="${t('chats.openProject', { project: key })}">${ic('more')}</a>` : ''}</summary>
${mine.map((thread) => taskRow(view, thread, active))}
${chats.map((chat) => html`<a class="row" href="/chats/node/${chat.node}"${cur(active === `node:${chat.node}`)}>${av('server', { accent: 'av--node' })}<span class="row__b"><span class="row__top"><span class="row__title clip">${chat.name}</span><span class="row__time">${clock(chat.lastActivity)}</span></span><span class="row__sub clip">${t('chats.directChat')}</span></span></a>`)}
</details>`
  })
  const empty =
    !list.nodes.length && !tasks.length
      ? html`<div class="empty"><span class="empty__ic">${ic('fleet')}</span><h2>${t('chats.emptyTitle')}</h2><p>${t('chats.emptyBody')}</p><a class="btn btn--primary" href="/fleet/add">${t('chats.addNode')}</a></div>`
      : ''
  return html`<aside class="side" aria-label="${t('chats.title')}">${head}<div class="side__scroll">${tools}${strip}${master}${groups}${empty}</div>${empty ? '' : html`<div class="side__foot">${usageNav(view)}</div>`}</aside>`
}

function taskRow(view: View, thread: ThreadRow, active: string): Html {
  const { c } = view
  const worker = c.store.threadWorkers(thread.id).at(-1)
  const node = (worker && c.store.node(worker.node_id)?.label) || ''
  const state =
    thread.state === 'waiting_owner'
      ? 'wait'
      : thread.state === 'done'
        ? 'ok'
        : thread.state === 'failed'
          ? 'bad'
          : thread.state === 'stopped'
            ? 'off'
            : 'run'
  const label = {
    wait: t('task.waiting'),
    ok: t('task.done'),
    bad: t('task.failed'),
    off: t('task.cancelled'),
    run: t('task.running'),
  }[state]
  const on = active === `task:${thread.id}`
  return html`<a class="row" href="/chats/task/${c.threads.tag(thread)}"${on ? raw(' aria-current="page"') : ''}>${av('server', { accent: node ? 'av--node' : 'av--off' })}<span class="row__b"><span class="row__top"><span class="row__title clip">${thread.title}</span><span class="row__time">${clock(thread.last_activity_at)}</span></span><span class="row__sub clip">${sdot(state)}${label}${node ? ` · ${node}` : ''}${worker?.model ? ` · ${worker.model}` : ''}</span>${thread.note || thread.result_summary ? html`<span class="row__last clip">${thread.note ?? thread.result_summary}</span>` : ''}</span></a>`
}
