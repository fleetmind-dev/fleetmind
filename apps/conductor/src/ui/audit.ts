import { chatList } from './chat-list.js'
import {
  banner,
  btn,
  clock,
  empty,
  type Html,
  html,
  ic,
  page,
  pageTop,
  select,
  shell,
  tag,
} from './html.js'
import type { IconName } from './icons.js'
import { t } from './messages.js'
import { shellState, type View } from './view.js'

/** The kinds the filter offers: an audit action prefix and its icon. */
export const AUDIT_KINDS: Array<[prefix: string, label: string, icon: IconName]> = [
  ['access', 'audit.kind.access', 'shield'],
  ['approval', 'audit.kind.approvals', 'shield-alert'],
  ['policy', 'audit.kind.policy', 'shield-alert'],
  ['setting', 'audit.kind.settings', 'sliders'],
  ['account', 'audit.kind.accounts', 'key'],
  ['credential', 'audit.kind.credentials', 'key'],
  ['secret', 'audit.kind.secrets', 'lock'],
  ['worker', 'audit.kind.workers', 'spark'],
  ['thread', 'audit.kind.threads', 'chat'],
  ['loop', 'audit.kind.loops', 'loop'],
  ['artifact', 'audit.kind.artifacts', 'box'],
  ['attribution', 'audit.kind.attribution', 'eye-off'],
  ['connection', 'audit.kind.connections', 'plug'],
  ['node', 'audit.kind.nodes', 'server'],
  ['web', 'audit.kind.web', 'globe'],
]

const iconOf = (action: string): IconName =>
  AUDIT_KINDS.find(([prefix]) => action.startsWith(prefix))?.[2] ?? 'audit'

/** A short line of an entry's detail: its plain fields, never a nested blob. */
function detailLine(detail: unknown): string {
  if (!detail || typeof detail !== 'object') return ''
  return Object.entries(detail as Record<string, unknown>)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .slice(0, 4)
    .map(([key, value]) => `${key} ${value}`)
    .join(' · ')
}

export function auditPage(view: View): Html {
  const { c, url } = view
  const q = url.searchParams
  const kind = q.get('kind') ?? ''
  const nodeLabel = q.get('node') ?? ''
  const search = (q.get('q') ?? '').trim().toLowerCase()
  const nodes = c.store.nodes().filter((node) => node.status === 'active')
  const query = new URLSearchParams({ limit: '200' })
  if (AUDIT_KINDS.some(([prefix]) => prefix === kind)) query.set('kind', kind)
  if (nodeLabel) query.set('node', nodeLabel)
  let entries: ReturnType<View['c']['web']['audit']>['entries'] = []
  let intact = true
  let problem = ''
  try {
    const result = c.redactor.redactDeep(c.web.audit(query))
    entries = result.entries
    intact = result.intact
  } catch (error) {
    problem = (error as Error).message
  }
  if (search) {
    entries = entries.filter((entry) =>
      JSON.stringify([entry.action, entry.actor, entry.target, entry.detail])
        .toLowerCase()
        .includes(search),
    )
  }
  const tools = html`<form class="toolbar" method="get" action="/audit" data-autosubmit><label class="search">${ic('search', 'ic--sm')}<span class="sr">${t('audit.search')}</span><input type="search" name="q" value="${q.get('q') ?? ''}" placeholder="${t('audit.search')}"></label>${select(t('audit.kind'), 'kind', [['', t('audit.allKinds')], ...AUDIT_KINDS.map(([prefix, label]): [string, string] => [prefix, t(label as never)])], kind)}${select(t('artifacts.node'), 'node', [['', t('artifacts.allNodes')], ...nodes.map((n): [string, string] => [n.label, n.label])], nodeLabel)}<noscript><button class="btn" type="submit">${t('artifacts.filter')}</button></noscript></form>`
  const chain = intact
    ? ''
    : banner({ kind: 'bad', icon: 'alert', title: t('audit.broken'), body: t('audit.brokenBody') })
  const list = entries.length
    ? html`<ul class="list card card--flush">${entries.map((entry) => {
        const line = [entry.actor, entry.target, detailLine(entry.detail)]
          .filter(Boolean)
          .join(' · ')
        return html`<li><span class="av av--sm av--off">${ic(iconOf(entry.action))}</span><span class="list__b"><span class="list__t">${entry.action}</span><span class="list__s">${line}</span></span><span class="list__e"><span class="num">${clock(entry.ts)}</span></span></li>`
      })}</ul>`
    : empty({
        icon: 'audit',
        title: t('audit.emptyTitle'),
        body: t('audit.emptyBody'),
        extra: kind || nodeLabel || search ? btn(t('audit.clear'), { href: '/audit' }) : undefined,
      })
  const body = problem
    ? banner({
        kind: 'bad',
        icon: 'alert',
        title: t('audit.failed'),
        body: problem,
        action: btn(t('audit.retry'), { href: '/audit' }),
      })
    : html`${chain}${list}`
  const main = html`${pageTop({ icon: 'audit', title: t('audit.title'), sub: intact ? t('audit.intact') : t('audit.broken'), right: intact ? tag(t('audit.chainOk')) : '' })}
${page(html`${tools}${body}`)}`
  return shell({
    title: t('audit.title'),
    section: 'audit',
    state: shellState(view),
    side: chatList(view),
    main,
    refresh: true,
  })
}
