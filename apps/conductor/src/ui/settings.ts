import { SETTINGS } from '../settings.js'
import { connectionPage, connections, telegramPage } from './connections.js'
import {
  av,
  badge,
  banner,
  btn,
  clock,
  empty,
  esc,
  type Html,
  html,
  ibtn,
  ic,
  page,
  pageTop,
  raw,
  relTime,
  secHead,
  select,
  setRow,
  shell,
  tag,
  toggle,
} from './html.js'
import type { IconName } from './icons.js'
import { t } from './messages.js'
import { control, isWide, type PickData } from './setting-controls.js'
import { models } from './settings-models.js'
import { usageNav } from './usage.js'
import { shellState, type View } from './view.js'

export type SectionId =
  | 'general'
  | 'models'
  | 'work'
  | 'loops'
  | 'files'
  | 'notifications'
  | 'voice'
  | 'connections'
  | 'skills'
  | 'backups'
  | 'security'
  | 'attribution'
  | 'projects'
  | 'nodes'
  | 'accounts'

/** The section menu, in the order of settings-new.html. */
export const SECTIONS: Array<[SectionId, IconName]> = [
  ['general', 'sliders'],
  ['models', 'spark'],
  ['work', 'cpu'],
  ['loops', 'loop'],
  ['files', 'file'],
  ['notifications', 'bell'],
  ['voice', 'mic'],
  ['connections', 'plug'],
  ['skills', 'bolt'],
  ['backups', 'disk'],
  ['security', 'lock'],
  ['attribution', 'eye-off'],
  ['projects', 'folder'],
  ['nodes', 'fleet'],
  ['accounts', 'key'],
]

/** A heading and its keys; a heading of '' has none. */
type Group = [title: string, keys: string[]]

/** Which keys each section shows, under which headings, as in the mockups. */
const GROUPS: Partial<Record<SectionId, Group[]>> = {
  general: [
    ['settings.group.chat', ['chat.defaultTarget']],
    ['settings.group.language', ['ui.language', 'chat.language', 'output.language']],
  ],
  models: [['', ['master.model', 'master.effort', 'workers.model', 'workers.effort']]],
  work: [
    ['settings.group.atOnce', ['limits.maxWorkers', 'limits.maxConcurrentPerAccount']],
    ['settings.group.usage', ['limits.usageSoftPercent', 'limits.usageHardPercent']],
    ['settings.group.commits', ['git.identity']],
  ],
  loops: [
    ['', ['continuous.enabled', 'continuous.maxLoopWorkers']],
    ['settings.group.loopLimits', ['continuous.budget']],
    ['settings.group.summary', ['continuous.reportAt']],
  ],
  files: [['', ['artifacts.default', 'artifacts.retention']]],
  notifications: [['', ['notifications.level', 'notifications.quietHours']]],
  voice: [['', ['voice.stt', 'voice.tts', 'surfaces.telegram.voiceReplies', 'voice.confirmBelow']]],
  connections: [['', ['surfaces.telegram.voiceReplies', 'surfaces.telegram.topics']]],
  skills: [['', ['skills.enabled']]],
  backups: [['', ['backup.target', 'backup.schedule', 'backup.keep']]],
  security: [['', ['approvals.mode', 'approvals.grantTtl', 'web.linkTtlMinutes']]],
  attribution: [['', ['attribution.omitAi', 'attribution.allowBranded', 'attribution.allowTerms']]],
}

/** Keys of a section that sit under its closed "Advanced" area. */
const ADVANCED: Partial<Record<SectionId, string[]>> = {
  general: ['chat.ackSeconds', 'chat.triageTimeoutSeconds'],
  work: [
    'limits.usageSoftCap',
    'limits.usageHardCap',
    'workers.defaultTtlSeconds',
    'workers.maxTtlSeconds',
    'limits.minFreeMemMB',
  ],
}

const sectionKeys = (id: SectionId): string[] => [
  ...(GROUPS[id] ?? []).flatMap(([, keys]) => keys),
  ...(ADVANCED[id] ?? []),
]

/** Every key with the section it is in, for the search field. */
export function settingIndex(): Array<[SectionId, string]> {
  const seen = new Set<string>()
  return SECTIONS.flatMap(([section]) =>
    sectionKeys(section)
      .filter((key) => SETTINGS[key] && !seen.has(key) && seen.add(key))
      .map((key): [SectionId, string] => [section, key]),
  )
}

const label = (key: string): string => {
  const text = t(`set.${key}` as never)
  return text === `set.${key}` ? key : text
}

const sectionTitle = (id: SectionId) => t(`settings.${id}` as never)

const has = (text: string, q: string) => text.toLowerCase().includes(q.toLowerCase())

/** The section menu, with the search field on top (PLAN 5.16 web layout). */
export function settingsMenu(active: SectionId | '', q: string, usage: Html): Html {
  const field = html`<form method="get" action="/settings" role="search" data-autosubmit><label class="search">${ic('search', 'ic--sm')}<span class="sr">${t('settings.search')}</span><input type="search" name="q" value="${q}" placeholder="${t('settings.search')}" autocomplete="off"></label></form>`
  const link = ([id, icon]: [SectionId, IconName]) =>
    html`<a href="/settings/${id}"${active === id ? raw(' aria-current="page"') : ''}>${ic(icon)}<span>${sectionTitle(id)}</span>${ic('chev-right', 'ic--sm only-phone')}</a>`
  let nav: Html
  if (q) {
    const sections = SECTIONS.filter(([id]) => has(sectionTitle(id), q) || has(id, q))
    const hits = settingIndex().filter(([, key]) => has(key, q) || has(label(key), q))
    nav = html`<p class="setnav__label">${t('settings.sections')}</p><nav class="setnav" aria-label="${t('settings.matchingSections')}">${sections.map(link)}</nav>
<p class="setnav__label">${t('settings.settings')}</p><nav class="setnav" aria-label="${t('settings.matchingSettings')}">${hits.map(
      ([section, key]) =>
        html`<a class="setnav__hit" href="/settings/${section === 'connections' ? 'connections/telegram' : section}#set-${key}"><span class="setnav__b"><span>${label(key)}</span><span class="setnav__in">${sectionTitle(section)} · <code>${key}</code></span></span>${ic('chev-right', 'ic--sm')}</a>`,
    )}</nav>
<p class="setnav__label" role="status">${t(sections.length + hits.length === 1 ? 'settings.resultsOne' : 'settings.results', { n: sections.length + hits.length, q })}</p>`
  } else {
    nav = html`<nav class="setnav" aria-label="${t('settings.title')}">${SECTIONS.map(link)}</nav>`
  }
  return html`<aside class="side" aria-label="${t('settings.menu')}">
<div class="side__head"><button class="ibtn only-phone" type="button" popovertarget="drawer" aria-label="${t('nav.openMenu')}">${ic('panel')}</button>${ibtn('chev-left', t('settings.backToChats'), { href: '/', cls: 'only-desktop' })}<h2 class="side__title">${t('settings.title')}</h2></div>
<div class="side__scroll">${field}${nav}</div>
<div class="side__foot">${usage}<p class="small muted">${t('settings.inside')}</p></div>
</aside>`
}

// --- one setting as a form row ------------------------------------------------------------------

type Scope = { kind: 'global' | 'node' | 'project'; id: string; label: string }
type Item = ReturnType<View['c']['web']['settings']>['settings'][number]

/** Every model or effort some provider takes, for the per-node and per-project defaults. */
const offered = (view: View, kind: 'models' | 'efforts'): string[] => [
  ...new Set(view.c.accounts.list().flatMap((account) => view.c.accounts.offers(account.id)[kind])),
]

/** What exists in the install, for the pickers: nothing is typed by name. */
export function pickData(view: View, key: string): PickData {
  const { c } = view
  const nodes = c.store.nodes().filter((node) => node.status === 'active')
  const skills = new Set<string>()
  for (const node of nodes) {
    const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
    for (const skill of (metrics.skills ?? []) as Array<{ name: string }>) skills.add(skill.name)
  }
  const master = key.startsWith('master.') ? c.workers.masterChoices() : undefined
  return {
    target: [
      ['master', t('settings.targetMaster')],
      ...nodes.map((node): [string, string] => [
        `node:${node.label}`,
        t('settings.targetNode', { node: node.label }),
      ]),
    ],
    node: nodes.map((node) => node.label),
    skill: [...skills].sort(),
    service: [...new Set(c.connections.list().map((connection) => connection.service))].sort(),
    model: master ? master.models.map((m) => m.name) : offered(view, 'models'),
    effort: master ? master.efforts.map((m) => m.name) : offered(view, 'efforts'),
    secret: view.vault?.names ?? [],
  }
}

const asText = (value: unknown): string =>
  value === null || value === undefined
    ? ''
    : typeof value === 'string'
      ? value
      : Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? value.join(', ')
        : JSON.stringify(value)

/** Where the value comes from, and the way back to the default where this scope set it. */
function sourceText(item: Item, scope: Scope): Html {
  if (item.capped)
    return html`${t('settings.capped', { by: item.capped.by, wanted: asText(item.capped.wanted) })}`
  if (item.pending) return html`${t('settings.pendingShort')}`
  const here = item.source === scope.kind
  if (here)
    return html`<span class="src-here">${t('settings.src.here')}</span><button class="link" type="button" data-unset="${item.key}">${t('settings.useDefault')}</button>`
  if (item.source === 'default') return html`${t('settings.src.default')}`
  return html`${t(`settings.src.${item.source}` as never)}`
}

function row(view: View, item: Item, scope: Scope): Html {
  const name = label(item.key)
  const sensitive = item.sensitive ? tag(t('settings.sensitive'), 'sens') : ''
  const inner = setRow({
    id: `set-${item.key}`,
    label: name,
    desc: t(`help.${item.key}` as never),
    tags: sensitive,
    ctl: control(item.key, item.value, name, pickData(view, item.key)),
    src: sourceText(item, scope),
    wide: isWide(item.key),
    attrs: raw(`data-setting="${esc(item.key)}"${item.pending ? ' data-pending' : ''}`),
  })
  return inner
}

/**
 * A section's keys as one form, under its headings, then the closed "Advanced" area. The page
 * script posts each changed row to /api/settings, one request each.
 */
function keysForm(
  view: View,
  groups: Group[],
  scope: Scope,
  advanced: string[] = [],
  advancedNote = '',
  /** Rows the form saves that are not settings keys (a project's pins). */
  lead: Html = html``,
): Html {
  const query = new URLSearchParams()
  if (scope.kind === 'node') query.set('node', scope.label)
  if (scope.kind === 'project') query.set('project', scope.id)
  const keys = [...groups.flatMap(([, list]) => list), ...advanced]
  const items = view.c.web
    .settings(view.csrf, query)
    .settings.filter((item) => keys.includes(item.key) && item.scopes?.includes(scope.kind))
  if (!items.length) return html``
  const byKey = new Map(items.map((item) => [item.key, item]))
  const rows = (list: string[]) =>
    list.flatMap((key) => {
      const item = byKey.get(key)
      return item ? [row(view, item, scope)] : []
    })
  const pending = items.filter((item) => item.pending)
  const wait = pending.length
    ? banner({
        kind: 'warn',
        icon: 'shield',
        title: t('settings.pendingTitle'),
        body: t('settings.pendingBody', {
          keys: pending.map((item) => label(item.key)).join(', '),
        }),
        action: btn(t('settings.openChat'), { href: '/' }),
      })
    : ''
  const more = rows(advanced)
  return html`${wait}<form class="setform" data-settings data-scope="${scope.kind}" data-scope-id="${scope.kind === 'node' ? scope.label : scope.id}" novalidate>${lead}${groups.map(
    ([title, list]) => {
      const found = rows(list)
      return found.length
        ? html`${title ? secHead(t(title as never)) : ''}<div class="card card--flush">${found}</div>`
        : ''
    },
  )}${more.length ? html`<details class="adv"><summary>${t('settings.advanced')}${advancedNote ? html`<span class="small"> · ${advancedNote}</span>` : ''}${ic('chev-down', 'ic--sm')}</summary><div class="card card--flush">${more}</div></details>` : ''}
<div class="savebar" role="status" hidden><span data-dirty>${t('settings.unsaved')}</span><span class="acts">${btn(t('settings.discard'), { kind: 'quiet', type: 'button', attrs: raw('data-discard') })}${btn(t('settings.save'), { kind: 'primary', type: 'submit' })}</span></div></form>`
}

/** A section's own keys and Advanced area, at the global scope. */
const sectionForm = (view: View, id: SectionId, note = ''): Html =>
  keysForm(view, GROUPS[id] ?? [], GLOBAL, ADVANCED[id] ?? [], note)

/** Every key a node or project page can override that its own headings do not show. */
const others = (shown: string[], kind: 'node' | 'project'): string[] =>
  SECTIONS.flatMap(([id]) => sectionKeys(id)).filter(
    (key, i, all) =>
      all.indexOf(key) === i && !shown.includes(key) && SETTINGS[key]?.scopes.includes(kind),
  )

const GLOBAL: Scope = { kind: 'global', id: '', label: '' }

// --- sections ---------------------------------------------------------------------------------

/** Light, System, Dark (settings-general.html): saved for this operator at once. */
const themeSeg = (view: View): Html => {
  const theme = view.c.store.theme(view.operatorId)
  return html`<div class="seg" role="group" aria-label="${t('settings.theme')}">${(['light', 'system', 'dark'] as const).map((id) => html`<button type="button" data-theme-set="${id}" aria-pressed="${String(theme === id)}">${t(`settings.${id}`)}</button>`)}</div>`
}

function general(view: View): Html {
  return html`${sectionForm(view, 'general', t('settings.advGeneral'))}
${secHead(t('settings.appearance'))}<div class="card card--flush">${setRow({ id: 'set-ui.theme', label: t('settings.theme'), desc: t('settings.themeBody'), ctl: themeSeg(view) })}</div><div data-theme-result role="status"></div>`
}

const work = (view: View): Html => sectionForm(view, 'work', t('settings.advWork'))
const loops = (view: View): Html => sectionForm(view, 'loops')
const files = (view: View): Html => sectionForm(view, 'files')
const voice = (view: View): Html => sectionForm(view, 'voice')

/** Settings › Backups (settings-new-backups.html): the last run, Back up now, the target. */
function backups(view: View): Html {
  const status = view.c.backups.status()
  const last = status.lastRun
  const now = status.target
    ? btn(t('backups.now'), { kind: 'quiet', attrs: raw('data-post-here="/api/backups/run"') })
    : undefined
  const head =
    last && last.state !== 'running'
      ? banner({
          kind: last.state === 'ok' ? 'ok' : 'bad',
          icon: last.state === 'ok' ? 'check' : 'alert',
          title: t(last.state === 'ok' ? 'backups.lastOk' : 'backups.lastFailed', {
            when: relTime(last.finished_at ?? last.started_at),
          }),
          body:
            last.state === 'ok'
              ? t('backups.lastBody', { mb: Math.max(1, Math.round((last.bytes ?? 0) / 1e6)) })
              : (last.error ?? ''),
          action: now,
        })
      : status.target
        ? banner({
            kind: '',
            icon: 'info',
            title: t('backups.never'),
            body: t('backups.neverBody'),
            action: now,
          })
        : ''
  return html`${head}<div data-backup-result role="status"></div>${sectionForm(view, 'backups')}
<p class="small muted">${t('backups.how')}</p>`
}

function projects(view: View): Html {
  const list = view.c.projects.list()
  if (!list.length) {
    return html`${empty({ icon: 'folder', title: t('settings.noProjects'), body: t('settings.noProjectsBody') })}`
  }
  return html`${secHead(t('settings.projects'), String(list.length))}
<ul class="list card card--flush">${list.map(
    (project) =>
      html`<li>${av('folder', { size: 'sm' })}<a class="list__b" href="/settings/projects/${project.project}"><span class="list__t">${project.project}</span>${project.repoUrl ? html`<span class="list__s clip">${project.repoUrl}</span>` : ''}<span class="list__s">${t('settings.projectPins', { nodes: project.nodes.length ? project.nodes.join(', ') : t('settings.anyAllowed'), accounts: project.accounts.length ? project.accounts.join(', ') : t('settings.anyAllowed') })}</span></a><span class="list__e">${project.archived ? tag(t('settings.archived')) : ''}${project.classification ? tag(project.classification) : ''}${ic('chev-right', 'ic--sm')}</span></li>`,
  )}</ul>
<p class="small muted">${t('settings.projectHow')}</p>`
}

function projectOne(view: View, name: string): Html | undefined {
  const project = view.c.projects.list().find((p) => p.project === name)
  if (!project) return undefined
  const shown = ['chat.language', 'output.language', 'artifacts.retention', 'skills.enabled']
  const scope: Scope = { kind: 'project', id: project.project, label: project.project }
  const { c } = view
  // Switches for what exists (settings-new-project.html); none ticked is "any allowed".
  const pins = (key: string, label: string, all: string[], on: string[], any: string): Html => {
    const list = html`<div class="opts">${all.map((item) => html`<label class="opt"><span class="opt__t"><input class="switch" type="checkbox" role="switch" aria-label="${item}" data-p="list" data-many value="${item}"${on.includes(item) ? raw(' checked') : ''}> ${item}</span></label>`)}</div>`
    return setRow({
      id: `set-${key}`,
      label,
      desc: t('settings.pinHelp'),
      ctl: all.length ? list : html`${any}`,
      src: on.length
        ? html`<span class="src-here">${t('settings.src.here')}</span><button class="link" type="button" data-unset="${key}">${any}</button>`
        : html`${any}`,
      wide: true,
      attrs: raw(`data-setting="${key}"`),
    })
  }
  const lead = html`${secHead(t('settings.group.where'))}<div class="card card--flush">${pins(
    'project.nodes',
    t('settings.mayRunOn'),
    c.store
      .nodes()
      .filter((node) => node.status === 'active')
      .map((node) => node.label),
    project.nodes,
    t('settings.anyComputer'),
  )}${pins(
    'project.accounts',
    t('settings.mayUse'),
    c.accounts.list().map((account) => account.id),
    project.accounts,
    t('settings.anyAccount'),
  )}</div>`
  return html`<p class="small muted">${t('settings.projectFollows')}</p>
${keysForm(view, [['settings.group.work', shown]], scope, others(shown, 'project'), '', lead)}`
}

function nodes(view: View): Html {
  const { store, hub, policies } = view.c
  const list = store.nodes().filter((node) => node.status === 'active')
  if (!list.length) {
    return html`${empty({ icon: 'fleet', title: t('fleet.emptyTitle'), body: t('fleet.emptyBody'), extra: btn(t('fleet.add'), { href: '/fleet/add', kind: 'primary', icon: 'plus' }) })}`
  }
  return html`${secHead(t('settings.nodes'), String(list.length))}
<ul class="list card card--flush">${list.map((node) => {
    const online = hub.isOnline(node.id)
    const policy = policies.active(node.id)
    return html`<li>${av('server', { size: 'sm', accent: online ? 'av--node' : 'av--off', dot: online ? true : 'off' })}<a class="list__b" href="/settings/nodes/${node.label}"><span class="list__t">${node.label}</span><span class="list__s">${t('settings.nodeLine', { version: policy?.version ?? 0, tier: policy?.policy.master.permissionTierMax ?? '—', state: online ? t('fleet.online') : t('fleet.offline') })}</span></a>${ic('chev-right', 'ic--sm')}</li>`
  })}</ul>
<p class="small muted">${t('settings.policyHow')}</p>`
}

function nodeOne(view: View, labelText: string): Html | undefined {
  const node = view.c.store.nodeByLabel(labelText)
  if (!node) return undefined
  const shown = ['limits.maxWorkers', 'limits.minFreeMemMB', 'continuous.enabled']
  return html`<p class="small muted">${t('settings.nodeCeiling')} <a class="link" href="/nodes/${node.label}">${t('settings.nodeDetail')}</a></p>${keysForm(view, [['settings.group.limits', shown]], { kind: 'node', id: node.id, label: node.label }, others(shown, 'node'))}`
}

const SIGN_IN: Record<string, 'ok' | 'bad' | 'wait' | 'run'> = {
  signed_in: 'ok',
  expired: 'bad',
  not_signed_in: 'wait',
  pending: 'run',
}

type Matrix = ReturnType<View['c']['signIns']['matrix']>
type Cell = Matrix['accounts'][number]['nodes'][number]

function cell(account: string, item: Cell, csrfForm = true): Html {
  if (item.state === 'not_allowed')
    return html`<span class="small muted">${t('accounts.notAllowed')}</span>`
  if (item.state === null) return badge('ok', t('accounts.delivered'))
  const status = badge(SIGN_IN[item.state] ?? 'wait', t(`accounts.${item.state}` as never))
  const canStart = (item.state === 'expired' || item.state === 'not_signed_in') && item.online
  const start =
    canStart && csrfForm
      ? html` <button class="link" type="button" data-sign-in data-node="${item.node}" data-account="${account}">${t('accounts.signIn')}</button>`
      : ''
  const offline =
    !item.online && item.state !== 'signed_in'
      ? html` <span class="small muted">${t('accounts.nodeOffline')}</span>`
      : ''
  return html`${status}${start}${offline}`
}

function signInDialog(matrix: Matrix): Html {
  const pending = matrix.accounts.flatMap((account) =>
    account.nodes
      .filter((item) => item.state === 'pending' && (item.link || item.code))
      .map((item) => ({ account: account.account, ...item })),
  )
  return html`${pending.map(
    (item) =>
      html`<section class="card stack" aria-label="${t('accounts.signInOn', { account: item.account, node: item.node })}"><div class="card__head">${av('server', { size: 'sm', accent: 'av--node' })}<span class="card__grow"><b>${t('accounts.signInOn', { account: item.account, node: item.node })}</b><span class="card__sub">${t('accounts.approveHow')}</span></span>${badge('run', t('accounts.pending'))}</div><pre class="codeblock">${item.link ?? ''}${item.code ? `\n${t('accounts.code')}: ${item.code}` : ''}</pre>${item.link && /^https:\/\//.test(item.link) ? btn(t('accounts.openLink'), { href: item.link, icon: 'ext', attrs: raw('target="_blank" rel="noopener noreferrer"') }) : ''}<p class="small muted">${t('accounts.credentialStays', { node: item.node })}</p></section>`,
  )}`
}

const readyOn = (n: number) => t(n === 1 ? 'accounts.signedInOnOne' : 'accounts.signedInOn', { n })

function accounts(view: View): Html {
  const { c } = view
  const matrix = c.redactor.redactDeep(c.signIns.matrix())
  if (!matrix.accounts.length) {
    return empty({ icon: 'key', title: t('accounts.emptyTitle'), body: t('accounts.emptyBody') })
  }
  const expired = matrix.accounts.flatMap((account) =>
    account.nodes
      .filter((n) => n.state === 'expired')
      .map((n) => `${account.account} on ${n.node}`),
  )
  const warn = expired.length
    ? banner({
        kind: 'warn',
        icon: 'clock',
        title: t('accounts.expiredTitle', { which: expired.join(', ') }),
        body: t('accounts.expiredBody'),
      })
    : ''
  const nodeLabels = matrix.accounts[0]?.nodes.map((n) => n.node) ?? []
  const table = nodeLabels.length
    ? html`<div class="tablewrap"><table class="table"><caption class="sr">${t('accounts.matrixCaption')}</caption><thead><tr><th scope="col">${t('node.title')}</th>${matrix.accounts.map((a) => html`<th scope="col">${a.account}</th>`)}</tr></thead><tbody>${nodeLabels.map(
        (nodeLabel) =>
          html`<tr><th scope="row"><span class="table__name">${av('server', { size: 'xs', accent: 'av--node' })}${nodeLabel}</span></th>${matrix.accounts.map(
            (account) => {
              const item = account.nodes.find((n) => n.node === nodeLabel)
              return html`<td>${item ? cell(account.account, item) : ''}</td>`
            },
          )}</tr>`,
      )}</tbody></table></div>`
    : html`<p class="small muted">${t('fleet.emptyBody')}</p>`
  return html`${warn}<div data-sign-in-result role="status"></div>${signInDialog(matrix)}
${secHead(t('settings.accounts'), String(matrix.accounts.length))}
<ul class="list card card--flush">${matrix.accounts.map(
    (account) =>
      html`<li>${av('key', { size: 'sm' })}<a class="list__b" href="/settings/accounts/${account.account}"><span class="list__t">${account.account}</span><span class="list__s">${account.provider} · ${t(`accounts.mode.${account.credentialMode}` as never)}</span></a><span class="list__e">${readyOn(account.nodes.filter((n) => n.state === 'signed_in' || n.state === null).length)}${ic('chev-right', 'ic--sm')}</span></li>`,
  )}</ul>
<p class="small muted">${t('accounts.addHow')}</p>
${secHead(t('accounts.perNode'), t('accounts.perNodeAside'))}${table}`
}

/** One of the account's defaults (PLAN 5.18): a select that saves on its own form. */
function accountDefault(view: View, id: string, kind: 'model' | 'effort', value?: string): Html {
  const offers = view.c.accounts.offers(id)
  const list = ['', ...(kind === 'model' ? offers.models : offers.efforts)]
  const name = t(kind === 'model' ? 'accounts.defaultModel' : 'accounts.defaultEffort')
  const ctl = html`<form method="post" action="/api/accounts/${id}/model" class="acts"><input type="hidden" name="csrf" value="${view.csrf}"><input type="hidden" name="back" value="/settings/accounts/${id}">${select(
    name,
    kind,
    list.map((o): [string, string] => [o, o || t('chat.providerDefault')]),
    value ?? '',
  )}${btn(t('settings.save'), { kind: 'quiet', type: 'submit' })}</form>`
  return setRow({ id: `set-account-${kind}`, label: name, desc: t('accounts.defaultsBody'), ctl })
}

function accountOne(view: View, id: string): Html | undefined {
  const { c } = view
  const account = c.accounts.list().find((a) => a.id === id)
  if (!account) return undefined
  const matrix = c.redactor.redactDeep(c.signIns.matrix())
  const row = matrix.accounts.find((a) => a.account === id)
  return html`<div data-sign-in-result role="status"></div><div data-propose-result role="status"></div>${signInDialog({ accounts: row ? [row] : [] })}
<div class="card card--flush">${setRow({ label: account.id, desc: t(`accounts.modeBody.${account.credentialMode}` as never) })}${setRow({ label: t('accounts.provider'), ctl: html`<code>${account.provider}</code>` })}${setRow({ label: t('accounts.atOnce'), ctl: html`<span class="num">${account.maxConcurrent}</span>` })}${setRow({ label: t('accounts.health'), ctl: account.health === 'ok' ? badge('ok', t('accounts.healthOk')) : badge('wait', account.health), src: account.healthUntil ? t('accounts.until', { when: clock(account.healthUntil) }) : '' })}${account.pinned ? setRow({ label: t('accounts.pinnedTitle'), desc: t('accounts.pinnedBody') }) : ''}</div>
${secHead(t('accounts.defaults'))}<div class="card card--flush">${accountDefault(view, account.id, 'model', account.caps.defaultModel)}${accountDefault(view, account.id, 'effort', account.caps.defaultEffort)}</div>
${secHead(t('settings.nodes'))}
<ul class="list card card--flush">${(row?.nodes ?? []).map(
    (item) =>
      html`<li>${av('server', { size: 'sm', accent: item.online ? 'av--node' : 'av--off', dot: item.online ? true : 'off' })}<span class="list__b"><span class="list__t">${item.node}</span><span class="list__s">${item.lastSignIn ? t('accounts.lastSignIn', { when: relTime(item.lastSignIn) }) : item.state === 'not_allowed' ? t('accounts.notAllowedHere') : t('accounts.neverSignedIn')}</span></span><span class="list__e">${cell(account.id, item)}${toggle(t('accounts.allowedOn', { node: item.node }), item.state !== 'not_allowed', raw(`data-propose="/api/accounts/allow" data-account="${esc(account.id)}" data-node="${esc(item.node)}"`))}</span></li>`,
  )}</ul>
<p class="small muted">${t('accounts.allowHow')}</p>`
}

interface InstalledSkill {
  name: string
  version?: string
  description?: string
  source?: string
}

function skills(view: View): Html {
  const { c } = view
  const nodes = c.store.nodes().filter((node) => node.status === 'active')
  const byNode = new Map<string, InstalledSkill[]>()
  for (const node of nodes) {
    const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
    byNode.set(node.label, (metrics.skills ?? []) as InstalledSkill[])
  }
  const all = new Map<string, InstalledSkill>()
  for (const list of byNode.values())
    for (const skill of list) all.set(skill.name, all.get(skill.name) ?? skill)
  const names = [...all.keys()].sort()
  const allowedOn = (label: string, name: string) => {
    const node = c.store.nodeByLabel(label)
    const listed = node ? (c.policies.active(node.id)?.policy.master.skills ?? []) : []
    return { all: listed.includes('*'), on: listed.includes('*') || listed.includes(name) }
  }
  const onCount = (name: string) =>
    [...byNode].filter(
      ([label, list]) => list.some((s) => s.name === name) && allowedOn(label, name).on,
    ).length
  const projectRows = c.projects.list().map((project) => {
    const value = c.settings.get<string[] | undefined>('skills.enabled', {
      project: project.project,
    })
    return setRow({
      label: project.project,
      key: 'skills.enabled',
      ctl: html`<span class="chips">${value ? (value.length ? value.map((name) => html`<span class="chip">${name}</span>`) : t('skills.none')) : t('skills.everyOn')}</span>`,
      src: html`<a class="link" href="/settings/projects/${project.project}#set-skills.enabled">${t('skills.change')}</a>`,
    })
  })
  const installed = names.length
    ? html`<ul class="list card card--flush">${names.map((name) => {
        const skill = all.get(name) as InstalledSkill
        return html`<li>${av('bolt', { size: 'sm' })}<span class="list__b"><span class="list__t">${name}${skill.version ? html` <span class="small muted num">${skill.version}</span>` : ''}</span>${skill.description ? html`<span class="list__s clip">${skill.description}</span>` : ''}<span class="list__s clip">${skill.source ?? t('skills.localFolder')}</span></span><span class="list__e">${((n) => t(n === 1 ? 'skills.onOne' : 'skills.on', { n }))(onCount(name))}</span></li>`
      })}</ul>`
    : empty({ icon: 'bolt', title: t('skills.emptyTitle'), body: t('skills.emptyBody') })
  const table = names.length
    ? html`${secHead(t('accounts.perNode'), t('skills.perNodeAside'))}<div class="tablewrap"><table class="table"><caption class="sr">${t('skills.matrixCaption')}</caption><thead><tr><th scope="col">${t('skills.skill')}</th>${nodes.map((node) => html`<th scope="col">${node.label}</th>`)}</tr></thead><tbody>${names.map(
        (name) =>
          html`<tr><th scope="row"><span class="table__name">${ic('bolt')}${name}</span></th>${nodes.map(
            (node) => {
              if (!byNode.get(node.label)?.some((skill) => skill.name === name)) {
                return html`<td><span class="small muted">${t('skills.notInstalled')}</span></td>`
              }
              const state = allowedOn(node.label, name)
              return html`<td>${toggle(t('skills.onNode', { skill: name, node: node.label }), state.on, raw(`data-propose="/api/skills/node" data-node="${esc(node.label)}" data-skill="${esc(name)}"${state.all ? ' disabled' : ''}`))}</td>`
            },
          )}</tr>`,
      )}</tbody></table></div><p class="small muted">${t('skills.proposalHow')}</p>`
    : ''
  return html`<div data-propose-result role="status"></div>${secHead(t('skills.installed'), String(names.length))}${installed}
<p class="small muted">${t('skills.installHow')}</p>
${table}
${projectRows.length ? html`${secHead(t('skills.perProject'), t('skills.perProjectAside'))}<div class="card card--flush">${projectRows}</div>` : ''}
${sectionForm(view, 'skills')}`
}

function attribution(view: View): Html {
  return sectionForm(view, 'attribution')
}

function notifications(view: View): Html {
  return html`${sectionForm(view, 'notifications')}
${secHead(t('settings.thisDevice'))}<div data-push-result role="status"></div><div class="card card--flush">${setRow({ label: t('settings.push'), desc: t('settings.pushBody'), ctl: btn(t('settings.pushOn'), { icon: 'bell', kind: 'quiet', attrs: raw('data-push') }) })}</div>`
}

function security(view: View): Html {
  const sessions = view.c.store.webSessions()
  const passkeys = view.c.store.passkeys()
  return html`${sectionForm(view, 'security')}
${secHead(t('security.passkeys'), String(passkeys.length))}<div data-passkey-result role="status"></div>
${passkeys.length ? html`<ul class="list card card--flush">${passkeys.map((key) => html`<li>${av('key', { size: 'sm' })}<span class="list__b"><span class="list__t">${key.label}</span><span class="list__s">${t('security.passkeyLine', { added: clock(key.created_at), used: key.last_used_at ? clock(key.last_used_at) : t('time.never') })}</span></span>${ibtn('x', t('security.removePasskey', { label: key.label }), { cls: 'ibtn--plain', attrs: raw(`data-passkey-remove="${esc(key.id)}"`) })}</li>`)}</ul>` : html`<p class="small muted">${t('security.noPasskeys')}</p>`}
<p class="small muted">${t('security.passkeysBody')}</p>
<div class="acts">${btn(t('security.addPasskey'), { icon: 'plus', attrs: raw('data-passkey-add') })}</div>
${secHead(t('security.devices'), String(sessions.length))}
<ul class="list card card--flush">${sessions.map(
    (session) =>
      html`<li>${av('desktop', { size: 'sm' })}<span class="list__b"><span class="list__t">${t('security.session', { when: clock(session.created_at) })}</span><span class="list__s">${t('security.expires', { when: clock(session.expires_at) })}</span></span></li>`,
  )}</ul>
<div class="acts">${btn(t('security.signOut'), { kind: 'quiet', icon: 'logout', attrs: raw('data-post="/logout"') })}${btn(t('security.signOutAll'), { kind: 'danger', attrs: raw('data-post="/api/sessions/end"') })}</div>
<p class="small muted">${t('security.linkHow')}</p>`
}

// --- the page -----------------------------------------------------------------------------------

const RENDER: Record<SectionId, (view: View) => Html> = {
  general,
  models,
  work,
  loops,
  files,
  voice,
  backups,
  projects,
  nodes,
  accounts,
  connections,
  skills,
  attribution,
  notifications,
  security,
}

/** `/settings`, `/settings/<section>`, `/settings/<section>/<item>`. */
export function settingsPage(view: View, sectionId?: string, item?: string): Html | undefined {
  const q = view.url.searchParams.get('q') ?? ''
  // The two sections Connections replaced (PLAN 5.22) still open, for links sent before.
  const section = (
    sectionId === 'surfaces' || sectionId === 'connectors'
      ? 'connections'
      : (sectionId ?? 'general')
  ) as SectionId
  const icon = SECTIONS.find(([id]) => id === section)?.[1]
  if (!icon) return undefined
  let inner: Html | undefined
  let title = sectionTitle(section)
  let sub = ''
  if (item) {
    const one =
      section === 'nodes'
        ? nodeOne
        : section === 'projects'
          ? projectOne
          : section === 'accounts'
            ? accountOne
            : section === 'connections'
              ? item === 'telegram'
                ? (v: View) => telegramPage(v, (keys) => keysForm(v, [['', keys]], GLOBAL))
                : connectionPage
              : undefined
    inner = one?.(view, item)
    if (!inner) return undefined
    sub = title
    title = section === 'connections' && item === 'telegram' ? 'Telegram' : item
  } else {
    inner = RENDER[section](view)
  }
  const main = html`${pageTop({ icon, title, sub, back: item ? `/settings/${section}` : '/settings?menu' })}
${page(inner, { narrow: true })}`
  return shell({
    title,
    section: 'settings',
    state: shellState(view),
    side: settingsMenu(section, q, usageNav(view)),
    main,
    // On a phone, /settings alone (or a search) is the menu; a section is the main column.
    phone: !sectionId || q || view.url.searchParams.has('menu') ? 'list' : 'main',
  })
}
