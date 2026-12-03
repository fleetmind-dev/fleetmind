import type { Conductor } from '../conductor.js'
import {
  av,
  banner,
  btn,
  clock,
  type Html,
  html,
  ic,
  page,
  pageTop,
  raw,
  relTime,
  sdot,
  secHead,
  shell,
} from './html.js'
import { language, t } from './messages.js'
import { settingsMenu } from './settings.js'
import { shellState, type View } from './view.js'

// Subscription usage (PLAN 5.24, docs/mockups-clean `usage` in src/lib.mjs and account-usage*.html).

type Level = 'ok' | 'warn' | 'bad'
/** Calm until close to a limit: teal below 75 %, amber from 75 %, red from 90 %. */
export const level = (pct: number): Level => (pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : 'ok')

const ubar = (pct: number, label: string, size = '') =>
  html`<progress class="ubar ubar--${level(pct)}${size}" value="${Math.round(pct)}" max="100" aria-label="${label}">${Math.round(pct)}%</progress>`

const windowName = (window: string): string =>
  window === 'session' || window === 'weekly' ? t(`usage.window.${window}` as never) : window

const DAY = 86_400_000

/** A reset time, short for the meter: the hour today or tomorrow, else the weekday. */
function resetShort(at: number, now: number): string {
  const d = new Date(at)
  if (at - now < DAY) return clock(at).slice(-5)
  return new Intl.DateTimeFormat(language(), { weekday: 'short' }).format(d)
}

/** A reset time in full: weekday and hour, then how far away. */
function resetLong(at: number, now: number): string {
  const day = new Intl.DateTimeFormat(language(), { weekday: 'short' }).format(new Date(at))
  const rel = new Intl.RelativeTimeFormat(language(), { numeric: 'auto' })
  const ms = at - now
  const away =
    ms < 3_600_000
      ? rel.format(Math.max(1, Math.round(ms / 60_000)), 'minute')
      : ms < DAY
        ? rel.format(Math.round(ms / 3_600_000), 'hour')
        : rel.format(Math.round(ms / DAY), 'day')
  return `${day} ${clock(at).slice(-5)}, ${away}`
}

/** The windows of an account with a number, fullest first. */
function known(c: Conductor, accountId: string) {
  return c.accounts
    .usage(accountId)
    .filter((w): w is typeof w & { usedPercent: number } => w.usedPercent !== null)
    .sort((a, b) => b.usedPercent - a.usedPercent)
}

/**
 * The sidebar footer: one slim row with the tightest window of any account, which opens to one
 * meter per account, summed over every node signed in to it, the tightest window first with its
 * reset. Each meter opens the account usage page. Open or closed is saved per operator.
 */
export function usageNav(view: View, current = ''): Html {
  const { c } = view
  const accounts = c.accounts.list()
  if (!accounts.length) return raw('')
  const now = c.store.now()
  let worst: { name: string; window: string; pct: number } | undefined
  const one = (account: { id: string; label: string }) => {
    const href = `/usage/${encodeURIComponent(account.id)}`
    const on = current === account.id ? raw(' aria-current="page"') : ''
    const name = account.label || account.id
    const [top, ...rest] = known(c, account.id)
    if (!top)
      return html`<a class="use" href="${href}"${on}><span class="use__top"><span class="clip">${name}</span><span class="use__pct">?</span></span><span class="ubar ubar--none" aria-hidden="true"></span><span class="use__sub clip">${t('usage.unknownShort')}</span></a>`
    if (!worst || top.usedPercent > worst.pct)
      worst = { name, window: windowName(top.window).toLowerCase(), pct: top.usedPercent }
    const lv = level(top.usedPercent)
    const resets = top.resetAt ? t('usage.resets', { when: resetShort(top.resetAt, now) }) : ''
    const others = rest.map(
      (w) => `${windowName(w.window).toLowerCase()} ${Math.round(w.usedPercent)}%`,
    )
    return html`<a class="use" href="${href}"${on}><span class="use__top"><span class="clip">${name}</span><span class="use__pct use__pct--${lv}">${Math.round(top.usedPercent)}% ${windowName(top.window).toLowerCase()}${lv === 'ok' ? '' : html`<span class="sr">${t('usage.nearSr')}</span>`}</span></span>${ubar(top.usedPercent, t('usage.windowOf', { account: name, window: windowName(top.window) }))}<span class="use__sub clip">${[resets, ...others].filter(Boolean).join(' · ')}</span></a>`
  }
  const meters = accounts.map(one)
  const w = worst as { name: string; window: string; pct: number } | undefined
  const lv = w ? level(w.pct) : 'none'
  const sum = w
    ? html`<span class="use__pct use__pct--${lv}">${Math.round(w.pct)}%<span class="sr">${t('usage.summarySr', { account: w.name, window: w.window })}${lv === 'ok' ? '' : t('usage.nearSr')}</span></span><span class="usage__who clip" aria-hidden="true">${w.name}</span>`
    : html`<span class="use__pct">?</span><span class="usage__who clip">${t('usage.unknownTitle')}</span>`
  const open = c.store.usageOpen(view.operatorId) ? raw(' open') : ''
  return html`<details class="usage"${open}><summary class="usage__sum"><span class="usage__dot usage__dot--${lv}" aria-hidden="true"></span><span>${t('usage.summary')}</span>${sum}${ic('chev-down', 'ic--sm')}</summary>
<nav class="usage__list" aria-label="${t('usage.title')}">${meters}</nav></details>`
}

/** Seven days of daily peaks, newest last, and the peak of each of the three weeks before. */
function history(c: Conductor, accountId: string, window: string) {
  const now = c.store.now()
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const rows = c.store
    .accountUsageDays(accountId, day(now - 27 * DAY))
    .filter((row) => row.window === window)
  const peak = new Map(rows.map((row) => [row.day, row.peak]))
  const weekday = new Intl.DateTimeFormat(language(), { weekday: 'short', timeZone: 'UTC' })
  const week = [...Array(7).keys()]
    .map((i) => now - (6 - i) * DAY)
    .filter((ms) => peak.has(day(ms)))
    .map((ms) => [weekday.format(new Date(ms)), peak.get(day(ms)) as number] as const)
  const span = new Intl.DateTimeFormat(language(), {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
  const past = [1, 2, 3]
    .map((w) => {
      const end = now - w * 7 * DAY
      const days = [...Array(7).keys()].map((i) => peak.get(day(end - i * DAY)))
      const seen = days.filter((v): v is number => v !== undefined)
      const label = `${span.format(new Date(end - 6 * DAY))} – ${span.format(new Date(end))}`
      return seen.length ? ([label, Math.max(...seen)] as const) : undefined
    })
    .filter((v) => v !== undefined)
  return { week, past }
}

const bars = (rows: ReadonlyArray<readonly [string, number]>, what: string) =>
  html`<ul class="uhist card">${rows.map(([k, v]) => html`<li><span class="uhist__k">${k}</span>${ubar(v, `${what} ${k}`)}<span class="uhist__v use__pct--${level(v)}">${Math.round(v)}%${v >= 100 ? ` · ${t('usage.limitReached')}` : ''}</span></li>`)}</ul>`

/** What a meter opens: each window with its reset and source, who uses the account now, history. */
export function usagePage(view: View, accountId: string): Html | undefined {
  const { c } = view
  const account = c.accounts.get(accountId)
  if (!account) return undefined
  const now = c.store.now()
  const name = account.label || account.id
  const windows = known(c, account.id)
  const top = windows[0]
  const nodes = c.signIns.matrix().accounts.find((item) => item.account === account.id)?.nodes ?? []
  const allowed = nodes.filter((node) => node.state !== 'not_allowed')
  const settingsHref = `/settings/accounts/${encodeURIComponent(account.id)}`

  const note =
    top && level(top.usedPercent) === 'bad'
      ? banner({
          kind: 'warn',
          icon: 'clock',
          title: t('usage.nearTitle', {
            window: windowName(top.window),
            pct: Math.round(top.usedPercent),
            when: top.resetAt ? resetLong(top.resetAt, now) : t('usage.unknownReset'),
          }),
          body: t('usage.nearBody'),
        })
      : !top
        ? banner({ icon: 'info', title: t('usage.unknownTitle'), body: t('usage.unknownBody') })
        : ''

  const sources = [...new Set(windows.flatMap((w) => w.nodes))]
  const newest = Math.max(0, ...windows.map((w) => w.reportedAt))
  const limits = windows.length
    ? html`${secHead(t('usage.limits'), t('usage.summedOver', { n: sources.length }))}
<div class="card ulims">${windows.map((w) => html`<div class="ulim"><div class="ulim__top"><span>${windowName(w.window)}</span><b class="use__pct--${level(w.usedPercent)}">${Math.round(w.usedPercent)}%</b></div>${ubar(w.usedPercent, t('usage.windowOf', { account: name, window: windowName(w.window) }))}<p class="small muted">${w.resetAt ? t('usage.resets', { when: resetLong(w.resetAt, now) }) : t('usage.unknownReset')}</p></div>`)}
<p class="small muted ulims__src">${ic('info', 'ic--xs')}${t('usage.source', { nodes: sources.join(', '), when: relTime(newest, now) })} ${t('usage.scheduler')} <a class="link" href="${settingsHref}">${t('usage.caps')}</a></p></div>`
    : ''

  const signedIn = allowed.length
    ? html`<ul class="list card card--flush">${allowed.map((node) => {
        const again = node.state === 'expired' || node.state === 'not_signed_in'
        const state =
          node.state === null ? t('accounts.delivered') : t(`accounts.${node.state}` as never)
        return html`<li>${av('server', { size: 'sm', accent: node.online ? 'av--node' : 'av--off', dot: node.online ? true : 'off' })}<span class="list__b"><span class="list__t">${node.node}</span><span class="list__s">${state}</span></span><span class="list__e">${again ? btn(t('usage.signInAgain'), { href: settingsHref }) : ''}</span></li>`
      })}</ul>`
    : html`<p class="muted small">${t('usage.noNodes')}</p>`

  const workers = c.store.activeWorkers({ accountId: account.id })
  const using = workers.length
    ? html`<ul class="list card card--flush">${workers.map((worker) => {
        const node = c.store.node(worker.node_id)?.label ?? worker.node_id
        const thread = c.store.threadOfWorker(worker.id)
        const title = thread?.title ?? t('usage.worker', { purpose: worker.purpose })
        const body = html`<span class="list__t clip">${title}</span><span class="list__s clip">${sdot('run')}${t('task.running')} · ${node}${worker.model ? ` · ${worker.model}` : ''}</span>`
        return html`<li>${av('server', { size: 'sm', accent: 'av--node' })}${thread ? html`<a class="list__b" href="/chats/task/${c.threads.tag(thread)}">${body}</a>` : html`<span class="list__b">${body}</span>`}${thread ? ic('chev-right', 'ic--sm') : raw('<span></span>')}</li>`
      })}</ul>`
    : html`<p class="muted small">${t('usage.noWorkers')}</p>`

  const weekly = windows.find((w) => w.window === 'weekly') ?? top
  const hist = weekly ? history(c, account.id, weekly.window) : { week: [], past: [] }
  const historyHtml = html`${hist.week.length ? html`${secHead(t('usage.thisWeek'), t('usage.thisWeekAside', { window: windowName(weekly?.window ?? '') }))}${bars(hist.week, t('usage.usedOn'))}` : ''}${hist.past.length ? html`${secHead(t('usage.earlier'), t('usage.earlierAside'))}${bars(hist.past, t('usage.weekOf'))}` : ''}`

  const inner = html`${note}${limits}
${secHead(t('usage.nodes'))}${signedIn}
${secHead(t('usage.using'), workers.length ? '' : t('usage.none'))}${using}
${historyHtml}
<div class="acts">${btn(t('usage.settings'), { href: settingsHref, kind: 'quiet' })}</div>`
  const main = html`${pageTop({ icon: 'key', title: name, sub: t('usage.sub'), back: '/settings/accounts' })}
${page(inner, { narrow: true })}`
  return shell({
    title: t('usage.pageTitle', { account: name }),
    section: 'settings',
    state: shellState(view),
    side: settingsMenu('accounts', '', usageNav(view, account.id)),
    main,
  })
}
