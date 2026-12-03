import type { ReadinessItem } from '@fleetmind/protocol'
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
  ibtn,
  ic,
  kv,
  meter,
  page,
  pageTop,
  raw,
  relTime,
  sec,
  select,
  shell,
} from './html.js'
import { t } from './messages.js'
import { shellState, type View } from './view.js'

type Fleet = ReturnType<View['c']['web']['fleet']>
type FleetNode = Fleet['nodes'][number]

const gb = (mb: number) => (mb / 1024).toFixed(1)

function usage(node: Pick<FleetNode, 'freeMemMB' | 'totalMemMB' | 'load1' | 'cores'>): Html[] {
  const out: Html[] = []
  if (node.totalMemMB && node.freeMemMB !== null) {
    const used = node.totalMemMB - node.freeMemMB
    out.push(
      meter(
        t('fleet.memory'),
        t('fleet.memoryOf', { used: gb(used), total: gb(node.totalMemMB) }),
        (used / node.totalMemMB) * 100,
      ),
    )
  }
  if (node.load1 !== null && node.cores) {
    out.push(
      meter(
        t('fleet.load'),
        t('fleet.loadOf', { load: node.load1.toFixed(1), cores: node.cores }),
        (node.load1 / node.cores) * 100,
      ),
    )
  }
  return out
}

function nodeCard(node: FleetNode): Html {
  const href = `/nodes/${node.node}`
  const state = html`${node.online ? badge('ok', t('fleet.online')) : badge('off', t('fleet.offline'))}${node.paused ? badge('wait', t('node.paused')) : ''}`
  const body = node.online
    ? usage(node)
    : html`<p class="small muted">${t('fleet.lastSeen', { when: relTime(node.lastSeen) })}</p>`
  const accounts = node.allowedAccounts.length
    ? node.allowedAccounts.join(', ')
    : t('fleet.noAccounts')
  return html`<div class="card stack"><div class="card__head">${av('server', { accent: node.online ? 'av--node' : 'av--off', dot: node.online ? true : 'off' })}<span class="card__grow"><a class="card__title" href="${href}">${node.node}</a><span class="card__sub">${t('fleet.policyVersion', { version: node.policyVersion })}</span></span>${state}</div>
${body}
<div class="split"><span class="small muted">${t('fleet.workers', { n: node.workers, max: node.maxWorkers })} · ${accounts}</span><span class="acts">${btn(t('fleet.details'), { href, kind: 'quiet' })}</span></div></div>`
}

/** What waits on the operator, on top of the fleet. */
function waits(fleet: Fleet): Html {
  const { accessRequests, proposals, settings } = fleet.waiting
  const n = accessRequests.length + proposals.length + settings.length
  if (!n) return html``
  return banner({
    kind: 'warn',
    icon: 'shield-alert',
    title: t(n === 1 ? 'fleet.waitingOne' : 'fleet.waiting', { n }),
    body: t('fleet.waitingBody', {
      access: accessRequests.length,
      proposals: proposals.length,
      settings: settings.length,
    }),
    action: btn(t('fleet.answer'), { href: '/waiting' }),
  })
}

export function fleetPage(view: View): Html {
  const fleet = view.c.redactor.redactDeep(view.c.web.fleet())
  const online = fleet.nodes.filter((node) => node.online).length
  const main = fleet.nodes.length
    ? html`${pageTop({ icon: 'fleet', title: t('fleet.title'), sub: t('fleet.sub', { online, total: fleet.nodes.length }), right: btn(t('fleet.add'), { href: '/fleet/add', kind: 'primary', icon: 'plus' }) })}
${page(html`${waits(fleet)}<div class="cols">${fleet.nodes.map(nodeCard)}</div>`)}`
    : html`${pageTop({ icon: 'fleet', title: t('fleet.title'), right: btn(t('fleet.add'), { href: '/fleet/add', kind: 'primary', icon: 'plus' }) })}
${page(empty({ icon: 'fleet', title: t('fleet.emptyTitle'), body: t('fleet.emptyBody'), extra: btn(t('fleet.add'), { href: '/fleet/add', kind: 'primary', icon: 'plus' }) }))}`
  return shell({
    title: t('fleet.title'),
    section: 'fleet',
    state: shellState(view),
    side: chatList(view),
    main,
    refresh: true,
  })
}

/** Adding a node: the one-time enrolment command comes from the chat or the conductor CLI. */
export function addNodePage(view: View): Html {
  const main = html`${pageTop({ icon: 'fleet', title: t('fleet.add'), back: '/fleet' })}
${page(
  html`<ol class="stepper">
<li><div><b>${t('add.step1')}</b><pre class="codeblock">node add ${t('add.nodeName')}</pre><p class="small muted">${t('add.step1Body')}</p></div></li>
<li><div><b>${t('add.step2')}</b><p class="small muted">${t('add.step2Body')}</p></div></li>
<li><div><b>${t('add.step3')}</b><p class="small muted">${t('add.step3Body')}</p></div></li>
<li><div><b>${t('add.step4')}</b><p class="small muted">${t('add.step4Body')} <a class="link" href="/settings/accounts">${t('settings.accounts')}</a></p></div></li>
</ol>`,
  { narrow: true },
)}`
  return shell({
    title: t('fleet.add'),
    section: 'fleet',
    state: shellState(view),
    side: chatList(view),
    main,
  })
}

const STATE_TONE: Record<string, 'run' | 'wait' | 'ok' | 'bad' | 'off'> = {
  starting: 'run',
  running: 'run',
}

const READY_ICON = { boot: 'bolt', awake: 'clock', browser: 'globe' } as const

/**
 * The readiness check on the node page (PLAN 5.29, docs/mockups-clean node-readiness): a word per
 * item with one plain line why, Fix for what needs no one, and what needs a person said once.
 * The buttons are plain forms: the node sends its new report before it answers, so the page
 * shown after the post already has it.
 */
function readinessPanel(
  node: { node: string; online: boolean; readiness: ReadinessItem[]; lastSeen: number | null },
  target: string,
  hidden: Html,
): Html {
  const items = node.readiness
  const checked = node.lastSeen ? t('ready.checked', { time: clock(node.lastSeen) }) : ''
  if (items.length === 0)
    return sec(t('ready.title'), html`<p class="small muted">${t('ready.none')}</p>`, checked)
  const fixable = (item: ReadinessItem) => item.state === 'missing' && !item.human
  const row = (item: ReadinessItem) => {
    const [tone, word, line] =
      item.state === 'ok'
        ? (['ok', t('ready.ok'), t(`ready.${item.id}.ok`)] as const)
        : item.state === 'unknown'
          ? (['off', t('ready.unknown'), t('ready.unknownLine')] as const)
          : item.human
            ? (['wait', t('ready.needsYou'), t(`ready.${item.id}.human`)] as const)
            : (['wait', t('ready.missing'), t(`ready.${item.id}.missing`)] as const)
    // The page script swaps in the "Fixing" word while Fix runs (web/app.js).
    const fixing = fixable(item)
      ? html`<span data-fixing hidden>${badge('run', t('ready.fixing'))}</span>`
      : ''
    return html`<li${fixable(item) ? raw(' data-fixable') : ''}>${ic(READY_ICON[item.id])}<span class="list__b"><span class="list__t">${t(`ready.${item.id}`)}</span><span class="list__s">${line}</span></span><span class="list__e"><span data-state>${badge(tone, word)}</span>${fixing}</span></li>`
  }
  const browser = items.some((item) => item.id === 'browser' && item.state === 'missing')
    ? html`<pre class="codeblock">fleetmind-node browser &lt;${t('ready.token')}&gt;</pre>`
    : ''
  const todo = items.some((item) => item.state !== 'ok')
  const acts = !node.online
    ? html`<p class="small muted">${t('ready.offline')}</p>`
    : todo
      ? html`<form method="post" action="${target}/readiness" class="split" data-readiness>${hidden}<span class="small muted">${items.some(fixable) ? t('ready.how') : ''}</span><span class="acts">${btn(t('ready.check'), { type: 'submit', kind: 'quiet', icon: 'refresh' })}${items.some(fixable) ? btn(t('ready.fix'), { type: 'submit', kind: 'primary', icon: 'check', attrs: raw('name="fix" value="true"') }) : ''}</span></form><p class="live" role="status" data-fixing hidden>${ic('spin', 'spin')}<span>${t('ready.fixingNow', { node: node.node })}</span></p>`
      : ''
  return sec(
    t('ready.title'),
    html`<ul class="list card card--flush">${items.map(row)}</ul>${browser}${acts}`,
    checked,
  )
}

export function nodePage(view: View, label: string): Html | undefined {
  const { c } = view
  if (!c.store.nodeByLabel(label)) return undefined
  const node = c.redactor.redactDeep(c.web.node(label))
  const fleetRow = c.web.fleet().nodes.find((row) => row.node === label)
  const policy = node.policy
  const stats = fleetRow
    ? html`<div class="stats">${
        fleetRow.totalMemMB && fleetRow.freeMemMB !== null
          ? html`<div class="stat"><span class="stat__n">${Math.round(((fleetRow.totalMemMB - fleetRow.freeMemMB) / fleetRow.totalMemMB) * 100)}%</span><span class="stat__l">${t('node.memoryUsed')}</span></div>`
          : ''
      }${
        fleetRow.load1 !== null
          ? html`<div class="stat"><span class="stat__n">${fleetRow.load1.toFixed(1)}</span><span class="stat__l">${t('node.load', { cores: fleetRow.cores ?? '?' })}</span></div>`
          : ''
      }<div class="stat"><span class="stat__n">${fleetRow.workers} / ${fleetRow.maxWorkers}</span><span class="stat__l">${t('node.workers')}</span></div></div>`
    : ''
  const policyCard = policy
    ? html`<div class="card stack">${kv([
        [t('node.version'), String(node.policyVersion)],
        [t('node.tier'), html`<code>${policy.master.permissionTierMax}</code>`],
        [
          t('node.folders'),
          policy.master.fsRoots.length
            ? policy.master.fsRoots.map((root, i) => html`${i ? ', ' : ''}<code>${root}</code>`)
            : t('node.none'),
        ],
        [
          t('node.network'),
          policy.master.network.length ? policy.master.network.join(', ') : t('node.none'),
        ],
        [t('node.spawn'), policy.master.spawnWorkers ? t('node.yes') : t('node.no')],
        [t('node.loops'), policy.master.loops ? t('node.yes') : t('node.no')],
      ])}<p class="small muted">${t('node.policyHow')}</p></div>`
    : html`<p class="small muted">${t('node.noPolicy')}</p>`
  const accounts = node.accounts.length
    ? html`<ul class="list card card--flush">${node.accounts.map(
        (account) =>
          html`<li>${av('key', { size: 'sm' })}<span class="list__b"><span class="list__t">${account.account}</span><span class="list__s">${account.provider} · ${account.credentialMode}${account.pinned ? ` · ${t('node.pinned')}` : ''}</span></span>${account.health === 'ok' ? badge('ok', t('node.ready')) : badge('wait', account.health)}</li>`,
      )}</ul>`
    : html`<p class="small muted">${t('node.noAccounts')}</p>`
  const workers = node.workers.length
    ? html`<div class="tablewrap"><table class="table"><thead><tr><th>${t('node.worker')}</th><th>${t('node.purpose')}</th><th>${t('node.account')}</th><th>${t('node.state')}</th><th>${t('node.since')}</th></tr></thead><tbody>${node.workers.map(
        (worker) =>
          html`<tr><td><code>${worker.worker}</code></td><td>${worker.purpose}</td><td>${worker.account}</td><td>${badge(STATE_TONE[worker.state] ?? 'off', worker.state)}</td><td class="num">${clock(worker.since)}</td></tr>`,
      )}</tbody></table></div>`
    : html`<p class="small muted">${t('node.noWorkers')}</p>`
  const audit = node.audit.length
    ? html`<ul class="list card card--flush">${node.audit.map(
        (entry) =>
          html`<li>${ic('shield')}<span class="list__b"><span class="list__t">${entry.action}</span><span class="list__s">${entry.actor}${entry.target ? ` · ${entry.target}` : ''}</span></span><span class="list__e num">${clock(entry.ts)}</span></li>`,
      )}</ul>`
    : html`<p class="small muted">${t('node.noAudit')}</p>`
  const target = `/api/nodes/${encodeURIComponent(node.node)}`
  const back = `/nodes/${encodeURIComponent(node.node)}`
  const hidden = html`<input type="hidden" name="csrf" value="${view.csrf}"><input type="hidden" name="back" value="${back}">`
  const others = c.store
    .nodes()
    .map((row) => row.label)
    .filter((other) => other !== node.node)
  const pause = node.paused
    ? banner({
        kind: 'warn',
        icon: 'pause',
        title: t('node.paused'),
        body: t('node.pausedBody', { by: node.pausedBy ?? '?', when: relTime(node.pausedAt) }),
        action: html`<form method="post" action="${target}/resume">${hidden}${btn(t('node.resume'), { type: 'submit', kind: 'primary', icon: 'refresh' })}</form>`,
      })
    : html`<form method="post" action="${target}/pause" class="acts">${hidden}${btn(t('node.pause'), { type: 'submit', icon: 'pause' })}${btn(t('node.pauseMove'), { type: 'submit', icon: 'refresh', attrs: raw('name="how" value="move"') })}${select(t('node.moveTo'), 'to', [['', t('node.moveAnywhere')], ...others.map((label): [string, string] => [label, label])], '')}${btn(t('node.pauseNow'), { type: 'submit', kind: 'danger', attrs: raw('name="now" value="true"') })}<span class="small muted">${t('node.pauseHow')}</span></form>`
  const main = html`${pageTop({ icon: 'server', title: node.node, sub: node.online ? t('fleet.online') : t('fleet.offline'), back: '/fleet', right: ibtn('sliders', t('node.settings'), { href: `/settings/nodes/${node.node}` }) })}
${page(html`${pause}${stats}
${readinessPanel(node, target, hidden)}
<div class="cols">
${sec(t('node.policy'), policyCard, t('node.signed'))}
${sec(t('node.accounts'), accounts, html`<a class="link" href="/settings/accounts">${t('node.manage')}</a>`)}
</div>
${sec(t('node.workersTitle'), workers)}
${sec(t('node.recentAudit'), audit, html`<a class="link" href="/audit?node=${encodeURIComponent(node.node)}">${t('node.allEntries')}</a>`)}`)}`
  return shell({
    title: node.node,
    section: 'fleet',
    state: shellState(view),
    side: chatList(view, `node:${node.node}`),
    main,
    refresh: true,
  })
}
