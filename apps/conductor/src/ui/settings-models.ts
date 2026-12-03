import type { Conductor } from '../conductor.js'
import type { ModelFrom } from '../store.js'
import { modelName } from './chat.js'
import { btn, type Html, html, raw, secHead, select, setRow } from './html.js'
import { t } from './messages.js'
import type { View } from './view.js'

/**
 * Settings › Models (PLAN 5.18, acceptance 34; docs/mockups-clean/settings-new-models.html): which
 * model a new task would use and why, the master's model, and the default model and effort per
 * account, computer and project. One form posts every row to `/api/models` (`saveModels`).
 */

type Row = { model?: string; effort?: string }
type Choices = { models: string[]; efforts: string[] }

const union = (lists: string[][]): string[] => [...new Set(lists.flat())]

const pair = (row: Row): string => {
  const model = row.model ? modelName(row.model) : ''
  const effort = row.effort ? t('models.effortOf', { effort: row.effort }) : ''
  if (model && effort) return t('models.pair', { model, effort })
  return model || effort || t('models.notSet')
}

/** A node or project default: the setting's value at that scope only, never an inherited one. */
function scoped(c: Conductor, where: { nodeId: string } | { project: string }): Row {
  const one = (key: string) => {
    const found = c.settings.effective(key, where)
    const own = 'nodeId' in where ? 'node' : 'project'
    return found.source === own ? (found.value as string | undefined) || undefined : undefined
  }
  const model = one('workers.model')
  const effort = one('workers.effort')
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

const accountRow = (c: Conductor, id: string): Row => {
  const caps = c.accounts.get(id)?.caps
  return {
    ...(caps?.defaultModel ? { model: caps.defaultModel } : {}),
    ...(caps?.defaultEffort ? { effort: caps.defaultEffort } : {}),
  }
}

const masterRow = (c: Conductor): Row => {
  const model = c.settings.get<string>('master.model')
  const effort = c.settings.get<string>('master.effort')
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

const nodes = (c: Conductor) => c.store.nodes().filter((node) => node.status === 'active')
const projects = (c: Conductor) => c.store.projects().filter((project) => !project.archived_at)

/** What a node may run: every account's models the node policy allows. */
function nodeChoices(c: Conductor, nodeId: string): Choices {
  const each = c.accounts.list().map((account) => c.workers.choices(nodeId, account.id))
  return {
    models: union(each.map((one) => one.models.filter((m) => m.allowed).map((m) => m.name))),
    efforts: union(each.map((one) => one.efforts.map((e) => e.name))),
  }
}

function allChoices(c: Conductor): Choices {
  const each = c.accounts.list().map((account) => c.accounts.offers(account.id))
  return {
    models: union(each.map((one) => one.models)),
    efforts: union(each.map((one) => one.efforts)),
  }
}

/** The account a node's tasks fall back to: the first one bound to it. */
const nodeAccount = (c: Conductor, nodeId: string) =>
  c.accounts.list().find((account) => account.nodeIds.includes(nodeId))

/** One row: a model picker, an effort picker once something is set, and where the value is from. */
function pickRow(o: {
  view: View
  field: string
  label: string
  name: string
  desc?: string
  row: Row
  choices: Choices
  inherit: string
  unset: string
}): Html {
  const set = Boolean(o.row.model || o.row.effort)
  // A stored value the list no longer offers (a policy now forbids it) stays selected, so a
  // save of another row does not clear it.
  const keep = (list: string[], value?: string) =>
    value && !list.includes(value) ? [...list, value] : list
  const choices = {
    models: keep(o.choices.models, o.row.model),
    efforts: keep(o.choices.efforts, o.row.effort),
  }
  const models = select(
    o.label,
    `${o.field}:model`,
    [['', o.inherit], ...choices.models.map((m): [string, string] => [m, modelName(m)])],
    o.row.model ?? '',
  )
  const efforts = choices.efforts.length
    ? select(
        t('models.effortLabel', { label: o.label }),
        `${o.field}:effort`,
        [
          ['', t('models.defaultEffort')],
          ...choices.efforts.map((e): [string, string] => [e, t('models.effortOf', { effort: e })]),
        ],
        o.row.effort ?? '',
        raw(set ? 'data-effort' : 'data-effort data-unset'),
      )
    : ''
  return setRow({
    label: o.name,
    ...(o.desc ? { desc: o.desc } : {}),
    id: `models-${o.field.replace(/[^A-Za-z0-9_-]/g, '-')}`,
    ctl: html`<span class="inl">${models}${efforts}</span>`,
    src: set
      ? html`<span class="src-here">${t('models.setHere')}</span><button class="link" type="submit" name="clear" value="${o.field}">${t('models.useDefault')}</button>`
      : o.unset,
  })
}

/** "Which model would a task use?": the chain for one project, computer and account. */
function explain(view: View): Html {
  const { c, url } = view
  const allNodes = nodes(c)
  const accounts = c.accounts.list()
  if (!allNodes.length || !accounts.length)
    return html`<div class="card"><p class="muted">${t('models.noNodes')}</p></div>`
  const q = url.searchParams
  const list = projects(c)
  const projectId = q.has('project') ? (q.get('project') ?? '') : (list[0]?.id ?? '')
  const project = list.find((one) => one.id === projectId)?.id ?? ''
  const node = allNodes.find((one) => one.label === q.get('node')) ?? allNodes[0]
  if (!node) return html``
  const account =
    accounts.find((one) => one.id === q.get('account')) ?? nodeAccount(c, node.id) ?? accounts[0]
  if (!account) return html``
  const picked = c.workers.defaults(node.id, account.id, project || undefined)
  const levels: Array<{ from: ModelFrom | 'provider'; title: string; where: string; row?: Row }> = [
    { from: 'chat', title: t('models.chat'), where: t('models.chatWhere'), row: {} },
    {
      from: 'project',
      title: project ? t('models.projectOne', { name: project }) : t('models.noProject'),
      where: t('models.whereProjects'),
      row: project ? scoped(c, { project }) : {},
    },
    {
      from: 'node',
      title: t('models.computerOne', { name: node.label }),
      where: t('models.whereComputers'),
      row: scoped(c, { nodeId: node.id }),
    },
    {
      from: 'account',
      title: t('models.accountOne', { name: account.id }),
      where: t('models.whereAccounts'),
      row: accountRow(c, account.id),
    },
    { from: 'provider', title: t('models.provider'), where: account.provider },
  ]
  const winner = picked.modelFrom ?? 'provider'
  const at = levels.findIndex((level) => level.from === winner)
  const items = levels.map((level, i) => {
    const cls = i === at ? 'is-win' : i > at ? 'is-after' : ''
    // A level before the winner that names a model was passed over: the node or account cannot run it.
    const skipped = i < at && level.row?.model
    const value = level.row ? pair(level.row) : t('models.providerDecides')
    return html`<li class="${cls}"><span class="chain__k">${level.title}<small>${skipped ? t('models.passedOver') : level.where}</small></span><span class="chain__v">${value}</span></li>`
  })
  const result = picked.model
    ? pair({ model: picked.model, ...(picked.effort ? { effort: picked.effort } : {}) })
    : picked.effort
      ? t('models.pair', {
          model: t('models.providerModel'),
          effort: t('models.effortOf', { effort: picked.effort }),
        })
      : t('models.providerModel')
  const name = winner === 'project' ? project : winner === 'node' ? node.label : account.id
  const because = t(`models.because.${winner === 'chat' ? 'provider' : winner}`, { name })
  const lead = project
    ? t('models.answerIn', { project, node: node.label })
    : t('models.answerOn', { node: node.label })
  const pick = (label: string, field: string, options: Array<[string, string]>, value: string) =>
    html`<label class="field"><span class="field__label">${label}</span>${select(label, field, options, value)}</label>`
  return html`<form class="card card--flush" method="get" action="/settings/models" data-autosubmit>
<div class="pickrow">
${pick(t('models.project'), 'project', [...list.map((one): [string, string] => [one.id, one.id]), ['', t('models.noProject')]], project)}
${pick(
  t('models.computer'),
  'node',
  allNodes.map((one): [string, string] => [one.label, one.label]),
  node.label,
)}
${pick(
  t('models.account'),
  'account',
  accounts.map((one): [string, string] => [one.id, one.id]),
  account.id,
)}
<noscript>${btn(t('models.show'), { type: 'submit' })}</noscript>
</div>
<ol class="chain">${items}</ol>
<p class="answer"><span class="muted">${lead}</span> <b>${result}</b> <span class="muted">${because}</span></p>
</form>`
}

export function models(view: View): Html {
  const { c } = view
  const accounts = c.accounts.list()
  const master = c.config.master
  // With no master account no model can be checked, so the setting refuses every choice.
  const masterOffers = master.account
    ? c.accounts.offers(master.account)
    : { models: [], efforts: [] }
  const masterOwn = accountRow(c, master.account)
  const masterInherit = masterOwn.model
    ? t('models.defaultFrom', { model: modelName(masterOwn.model), from: master.account })
    : t('models.default', { value: t('models.providerLower') })
  const readOnly = (label: string, value: string) =>
    select(label, '', [['', value]], '', raw('disabled'))
  const masterRows = html`${setRow({
    label: t('models.masterOn'),
    desc: t('models.masterOnDesc'),
    ctl: readOnly(t('models.masterOn'), master.account || t('models.notSet')),
    src: t('models.atInstall'),
  })}${pickRow({
    view,
    field: 'master',
    label: t('models.masterModel'),
    name: t('models.masterModel'),
    desc: t('models.masterModelDesc'),
    row: masterRow(c),
    choices: masterOffers,
    inherit: masterInherit,
    unset: masterOwn.model ? t('models.notSetAccount') : t('models.notSetProvider'),
  })}`
  const accountRows = accounts.map((account) =>
    pickRow({
      view,
      field: `account:${account.id}`,
      label: t('models.modelOf', { name: account.id }),
      name: account.id,
      row: accountRow(c, account.id),
      choices: c.accounts.offers(account.id),
      inherit: t('models.default', { value: t('models.providerLower') }),
      unset: t('models.notSetProvider'),
    }),
  )
  const nodeRows = nodes(c).map((node) => {
    const account = nodeAccount(c, node.id)
    const own = account ? accountRow(c, account.id).model : undefined
    return pickRow({
      view,
      field: `node:${node.label}`,
      label: t('models.modelOf', { name: node.label }),
      name: node.label,
      row: scoped(c, { nodeId: node.id }),
      choices: nodeChoices(c, node.id),
      inherit:
        own && account
          ? t('models.defaultFrom', { model: modelName(own), from: account.id })
          : t('models.default', { value: t('models.providerLower') }),
      unset: t('models.notSetAccount'),
    })
  })
  const projectRows = projects(c).map((project) =>
    pickRow({
      view,
      field: `project:${project.id}`,
      label: t('models.modelFor', { name: project.id }),
      name: project.id,
      row: scoped(c, { project: project.id }),
      choices: allChoices(c),
      inherit: t('models.defaultDepends'),
      unset: t('models.notSetNodeOrAccount'),
    }),
  )
  const program = master.adapter
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
  return html`<p class="muted">${t('models.intro')}</p>
${secHead(t('models.which'))}
${explain(view)}
<form class="setform" method="post" action="/api/models" data-models novalidate>
<input type="hidden" name="csrf" value="${view.csrf}"><input type="hidden" name="back" value="/settings/models">
${secHead(t('models.master'))}
<div class="card card--flush">${masterRows}</div>
${secHead(t('models.newWork'))}
<div class="card card--flush">${setRow({
    label: t('models.everywhere'),
    desc: t('models.everywhereDesc'),
    ctl: readOnly(
      t('models.everywhere'),
      t('models.default', { value: t('models.providerLower') }),
    ),
    src: t('models.notSetProvider'),
  })}</div>
${secHead(t('models.perAccount'), t('models.perAccountAside'))}
<div class="card card--flush">${accountRows.length ? accountRows : html`<p class="set muted">${t('models.none')}</p>`}</div>
${nodeRows.length ? html`${secHead(t('models.perComputer'))}<div class="card card--flush">${nodeRows}</div>` : ''}
${projectRows.length ? html`${secHead(t('models.perProject'))}<div class="card card--flush">${projectRows}</div>` : ''}
<p class="small muted">${t('models.footnote')}</p>
<details class="adv"><summary>${t('models.advanced')}</summary><div class="card card--flush">${setRow(
    {
      label: t('models.program'),
      desc: t('models.programDesc'),
      ctl: readOnly(t('models.program'), program),
      src: t('models.atInstall'),
    },
  )}</div></details>
<div class="savebar" role="status" data-models-bar><span>${t('settings.unsaved')}</span><span class="acts">${btn(t('settings.save'), { kind: 'primary', type: 'submit' })}</span></div>
</form>`
}

/**
 * Applies a posted Models form: each row's model and effort that differ from what is stored,
 * or `clear=<row>` to drop that row's default. Rows are `master`, `account:<id>`,
 * `node:<label>` and `project:<id>`; an empty value is the default. Returns the changes made.
 */
export function saveModels(c: Conductor, body: Record<string, unknown>, actor: string): string[] {
  const by = { actor, surface: 'web' as const, operator: true }
  const text = (name: string): string | undefined => {
    const value = body[name]
    return typeof value === 'string' ? value : undefined
  }
  const clear = text('clear')
  const done: string[] = []
  const rows = new Set(
    Object.keys(body)
      .filter((name) => /:(model|effort)$/.test(name))
      .map((name) => name.replace(/:(model|effort)$/, '')),
  )
  if (clear) rows.add(clear)
  // Every row is found before anything is written, so a row gone since the page loaded
  // refuses the whole save. shortcut: a value refused after an earlier row was written still
  // leaves that row saved; check values up front if that is ever seen.
  const plans: Array<() => void> = []
  for (const field of rows) {
    const wanted = (part: 'model' | 'effort') => (field === clear ? '' : text(`${field}:${part}`))
    const [kind, ...rest] = field.split(':')
    const ref = rest.join(':')
    let now: Row
    let apply: (part: 'model' | 'effort', value: string) => void
    if (kind === 'master' && !ref) {
      now = masterRow(c)
      apply = (part, value) =>
        c.settings.request(
          value
            ? { key: `master.${part}`, value, scope: { kind: 'global', id: '' } }
            : { key: `master.${part}`, scope: { kind: 'global', id: '' } },
          by,
        )
    } else if (kind === 'account') {
      if (!c.accounts.get(ref)) throw new Error(`there is no account named ${ref}`)
      now = accountRow(c, ref)
      apply = (part, value) => c.accounts.setDefaults(ref, { [part]: value || null }, actor)
    } else if (kind === 'node' || kind === 'project') {
      const id =
        kind === 'node'
          ? c.store.nodeByLabel(ref)?.id
          : projects(c).find((one) => one.id === ref)?.id
      if (!id) throw new Error(`there is no ${kind} named ${ref}`)
      now = scoped(c, kind === 'node' ? { nodeId: id } : { project: id })
      apply = (part, value) =>
        c.settings.request(
          value
            ? { key: `workers.${part}`, value, scope: { kind, id } }
            : { key: `workers.${part}`, scope: { kind, id } },
          by,
        )
    } else {
      throw new Error(`unknown row ${field}`)
    }
    plans.push(() => {
      for (const part of ['model', 'effort'] as const) {
        const value = wanted(part)
        if (value === undefined || value === (now[part] ?? '')) continue
        apply(part, value)
        done.push(`${field}:${part}`)
      }
    })
  }
  for (const plan of plans) plan()
  return done
}
