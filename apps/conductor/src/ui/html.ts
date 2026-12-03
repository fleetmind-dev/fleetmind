import { type IconName, SPRITE } from './icons.js'
import { clientMessages, language, t } from './messages.js'

/** Markup that is already safe. Everything else put into `html` is escaped. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value
  }
}

export const raw = (value: string): Html => new Html(value)

export const esc = (value: unknown): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

type Part = Html | string | number | null | undefined | false | Part[]

const part = (value: Part): string => {
  if (value === null || value === undefined || value === false) return ''
  if (value instanceof Html) return value.value
  if (Array.isArray(value)) return value.map(part).join('')
  return esc(value)
}

/** A template that escapes every value, unless the value is `Html`. */
export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  let out = strings[0] ?? ''
  values.forEach((value, i) => {
    out += part(value) + (strings[i + 1] ?? '')
  })
  return new Html(out)
}

// --- small pieces (the names follow docs/mockups/src/lib.mjs) -----------------------------------

export const ic = (name: IconName, cls = ''): Html =>
  html`<svg class="ic${cls ? ` ${cls}` : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`

/** A state: a small dot beside a word, never colour alone (docs/mockups-clean). */
export type Tone = 'ok' | 'wait' | 'bad' | 'off' | 'run'
export const sdot = (tone: Tone): Html =>
  html`<span class="sdot sdot--${tone}" aria-hidden="true"></span>`
export const badge = (tone: Tone, text: string): Html =>
  html`<span class="badge badge--${tone}">${sdot(tone)}${text}</span>`

export const tag = (text: string, kind = ''): Html =>
  html`<span class="tag${kind ? ` tag--${kind}` : ''}">${kind === 'sens' ? ic('shield') : ''}${text}</span>`

export const chip = (text: string): Html => html`<span class="chip">${text}</span>`

interface BtnOptions {
  href?: string
  kind?: string
  icon?: IconName
  attrs?: Html
  type?: 'button' | 'submit'
}
export function btn(text: string, options: BtnOptions = {}): Html {
  const kinds = options.kind ? options.kind.split(' ').map((k) => ` btn--${k}`) : []
  const cls = `btn${kinds.join('')}`
  const inner = html`${options.icon ? ic(options.icon, 'ic--sm') : ''}${text}`
  return options.href
    ? html`<a class="${cls}" href="${options.href}" ${options.attrs ?? ''}>${inner}</a>`
    : html`<button class="${cls}" type="${options.type ?? 'button'}" ${options.attrs ?? ''}>${inner}</button>`
}

export function ibtn(
  icon: IconName,
  label: string,
  options: { href?: string; cls?: string; attrs?: Html } = {},
): Html {
  return options.href
    ? html`<a class="ibtn ${options.cls ?? ''}" href="${options.href}" aria-label="${label}" title="${label}" ${options.attrs ?? ''}>${ic(icon)}</a>`
    : html`<button class="ibtn ${options.cls ?? ''}" type="button" aria-label="${label}" title="${label}" ${options.attrs ?? ''}>${ic(icon)}</button>`
}

/**
 * An avatar tile: an icon on a neutral square, with an optional online dot. `accent` is
 * `av--node` (a machine), `av--master` (the teal circle) or `av--off` (the default).
 */
export function av(
  icon: IconName,
  options: { size?: string; accent?: string; dot?: boolean | 'off' } = {},
): Html {
  const size = options.size ? ` av--${options.size}` : ''
  const dot =
    options.dot === undefined || options.dot === false
      ? ''
      : html`<span class="av__dot${options.dot === 'off' ? ' av__dot--off' : ''}" aria-hidden="true"></span>`
  return html`<span class="av${size} ${options.accent ?? 'av--off'}">${ic(icon)}${dot}</span>`
}

export const kv = (pairs: Array<[string, Part]>): Html =>
  html`<dl class="kv">${pairs.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`

export function meter(label: string, value: string, pct: number): Html {
  const n = Math.max(0, Math.min(100, Math.round(pct)))
  return html`<div class="meter"><div class="meter__top"><span>${label}</span><b class="num">${value}</b></div><progress value="${n}" max="100" aria-label="${label}"${n > 70 ? raw(' class="is-high"') : ''}>${n}%</progress></div>`
}

export const empty = (o: { icon: IconName; title: string; body: string; extra?: Html }): Html =>
  html`<div class="empty"><span class="empty__ic">${ic(o.icon)}</span><h2>${o.title}</h2><p>${o.body}</p>${o.extra ?? ''}</div>`

export function banner(o: {
  kind?: 'warn' | 'bad' | 'ok' | ''
  icon?: IconName
  title: string
  body?: string
  action?: Html
}): Html {
  const kind = o.kind ?? ''
  return html`<div class="banner${kind ? ` banner--${kind}` : ''}" role="${kind === 'bad' ? 'alert' : 'status'}">${ic(o.icon ?? 'info')}<div><p class="banner__t">${o.title}</p>${o.body ? html`<p>${o.body}</p>` : ''}</div>${o.action ?? raw('<span></span>')}</div>`
}

export const sec = (title: string, inner: Part, aside: Part = ''): Html =>
  html`<section class="sec"><div class="sec__head"><h2>${title}</h2>${aside ? html`<span class="sec__aside">${aside}</span>` : ''}</div>${inner}</section>`

export const secHead = (title: string, aside: Part = ''): Html =>
  html`<div class="sec__head"><h2>${title}</h2>${aside ? html`<span class="sec__aside">${aside}</span>` : ''}</div>`

export function select(
  label: string,
  name: string,
  options: Array<[value: string, text: string]>,
  selected: string,
  attrs: Html = raw(''),
): Html {
  return html`<span class="select"><select name="${name}" aria-label="${label}" ${attrs}>${options.map(([value, text]) => html`<option value="${value}"${value === selected ? raw(' selected') : ''}>${text}</option>`)}</select>${ic('chev-down', 'ic--sm')}</span>`
}

export const toggle = (label: string, on: boolean, attrs: Html = raw('')): Html =>
  html`<input class="switch" type="checkbox" role="switch" aria-label="${label}"${on ? raw(' checked') : ''} ${attrs}>`

/** One settings row: label, key and description on the left; control and source on the right. */
export function setRow(o: {
  label: string
  key?: string
  desc?: string
  ctl?: Part
  src?: Part
  tags?: Part
  err?: string
  id?: string
  /** A control that needs the full width: option cards, a sentence of controls. */
  wide?: boolean
  attrs?: Html
}): Html {
  return html`<div class="set${o.wide ? ' set--wide' : ''}"${o.id ? raw(` id="${esc(o.id)}"`) : ''}${o.attrs ? html` ${o.attrs}` : ''}><div class="set__l"><span class="set__label">${o.label}${o.tags ?? ''}</span>${o.key ? html`<code class="set__key">${o.key}</code>` : ''}${o.desc ? html`<p class="set__desc">${o.desc}</p>` : ''}</div><div class="set__ctl">${o.ctl ?? ''}${o.src ? html`<span class="set__src">${o.src}</span>` : ''}</div>${o.err ? html`<p class="field__err set__err">${ic('alert', 'ic--sm')}${o.err}</p>` : ''}</div>`
}

export const page = (inner: Part, o: { narrow?: boolean; wide?: boolean } = {}): Html =>
  html`<div class="page"><div class="page__in${o.narrow ? ' page__in--narrow' : ''}${o.wide ? ' page__in--wide' : ''}">${inner}</div></div>`

const menuBtn = (): Html =>
  html`<button class="ibtn only-phone" type="button" popovertarget="drawer" aria-label="${t('nav.openMenu')}">${ic('panel')}</button>`

/** Top bar beside the chat: the menu (or back) on a phone, a title pill, the page's actions. */
export function pageTop(o: {
  icon: IconName
  title: string
  sub?: string
  right?: Part
  back?: string
}): Html {
  const left = o.back
    ? ibtn('chev-left', t('nav.back'), { href: o.back, cls: 'only-phone' })
    : menuBtn()
  return html`<header class="top"><div class="top__l">${left}</div><div class="hpill"><span class="av av--sm av--off">${ic(o.icon)}</span><h1 class="hpill__t"><span class="hpill__title clip">${o.title}</span>${o.sub ? html`<span class="hpill__sub clip">${o.sub}</span>` : ''}</h1></div><div class="top__r">${o.right ?? ''}</div></header>`
}

export const relTime = (ts: number | null | undefined, now = Date.now()): string => {
  if (!ts) return t('time.never')
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return t('time.now')
  if (s < 3600) return t('time.minutes', { n: Math.round(s / 60) })
  if (s < 86400) return t('time.hours', { n: Math.round(s / 3600) })
  const days = Math.round(s / 86400)
  return t(days === 1 ? 'time.daysOne' : 'time.days', { n: days })
}

export const clock = (ts: number): string => {
  const d = new Date(ts)
  const today = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  // The local date, like the hours: toISOString would give the UTC day.
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return d.toDateString() === today.toDateString() ? hm : `${day} ${hm}`
}

// --- the page shell -----------------------------------------------------------------------------

export type Section =
  | 'chat'
  | 'projects'
  | 'fleet'
  | 'scheduled'
  | 'artifacts'
  | 'audit'
  | 'waiting'
  | 'settings'

const RAIL: Array<[Section, string, string, IconName]> = [
  ['chat', 'nav.chats', '/', 'chat'],
  ['projects', 'nav.projects', '/projects', 'folder'],
  ['fleet', 'nav.fleet', '/fleet', 'fleet'],
  ['scheduled', 'nav.scheduled', '/scheduled', 'clock'],
  ['artifacts', 'nav.artifacts', '/artifacts', 'box'],
  ['audit', 'nav.audit', '/audit', 'audit'],
]

export interface ShellState {
  /** Requests that wait for the operator, shown on the rail. */
  waiting: number
  nodesOnline: number
  nodesTotal: number
  csrf: string
  /** The operator's theme: `light`, `dark` or `system` (PLAN 5.27). */
  theme?: string
  /** The usage meters, also shown in the drawer on a phone (PLAN 5.24). */
  usage?: Html
}

const cur = (on: boolean) => (on ? raw(' aria-current="page"') : '')

function rail(active: Section, s: ShellState): Html {
  const waiting = s.waiting
    ? html`<span class="count count--wait">${s.waiting}<span class="sr"> ${t('nav.waitingSr')}</span></span>`
    : ''
  return html`<nav class="rail" aria-label="${t('nav.sections')}">
<a class="av av--sm av--mark rail__mark" href="/" aria-label="${t('nav.home')}">${ic('mark')}</a>
${RAIL.map(([id, key, href, icon]) => html`<a class="rail__item" href="${href}"${cur(active === id)}><span class="rail__ic">${ic(icon)}</span>${t(key as never)}</a>`)}
<span class="rail__gap"></span>
<a class="rail__item" href="/waiting"${cur(active === 'waiting')}><span class="rail__ic">${ic('shield-alert')}</span>${t('nav.waiting')}${waiting}</a>
<a class="rail__item" href="/settings"${cur(active === 'settings')}><span class="rail__ic">${ic('sliders')}</span>${t('nav.settings')}</a>
</nav>`
}

function drawer(active: Section, s: ShellState): Html {
  return html`<nav class="drawer" id="drawer" popover aria-label="${t('nav.sections')}">
<div class="drawer__head"><span class="av av--mark">${ic('mark')}</span><div><p class="drawer__name">Fleetmind</p><p class="drawer__sub"><span class="dot dot--ok" aria-hidden="true"></span> ${t('nav.nodesOnline', { online: s.nodesOnline, total: s.nodesTotal })}</p></div>${ibtn('sliders', t('nav.settings'), { href: '/settings' })}</div>
<div class="drawer__nav">
${RAIL.map(([id, key, href, icon]) => html`<a href="${href}"${cur(active === id)}>${ic(icon)}${t(key as never)}</a>`)}
<a href="/waiting"${cur(active === 'waiting')}>${ic('shield-alert')}${t('nav.waitingLong')}${s.waiting ? html`<span class="count count--wait">${s.waiting}</span>` : ''}</a>
<a href="/settings"${cur(active === 'settings')}>${ic('sliders')}${t('nav.settings')}</a>
</div>
<span class="drawer__gap"></span>
${s.usage ?? ''}
<a class="drawer__me" href="/settings/security"><span class="av av--sm av--off">${ic('user')}</span><span class="list__b"><span class="list__t">${t('nav.operator')}</span><span class="list__s">${t('nav.signedInHere')}</span></span>${ic('chev-right')}</a>
</nav>`
}

/** The address-bar colour follows the operator's theme when one is forced, else the system's. */
export const barMedia = (scheme: 'light' | 'dark', theme: string): string =>
  theme === 'light' || theme === 'dark'
    ? theme === scheme
      ? 'all'
      : 'not all'
    : `(prefers-color-scheme: ${scheme})`

const head = (title: string, csrf = '', theme = 'system'): Html => html`<!doctype html>
<html lang="${language()}" dir="ltr"${theme === 'light' || theme === 'dark' ? html` data-theme="${theme}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#f1f6f3" data-scheme="light" media="${barMedia('light', theme)}">
<meta name="theme-color" content="#0e1411" data-scheme="dark" media="${barMedia('dark', theme)}">
${csrf ? html`<meta name="csrf" content="${csrf}">` : ''}
<title>${title} · Fleetmind</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/icon-192.png">
<link rel="stylesheet" href="/assets/tokens.css">
<link rel="stylesheet" href="/assets/style.css">
<link rel="stylesheet" href="/assets/app.css">
<script src="/assets/app.js" defer></script>
</head>`

/**
 * One full page in the app shell: the rail, a side column (the chat list or a section menu), the
 * main column and the drawer that replaces the rail on a phone. `phone: 'list'` shows the side
 * column on a phone instead of the main one.
 */
export function shell(o: {
  title: string
  section: Section
  state: ShellState
  side: Part
  main: Part
  work?: Part
  after?: Part
  phone?: 'main' | 'list'
  /** The main column reloads itself every few seconds while the page is visible. */
  refresh?: boolean
}): Html {
  return html`${head(o.title, o.state.csrf, o.state.theme)}
<body class="app" data-phone="${o.phone ?? 'main'}" data-messages="${clientMessages()}">
${raw(SPRITE)}
<a class="skip" href="#main">${t('nav.skip')}</a>
${rail(o.section, o.state)}
${o.side}
<main id="main" class="main"${o.refresh ? raw(' data-refresh="10"') : ''}>
${o.main}
</main>
${o.work ?? ''}
${drawer(o.section, o.state)}
${o.after ?? ''}
</body>
</html>
`
}

/** A page outside the app shell (sign-in). */
export function doc(title: string, body: Part, cls = ''): Html {
  return html`${head(title)}
<body class="${cls}" data-messages="${clientMessages()}">
${raw(SPRITE)}
${body}
</body>
</html>
`
}
