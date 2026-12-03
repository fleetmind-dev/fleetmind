import type { ArtifactPreview } from '@fleetmind/protocol'
import { chatList } from './chat-list.js'
import {
  banner,
  empty,
  type Html,
  html,
  ic,
  page,
  pageTop,
  raw,
  select,
  shell,
  tag,
} from './html.js'
import { t } from './messages.js'
import { shellState, type View } from './view.js'

type Artifact = ReturnType<View['c']['web']['artifacts']>['artifacts'][number] & {
  preview?: ArtifactPreview
}

export const size = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** A file whose content may not leave its node shows no preview anywhere else. */
const stays = (artifact: Artifact) =>
  artifact.restricted || artifact.leaveHome === false || artifact.name === '[private]'

function previewOf(artifact: Artifact, offline: boolean): Html {
  if (stays(artifact)) {
    return html`<span class="acard__pv acard__pv--none">${ic('lock')}<span>${t('artifacts.staysOn', { node: artifact.home })}</span></span>`
  }
  if (offline) {
    return html`<span class="acard__pv acard__pv--none">${ic('offline')}<span>${t('artifacts.offline', { node: artifact.home })}</span></span>`
  }
  const pv = artifact.preview
  if (pv?.image) {
    return html`<span class="acard__pv pv pv--shot" aria-hidden="true"><img src="${pv.image}" alt=""></span>`
  }
  if (pv?.lines?.length) {
    return html`<span class="acard__pv pv pv--${pv.kind === 'table' ? 'sheet' : pv.kind === 'code' ? 'code' : 'doc'}" aria-hidden="true">${pv.lines.map((line) => html`<span>${line}</span>`)}</span>`
  }
  return html`<span class="acard__pv acard__pv--none">${ic(pv ? 'file' : 'spin', pv ? '' : 'spin')}<span>${pv ? artifact.kind : t('artifacts.loadingPreview')}</span></span>`
}

function card(artifact: Artifact, offline: boolean, project: string): Html {
  return html`<li class="acard"><span class="acard__a">${previewOf(artifact, offline)}</span><span class="acard__b"><span class="acard__name clip">${artifact.name}</span><span class="acard__meta clip">${project || t('chats.noProject')} · ${artifact.home} · <span class="num">${size(artifact.size)}</span></span></span>${artifact.restricted ? html`<span class="acard__tag">${tag(t('artifacts.staysOnNode'), 'sens')}</span>` : ''}</li>`
}

function table(rows: Array<{ artifact: Artifact; project: string }>): Html {
  return html`<div class="tablewrap"><table class="table"><thead><tr><th>${t('artifacts.name')}</th><th>${t('artifacts.project')}</th><th>${t('artifacts.madeOn')}</th><th>${t('artifacts.keptOn')}</th><th>${t('artifacts.size')}</th><th>${t('artifacts.retention')}</th><th>${t('artifacts.task')}</th></tr></thead><tbody>${rows.map(
    ({ artifact, project }) =>
      html`<tr><td><span class="table__name">${ic('file')}${artifact.name}</span></td><td>${project || '—'}</td><td>${artifact.origin}</td><td>${artifact.home}${artifact.origin !== artifact.home ? html` <span class="small muted">${t('artifacts.moved')}</span>` : ''}</td><td class="num">${size(artifact.size)}</td><td>${artifact.restricted ? tag(t('artifacts.staysOnNode'), 'sens') : artifact.retention}</td><td><code>${artifact.task ?? artifact.worker}</code></td></tr>`,
  )}</tbody></table></div>`
}

const offlineLabels = (view: View) =>
  new Set(
    view.c.store
      .nodes()
      .filter((node) => !view.c.hub.isOnline(node.id))
      .map((node) => node.label),
  )

export function artifactsPage(view: View): Html {
  const { c, url } = view
  const q = url.searchParams
  const projectFilter = q.get('project') ?? ''
  const nodeFilter = q.get('node') ?? ''
  const list = q.get('view') === 'list'
  const nodes = c.store.nodes().filter((node) => node.status === 'active')
  const projects = c.projects.list().map((project) => project.project)
  // An unknown filter value shows nothing rather than everything.
  const query = new URLSearchParams()
  if (nodeFilter) query.set('node', nodeFilter)
  if (projectFilter) query.set('project', projectFilter)
  let artifacts: Artifact[] = []
  let problem = ''
  try {
    artifacts = c.redactor.redactDeep(c.web.artifacts(query).artifacts) as Artifact[]
  } catch (error) {
    problem = (error as Error).message
  }
  const projectOf = c.web.projectsOfWorkers(artifacts.map((artifact) => artifact.worker))
  if (!list) {
    for (const artifact of artifacts) {
      if (stays(artifact) || offlineLabels(view).has(artifact.home)) continue
      artifact.preview = c.web.previews.get(artifact.id, artifact.sha256, artifact.home)
    }
  }
  const rows = artifacts.map((artifact) => ({
    artifact,
    project: projectOf.get(artifact.worker) ?? '',
  }))
  const offline = offlineLabels(view)
  const total = artifacts.reduce((sum, artifact) => sum + artifact.size, 0)
  const sub = t(artifacts.length === 1 ? 'artifacts.subOne' : 'artifacts.sub', {
    n: artifacts.length,
    size: size(total),
  })
  const link = (v: string) => {
    const next = new URLSearchParams(q)
    if (v === 'grid') next.delete('view')
    else next.set('view', v)
    return `/artifacts${next.size ? `?${next}` : ''}`
  }
  const tools = html`<form class="toolbar" method="get" action="/artifacts" data-autosubmit>${select(t('artifacts.project'), 'project', [['', t('artifacts.allProjects')], ...projects.map((p): [string, string] => [p, p])], projectFilter)}${select(t('artifacts.node'), 'node', [['', t('artifacts.allNodes')], ...nodes.map((n): [string, string] => [n.label, n.label])], nodeFilter)}${list ? raw('<input type="hidden" name="view" value="list">') : ''}<noscript><button class="btn" type="submit">${t('artifacts.filter')}</button></noscript><div class="seg" role="group" aria-label="${t('artifacts.view')}"><a href="${link('grid')}"${list ? '' : raw(' aria-current="page"')}>${t('artifacts.grid')}</a><a href="${link('list')}"${list ? raw(' aria-current="page"') : ''}>${t('artifacts.list')}</a></div></form>`
  const offlineHere = [...new Set(artifacts.map((a) => a.home))].filter((home) => offline.has(home))
  const warn = offlineHere.length
    ? banner({
        kind: 'warn',
        icon: 'offline',
        title: t('artifacts.offlineTitle', { nodes: offlineHere.join(', ') }),
        body: t('artifacts.offlineBody'),
      })
    : ''
  const body = problem
    ? banner({ kind: 'bad', icon: 'alert', title: t('artifacts.failed'), body: problem })
    : !artifacts.length
      ? empty({ icon: 'box', title: t('artifacts.emptyTitle'), body: t('artifacts.emptyBody') })
      : list
        ? table(rows)
        : html`<ul class="agrid">${rows.map(({ artifact, project }) => card(artifact, offline.has(artifact.home), project))}</ul>`
  const main = html`${pageTop({ icon: 'box', title: t('artifacts.title'), sub })}
${page(html`${warn}${tools}${body}`, { wide: true })}`
  return shell({
    title: t('artifacts.title'),
    section: 'artifacts',
    state: shellState(view),
    side: chatList(view),
    main,
    refresh: true,
  })
}
