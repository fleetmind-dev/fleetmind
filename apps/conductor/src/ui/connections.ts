import type { Connection } from '../connections.js'
import type { TelegramSurface } from '../telegram.js'
import {
  av,
  badge,
  banner,
  btn,
  clock,
  esc,
  type Html,
  html,
  ibtn,
  ic,
  raw,
  relTime,
  secHead,
  select,
  setRow,
  tag,
} from './html.js'
import type { IconName } from './icons.js'
import { t } from './messages.js'
import type { View } from './view.js'

/**
 * Settings › Connections (docs/mockups-clean settings-connections*.html, PLAN 5.22): chat
 * surfaces and tools on one page, Connect Telegram, Add custom MCP, its OAuth sign-in and the
 * access of each of its tools. The page script (`app.js`) posts the dialogs' forms.
 */

const BASE = '/settings/connections'

type Telegram = {
  on: boolean
  fromEnv: boolean
  bot?: string
  status?: TelegramSurface['status']
  paired: number
}

function telegramOf(view: View): Telegram {
  const { c } = view
  const surface = c.chat.surface('telegram') as { status?: TelegramSurface['status'] } | undefined
  return {
    on: surface !== undefined,
    fromEnv: c.telegramSetup.fromEnv,
    bot: c.store.kvGet('telegram.connected') ?? undefined,
    status: surface?.status,
    paired: c.store.operators().filter((o) => o.chat_surface === 'telegram').length,
  }
}

const count = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** A list row: an icon tile, a title and line, and what sits at the end. */
const row = (icon: IconName, title: Html | string, sub: Html | string, end: Html, href = '') =>
  html`<li>${av(icon, { size: 'sm' })}${href ? html`<a class="list__b" href="${href}"><span class="list__t">${title}</span><span class="list__s">${sub}</span></a>` : html`<span class="list__b"><span class="list__t">${title}</span><span class="list__s">${sub}</span></span>`}<span class="list__e">${end}</span></li>`

function dialog(o: { title: string; icon: IconName; body: Html; foot: Html; attrs?: Html }): Html {
  return html`<div class="scrim"><section class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-t" ${o.attrs ?? ''}>
<div class="dialog__head">${av(o.icon, { size: 'sm' })}<h2 class="dialog__title" id="dlg-t">${o.title}</h2>${ibtn('x', t('conn.close'), { href: BASE })}</div>
${o.body}
<div class="dialog__foot">${o.foot}</div>
</section></div>`
}

const field = (label: string, ctl: Html, help: Html | string = '') =>
  html`<label class="field"><span class="field__label">${label}</span>${ctl}${help ? html`<span class="field__help">${help}</span>` : ''}</label>`

/** Checkboxes fed by real data: projects, accounts or nodes (PLAN 5.16 pickers). */
function picks(name: string, items: string[], checked: (item: string) => boolean): Html {
  if (!items.length) return html`<span class="field__help">${t('conn.noneYet')}</span>`
  return html`<span class="chips">${items.map((item) => html`<label class="chip chip--pick"><input type="checkbox" name="${name}" value="${item}"${checked(item) ? raw(' checked') : ''}>${item}</label>`)}</span>`
}

const activeNodes = (view: View) =>
  view.c.store
    .nodes()
    .filter((node) => node.status === 'active')
    .map((node) => node.label)

const projectNames = (view: View) => view.c.projects.list().map((project) => project.project)
const accountIds = (view: View) => view.c.accounts.list().map((account) => account.id)
// A scope names things not registered yet; leaving them out would drop them on Save, and an
// empty project list means every project.
const also = (items: string[], current: string[]) => [...new Set([...items, ...current])]

// --- the page ---------------------------------------------------------------------------------

function kindIcon(connection: Connection): IconName {
  const kind = connection.config.kind
  return kind === 'mcp-http' ? 'globe' : kind === 'api' ? 'plug' : 'term'
}

/** One line on what a connection is and how it signs in, as the mockup's rows say it. */
function line(view: View, connection: Connection): string {
  const { config } = connection
  const parts: string[] = []
  if (config.kind === 'mcp-http') {
    parts.push(t('conn.customRemote'))
    parts.push(
      config.oauth
        ? 'OAuth'
        : Object.keys(config.headers).length || config.secret
          ? t('conn.headers')
          : t('conn.noSignIn'),
    )
  } else if (config.kind === 'mcp-stdio') {
    const nodes = connection.nodeIds.map((id) => view.c.store.node(id)?.label ?? id)
    parts.push(t('conn.customLocal', { nodes: nodes.join(', ') || t('node.none') }))
  } else {
    parts.push(config.kind === 'api' ? t('conn.api') : t('conn.cli'))
  }
  if (config.kind === 'mcp-http' || config.kind === 'mcp-stdio') {
    const list = config.tools
    if (list) {
      const allowed = Object.values(list).filter((access) => access !== 'blocked').length
      parts.push(t('conn.toolsAllowed', { n: allowed, total: Object.keys(list).length }))
    }
  }
  parts.push(
    connection.brandsOutput === 'no'
      ? t('connectors.clean')
      : t(connection.brandsOutput === 'yes' ? 'connectors.brands' : 'connectors.unknown'),
  )
  if (connection.projects.length) parts.push(connection.projects.join(', '))
  return parts.join(' · ')
}

function stateEnd(connection: Connection): Html {
  if (connection.state === 'needs_sign_in') {
    return html`${badge('wait', t('conn.signInNeeded'))}${btn(t('conn.signIn'), { attrs: raw(`data-mcp-signin="${esc(connection.id)}"`) })}`
  }
  return badge('ok', t('surfaces.connected'))
}

export function connections(view: View): Html {
  const { c } = view
  const tg = telegramOf(view)
  const replies = c.settings.get<string>('surfaces.telegram.voiceReplies')
  const devices = c.store.webSessions().length
  const telegramRow = tg.on
    ? row(
        'plane',
        'Telegram',
        [
          tg.bot ? `@${tg.bot}` : tg.fromEnv ? t('conn.fromEnv') : t('surfaces.inVault'),
          count(tg.paired, t('conn.pairedOne'), t('conn.paired', { n: tg.paired })),
          t(`conn.replies.${replies}` as never),
        ].join(' · '),
        html`${tg.status?.connected === false ? badge('bad', t('surfaces.notConnected')) : badge('ok', t('surfaces.connected'))}${ibtn('chev-right', t('conn.telegramSettings'), { href: `${BASE}/telegram`, cls: 'ibtn--plain' })}`,
      )
    : row(
        'plane',
        'Telegram',
        t('conn.telegramPitch'),
        btn(t('conn.connectTelegram'), { kind: 'primary', href: `${BASE}?dialog=telegram` }),
      )
  const surfaces = html`${secHead(t('conn.surfaces'))}<ul class="list card card--flush">${telegramRow}${row('globe', t('surfaces.web'), count(devices, t('conn.webOne'), t('conn.web', { n: devices })), badge('ok', t('surfaces.on')))}</ul>`
  const list = c.redactor.redactDeep(c.connections.list())
  const add = btn(t('conn.addMcp'), { icon: 'plus', href: `${BASE}?dialog=add` })
  const tools = list.length
    ? html`${secHead(t('conn.tools'), String(list.length))}<ul class="list card card--flush">${list.map(
        (connection) =>
          row(
            kindIcon(connection),
            connection.label || connection.id,
            line(view, connection),
            stateEnd(connection),
            `${BASE}/${connection.id}`,
          ),
      )}</ul><div class="acts">${add}</div>`
    : html`${secHead(t('conn.tools'))}<div class="card empty empty--card"><span class="empty__ic">${ic('plug')}</span><h2>${t('conn.emptyTitle')}</h2><p>${t('conn.emptyBody')}</p><div class="acts">${btn(t('conn.addMcp'), { icon: 'plus', kind: 'primary', href: `${BASE}?dialog=add` })}</div></div>`
  const which = view.url.searchParams.get('dialog')
  const open =
    which === 'telegram' && !tg.on
      ? telegramDialog(view)
      : which === 'add' || which === 'add-local'
        ? addDialog(view, which === 'add-local')
        : ''
  return html`<div data-conn-result role="status"></div>${surfaces}
${tools}
<p class="small muted">${t('conn.how')}</p>${open}`
}

// --- Connect Telegram ---------------------------------------------------------------------------

function telegramDialog(view: View): Html {
  const setup = view.c.telegramSetup.start()
  const body = html`<ol class="stepper" data-tg-steps>
<li><div><b>${t('conn.tgStep1')}</b><p class="small muted">${t('conn.tgStep1Body')}</p>
<pre class="codeblock">${t('conn.tgName')}      ${setup.name}
${t('conn.tgUsername')}  ${setup.username}</pre>
<div class="acts">${btn(t('conn.openBotFather'), { icon: 'ext', href: setup.botFather, attrs: raw('target="_blank" rel="noopener noreferrer"') })}${btn(t('conn.copyUsername'), { icon: 'copy', kind: 'quiet', attrs: raw(`data-copy="${esc(setup.username)}"`) })}</div></div></li>
<li><div><b>${t('conn.tgStep2')}</b>
<label class="field"><span class="sr">${t('conn.tgStep2')}</span><textarea class="input input--area" rows="3" name="token" autocomplete="off" spellcheck="false" placeholder="${t('conn.tgPlaceholder')}" aria-describedby="tg-err" data-tg-token></textarea></label>
<p class="field__err" id="tg-err" hidden></p>
<p class="small muted">${t('conn.tgKept')}</p></div></li>
<li><div><b>${t('conn.tgStep3')}</b><p class="small muted">${t('conn.tgStep3Body')}</p></div></li>
</ol>
<ol class="stepper" data-tg-pair hidden>
<li class="is-done"><div><b>${t('conn.tgCreated')}</b></div></li>
<li class="is-done"><div><b data-tg-checked></b><p class="small muted">${t('conn.tgCheckedBody')}</p></div></li>
<li><div><b>${t('conn.tgStep3')}</b><p class="small muted">${t('conn.tgPairBody')}</p>
<div class="acts">${btn(t('conn.openTelegram'), { kind: 'primary', icon: 'ext', href: '#', attrs: raw('data-tg-link target="_blank" rel="noopener noreferrer"') })}${btn(t('conn.copyLink'), { icon: 'copy', kind: 'quiet', attrs: raw('data-copy=""') })}</div>
<p class="live" role="status">${ic('spin', 'spin')}<span data-tg-wait></span></p></div></li>
</ol>`
  return dialog({
    title: t('conn.connectTelegram'),
    icon: 'plane',
    body,
    foot: html`${btn(t('conn.cancel'), { href: BASE, kind: 'quiet' })}${btn(t('conn.checkToken'), { kind: 'primary', attrs: raw('data-tg-check') })}`,
    attrs: raw('data-tg-dialog'),
  })
}

/** Settings › Connections › Telegram (settings-connections-telegram-done.html). */
export function telegramPage(view: View, keys: (keys: string[]) => Html): Html {
  const { c } = view
  const tg = telegramOf(view)
  if (!tg.on) return html`${connections(withDialog(view, 'telegram'))}`
  const operators = c.store.operators().filter((o) => o.chat_surface === 'telegram')
  const since = c.store.kvGet('telegram.connectedAt')
  const listening = [
    since ? t('conn.listeningSince', { when: clock(Number(since)) }) : '',
    t('surfaces.lastUpdate', {
      when: tg.status?.lastUpdateAt ? relTime(tg.status.lastUpdateAt) : t('time.never'),
    }),
  ]
    .filter(Boolean)
    .join(' · ')
  const done = view.url.searchParams.has('connected')
    ? banner({ kind: 'ok', icon: 'check', title: t('conn.tgDone'), body: t('conn.tgDoneBody') })
    : ''
  return html`${done}<div data-test-result role="status"></div><div data-conn-result role="status"></div>
${secHead(t('conn.bot'))}<div class="card card--flush">${setRow({ label: tg.bot ? `@${tg.bot}` : 'Telegram', desc: listening, ctl: tg.status?.connected === false ? badge('bad', t('surfaces.notConnected')) : badge('ok', t('surfaces.connected')) })}${setRow({ label: t('surfaces.allowed'), desc: t('conn.pairedBody'), ctl: html`<span class="acts">${operators.map((o) => tag(t('conn.pairedTag', { role: o.role === 'owner' ? t('surfaces.owner') : o.id, when: clock(o.created_at) })))}${btn(t('conn.pairAnother'), { kind: 'quiet', icon: 'plus', attrs: raw('data-tg-pair-another') })}</span>` })}${setRow({ label: t('surfaces.test'), desc: t('surfaces.testBody'), ctl: btn(t('conn.sendTest'), { icon: 'send', attrs: raw(`data-test-message${c.store.operators().length ? '' : ' disabled'}`) }) })}</div>
${secHead(t('conn.replies'))}${keys(['surfaces.telegram.voiceReplies', 'surfaces.telegram.topics'])}
${tg.fromEnv ? html`<p class="small muted">${t('conn.fromEnvBody')}</p>` : html`${secHead(t('conn.disconnect'))}<div class="card card--flush">${setRow({ label: t('conn.disconnectBot'), desc: t('conn.disconnectBody'), ctl: btn(t('conn.disconnect'), { kind: 'danger', attrs: raw('data-tg-disconnect') }) })}</div>`}`
}

function withDialog(view: View, which: string): View {
  const url = new URL(view.url)
  url.searchParams.set('dialog', which)
  return { ...view, url }
}

// --- Add custom MCP -----------------------------------------------------------------------------

/** A vault secret picked by name, never typed (settings-connections-add-headers.html). */
function secretPick(view: View, label: string, name: string): Html {
  const names = view.vault?.names ?? []
  const options: Array<[string, string]> = names.map((n) => [n, n])
  if (view.vault?.writable) options.push(['', t('conn.newSecret')])
  if (!options.length) options.push(['', t('conn.noSecrets')])
  return select(label, name, options, names[0] ?? '', raw('data-secret-pick'))
}

function pairRow(view: View, kind: 'header' | 'env'): Html {
  const label = kind === 'header' ? t('conn.headerName') : t('conn.envName')
  return html`<div class="hdr" data-pair-row="${kind}"><input class="input" name="${kind}-name" aria-label="${label}" placeholder="${kind === 'header' ? 'X-Api-Key' : 'API_TOKEN'}" autocomplete="off" spellcheck="false">${secretPick(view, t('conn.secretFor'), `${kind}-secret`)}${ibtn('x', t('conn.removeRow'), { cls: 'ibtn--plain', attrs: raw('data-pair-remove') })}<span class="hdr__new"${view.vault?.names.length ? raw(' hidden') : ''}><input class="input input--mono" name="${kind}-new-name" aria-label="${t('conn.newSecretName')}" placeholder="${t('conn.newSecretName')}" autocomplete="off" spellcheck="false"><input class="input" type="password" name="${kind}-new-value" aria-label="${t('conn.newSecretValue')}" placeholder="${t('conn.newSecretValue')}" autocomplete="new-password"></span></div>`
}

function seg(label: string, items: Array<[value: string, text: string]>, on: string, data: string) {
  return html`<div class="seg" role="group" aria-label="${label}">${items.map(([value, text]) => html`<button type="button" ${raw(`data-${data}="${esc(value)}"`)} aria-pressed="${String(value === on)}">${text}</button>`)}</div>`
}

function addDialog(view: View, local: boolean): Html {
  const nodes = activeNodes(view)
  const where = html`<div class="field"><span class="field__label">${t('conn.where')}</span><div class="seg" role="group" aria-label="${t('conn.where')}"><a href="${BASE}?dialog=add"${local ? '' : raw(' aria-current="true"')}>${t('conn.remote')}</a><a href="${BASE}?dialog=add-local"${local ? raw(' aria-current="true"') : ''}>${t('conn.local')}</a></div></div>`
  const remote = html`${field(t('conn.url'), html`<input class="input" type="url" name="url" required placeholder="https://mcp.example.com/mcp" autocomplete="off">`, t('conn.urlHelp'))}
<div class="field"><span class="field__label">${t('conn.signInField')}</span>${seg(
    t('conn.signInField'),
    [
      ['none', t('conn.none')],
      ['headers', t('conn.headers')],
      ['oauth', 'OAuth'],
    ],
    'none',
    'auth',
  )}
<div data-auth-panel="headers" hidden>${pairRow(view, 'header')}<span class="field__help">${t('conn.headersHelp')}</span>${btn(t('conn.addHeader'), { icon: 'plus', kind: 'quiet', attrs: raw('data-pair-add="header"') })}</div>
<span class="field__help" data-auth-panel="oauth" hidden>${t('conn.oauthHelp')}</span></div>
<div class="field"><span class="field__label">${t('conn.nodes')}</span><span class="field__help">${t('conn.nodesHelp')}</span>${picks('nodes', nodes, () => true)}</div>`
  const stdio = html`${field(
    t('conn.runsOn'),
    nodes.length
      ? select(
          t('conn.runsOn'),
          'node',
          nodes.map((n): [string, string] => [n, n]),
          nodes[0] ?? '',
        )
      : html`<span class="field__help">${t('conn.noNodes')}</span>`,
    t('conn.runsOnHelp'),
  )}
${field(t('conn.command'), html`<input class="input input--mono" name="command" required placeholder="npx -y @example/files-mcp --root ./docs" autocomplete="off" spellcheck="false">`, t('conn.commandHelp'))}
<div class="field"><span class="field__label">${t('conn.env')}</span>${pairRow(view, 'env')}${btn(t('conn.addEnv'), { icon: 'plus', kind: 'quiet', attrs: raw('data-pair-add="env"') })}</div>`
  const body = html`<form class="stack" data-mcp-add="${local ? 'local' : 'remote'}" novalidate>
${field(t('conn.name'), html`<input class="input" name="id" required pattern="[a-z0-9][a-z0-9-]*" maxlength="40" autocomplete="off" spellcheck="false" placeholder="${local ? 'files' : 'kb'}">`, t('conn.nameHelp'))}
${where}
${local ? stdio : remote}
${field(
  t('conn.classification'),
  select(
    t('conn.classification'),
    'classification',
    [
      ['', t('conn.none')],
      ['personal', 'personal'],
      ['work', 'work'],
    ],
    '',
  ),
  t('conn.classificationHelp'),
)}
<div class="field"><span class="field__label">${t('conn.who')}</span>
<span class="field__help">${t('conn.projectsHelp')}</span>${picks('projects', projectNames(view), () => false)}
<span class="field__help">${t('settings.accounts')}</span>${picks('accounts', accountIds(view), () => true)}</div>
<p class="field__err" data-form-err hidden></p>
</form>`
  return dialog({
    title: t('conn.addMcp'),
    icon: 'plug',
    body,
    foot: html`${btn(t('conn.cancel'), { href: BASE, kind: 'quiet' })}${btn(t('conn.saveTest'), { kind: 'primary', attrs: raw('data-mcp-save-new') })}`,
  })
}

// --- one connection: sign-in, tools and scope ---------------------------------------------------

const ACCESS: Array<['read' | 'write' | 'blocked', string]> = [
  ['read', 'conn.read'],
  ['write', 'conn.write'],
  ['blocked', 'conn.blocked'],
]

/** One tool with Read, Write or Blocked (settings-connections-tools.html). */
export function toolRow(name: string, about: string, access: string, i: number): Html {
  return html`<li data-tool="${name}">${av('bolt', { size: 'sm' })}<span class="list__b"><span class="list__t"><code>${name}</code></span><span class="list__s" data-tool-about>${about}</span></span><span class="list__e"><span class="seg" role="radiogroup" aria-label="${t('conn.mayDo', { tool: name })}">${ACCESS.map(([value, label]) => html`<label><input class="sr" type="radio" name="tool-${i}" value="${value}"${access === value ? raw(' checked') : ''}>${t(label as never)}</label>`)}</span></span></li>`
}

export function connectionPage(view: View, id: string): Html | undefined {
  const { c } = view
  const found = c.connections.get(id)
  if (!found) return undefined
  const connection = c.redactor.redactDeep(found)
  const { config } = connection
  const q = view.url.searchParams
  const mcp = config.kind === 'mcp-http' || config.kind === 'mcp-stdio'
  const nodeLabels = connection.nodeIds.map((nodeId) => c.store.node(nodeId)?.label ?? nodeId)
  const needs = connection.state === 'needs_sign_in'
  const top = needs
    ? banner({
        kind: 'warn',
        icon: 'key',
        title: t('conn.signInNeeded'),
        body: t('conn.signInBody'),
        action: btn(t('conn.signIn'), { attrs: raw(`data-mcp-signin="${esc(id)}"`) }),
      })
    : q.has('connected')
      ? banner({ kind: 'ok', icon: 'check', title: t('conn.signedIn', { id }) })
      : ''
  const reach = c.connections.reachHint(connection)
  const details = [
    setRow({
      label: t('conn.kind'),
      ctl: html`<code>${config.kind}</code>`,
    }),
    config.kind === 'mcp-http' || config.kind === 'api'
      ? setRow({
          label: t('conn.url'),
          ctl: html`<code>${config.kind === 'api' ? config.baseUrl : config.url}</code>`,
        })
      : '',
    config.kind === 'mcp-stdio'
      ? setRow({ label: t('conn.command'), ctl: html`<code>${config.command.join(' ')}</code>` })
      : '',
    connection.classification
      ? setRow({ label: t('conn.classification'), ctl: tag(connection.classification) })
      : '',
  ]
  const saved = mcp && config.tools ? Object.entries(config.tools) : []
  const testOn = config.kind === 'mcp-stdio' ? nodeLabels : []
  const tools = mcp
    ? html`${secHead(t('conn.toolsOf', { id }), html`<span data-tools-count>${saved.length ? t('conn.nAllowed', { n: saved.filter(([, a]) => a !== 'blocked').length }) : ''}</span>`)}
<div data-tools-result role="status"></div>
<ul class="list list--tools card card--flush" data-tools${saved.length ? '' : raw(' hidden')}>${saved.map(([name, access], i) => toolRow(name, '', access, i))}</ul>
<template data-tool-template>${toolRow('', '', 'blocked', 0)}</template>
<p class="small muted">${t('conn.accessHow')}</p>
<div class="acts">${
        config.kind === 'mcp-stdio' && testOn.length > 1
          ? select(
              t('conn.testOn'),
              'test-node',
              testOn.map((n): [string, string] => [n, n]),
              testOn[0] ?? '',
              raw('data-test-node'),
            )
          : ''
      }${btn(saved.length ? t('conn.testAgain') : t('conn.test'), { icon: 'refresh', kind: 'quiet', attrs: raw(`data-mcp-test="${esc(id)}"${config.kind === 'mcp-stdio' && testOn.length === 1 ? ` data-node="${esc(testOn[0] ?? '')}"` : ''}${needs ? ' disabled' : ''}${q.has('test') && !needs ? ' data-auto' : ''}`) })}</div>`
    : ''
  const scope = html`${secHead(t('conn.scope'))}<div class="card card--flush" data-scope>${setRow({ label: t('settings.projects'), desc: t('conn.projectsHelp'), ctl: picks('projects', also(projectNames(view), connection.projects), (p) => connection.projects.includes(p)) })}${setRow({ label: t('settings.accounts'), ctl: picks('accounts', also(accountIds(view), connection.accountIds), (a) => connection.accountIds.includes(a)) })}${setRow({ label: t('conn.nodes'), desc: t('conn.nodesHelp'), ctl: picks('nodes', also(activeNodes(view), nodeLabels), (n) => nodeLabels.includes(n)) })}</div>`
  const signin = q.get('dialog') === 'signin' && needs ? signInDialog(id) : ''
  return html`${top}<div data-conn-result role="status"></div>${reach ? html`<p class="small muted">${reach}</p>` : ''}
${secHead(t('conn.details'))}<div class="card card--flush">${details}</div>
${tools}
${scope}
<div class="acts" data-conn="${id}">${btn(t('settings.save'), { kind: 'primary', attrs: raw('data-mcp-save') })}${btn(t('conn.remove'), { kind: 'danger', attrs: raw('data-mcp-remove') })}</div>${signin}`
}

function signInDialog(id: string): Html {
  return dialog({
    title: t('conn.signInTo', { id }),
    icon: 'key',
    body: html`<ol class="stepper">
<li class="is-done"><div><b>${t('conn.serverAdded')}</b><p class="small muted">${t('conn.serverAddedBody')}</p></div></li>
<li><div><b>${t('conn.approve')}</b><p class="small muted">${t('conn.approveBody')}</p>
<div class="acts">${btn(t('conn.openSignIn'), { icon: 'ext', attrs: raw(`data-mcp-signin="${esc(id)}"`) })}</div>
<p class="live" role="status" data-signin-wait="${id}">${ic('spin', 'spin')}<span>${t('conn.waitingServer')}</span></p></div></li>
<li><div><b>${t('conn.chooseTools')}</b></div></li>
</ol>`,
    foot: btn(t('conn.cancel'), { href: `${BASE}/${id}`, kind: 'quiet' }),
  })
}
