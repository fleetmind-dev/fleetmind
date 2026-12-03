import type { CardField } from '../cards.js'
import type { Conductor } from '../conductor.js'
import { HttpError } from '../http.js'
import type { LoopRow, ThreadRow, WebChatRow, WorkerRow } from '../store.js'
import type { TimelineItem } from '../web.js'
import type { ChatItem, ModelMenu } from '../web-chat.js'
import { chatList } from './chat-list.js'
import {
  av,
  badge,
  btn,
  clock,
  empty,
  esc,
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
  sdot,
  shell,
  type Tone,
  tag,
} from './html.js'
import type { IconName } from './icons.js'
import { type MessageId, t } from './messages.js'
import { control as settingControl } from './setting-controls.js'
import { pickData } from './settings.js'
import { shellState, type View } from './view.js'

/*
 * The chat screen (PLAN 5.18), from the approved mockups: chat.html (the master), chat-task.html,
 * chat-node.html, chat-target.html (the target selector), chat-model.html (the model menu),
 * chat-approvals.html (/waiting), chat-empty.html and chat-master-down.html. Every action is a
 * plain form, so the page works without its script; app.js adds the live updates and a
 * composer that keeps what could not be sent yet.
 */

const ACTIVE = ['open', 'running', 'waiting_owner']

/** A thread state as the screens say it. */
export function stateOf(state: ThreadRow['state']): { tone: Tone; label: string } {
  if (state === 'waiting_owner') return { tone: 'wait', label: t('task.waiting') }
  if (state === 'done') return { tone: 'ok', label: t('task.done') }
  if (state === 'failed') return { tone: 'bad', label: t('task.failed') }
  if (state === 'stopped') return { tone: 'off', label: t('task.cancelled') }
  return { tone: 'run', label: t('task.running') }
}

const LOOP_TONE = {
  running: 'run',
  backoff: 'wait',
  paused: 'off',
  idle: 'off',
  stopped: 'off',
  done: 'ok',
} as const

/** A loop state as the screens say it: a dot and a word in the operator's language. */
export const loopState = (state: LoopRow['state']): Html =>
  html`${sdot(LOOP_TONE[state])}${t(`loop.${state}`)}`

/** "opus · high", with the provider's default named as such. */
export const modelText = (model: string | null | undefined, effort: string | null | undefined) =>
  `${model || t('chat.defaultModel')} · ${effort || t('chat.defaultEffort')}`

/** "claude-sonnet-5-5" as people say it: "Sonnet 5.5". Other names are shown as they are. */
export const modelName = (id: string): string => {
  const parts = /^claude-([a-z]+)((?:-\d{1,2})+)(?:-\d{8})?$/.exec(id)
  if (!parts?.[1] || !parts[2]) return id
  return `${parts[1][0]?.toUpperCase()}${parts[1].slice(1)} ${parts[2].slice(1).replaceAll('-', '.')}`
}

/** The model a chat runs with and where it came from: "Sonnet 5.5 (account default)". */
export const modelFrom = (menu: ModelMenu): string => {
  const shown = menu.model ?? (menu.observed ? modelName(menu.observed) : t('chat.defaultModel'))
  const from = menu.model ? menu.modelFrom : menu.observed ? 'provider' : null
  // A choice (in a chat, or the master's setting) needs no source.
  if (!from || from === 'chat' || from === 'master') return shown
  const name = from === 'node' ? menu.node : from === 'project' ? menu.project : undefined
  return `${shown} (${t(`chat.from.${from}`, { name: name ?? '' })})`
}

export const mdl = (model: string | null | undefined, effort?: string | null, short = false) =>
  html`<span class="via">${ic('cpu', 'ic--xs')}${short ? model || t('chat.defaultModel') : modelText(model, effort)}</span>`

/** A node's avatar; a task's state is said in words beside it, not on the avatar. */
const nodeAv = (_label: string, size = 'sm', _tone?: Tone) =>
  av('server', { size, accent: 'av--node' })

const latestWorker = (c: Conductor, thread: ThreadRow): WorkerRow | undefined =>
  c.store.threadWorkers(thread.id).at(-1)

const nodeOf = (c: Conductor, worker: WorkerRow | undefined): string =>
  (worker && c.store.node(worker.node_id)?.label) || t('chat.notPlaced')

/** A task as a card: opens that task's chat in one click. */
export function taskcard(c: Conductor, thread: ThreadRow): Html {
  const worker = latestWorker(c, thread)
  const node = nodeOf(c, worker)
  const state = stateOf(thread.state)
  return html`<a class="taskcard" href="/chats/task/${c.threads.tag(thread)}">${nodeAv(node, '', state.tone)}<span class="taskcard__b"><span class="taskcard__title clip">${thread.title}</span><span class="taskcard__meta clip">${state.label} · ${thread.project ?? t('chats.noProject')} · ${node} · ${modelText(worker?.model, worker?.effort)}</span></span><span class="taskcard__go"><span>${t('chat.openChat')}</span>${ic('chev-right', 'ic--sm')}</span></a>`
}

const paragraphs = (text: string): Html =>
  html`${text
    .split(/\n{2,}/)
    .filter((part) => part.trim())
    .map(
      (part) =>
        html`<p>${part.split('\n').map((line, i) => html`${i ? raw('<br>') : ''}${line}`)}</p>`,
    )}`

const hidden = (view: View, back: string) =>
  html`<input type="hidden" name="csrf" value="${view.csrf}"><input type="hidden" name="back" value="${back}">`

// --- messages -----------------------------------------------------------------------------------

const APPROVAL_TITLE: Record<string, MessageId> = {
  access: 'approval.access',
  proposal: 'approval.proposal',
  setting: 'approval.setting',
  loop: 'approval.loop',
}

/** An approval card: what is asked, Allow and Deny; an answered one stays as a record. */
export function approvalCard(view: View, id: string, text: string, back: string): Html {
  const row = view.c.store.approval(id)
  const kind = row?.kind ?? 'access'
  const title = t(APPROVAL_TITLE[kind] ?? 'approval.access')
  const now = view.c.store.now()
  const done = !row
    ? t('approval.gone')
    : row.used_at
      ? t('approval.answered', { at: clock(row.used_at) })
      : row.expires_at <= now
        ? t('approval.expired')
        : ''
  const answer = (approve: boolean) =>
    html`<form method="post" action="/api/approvals">${hidden(view, back)}<input type="hidden" name="approval" value="${id}"><input type="hidden" name="approve" value="${approve ? 'true' : 'false'}">${btn(approve ? t('approval.allow') : t('approval.deny'), { type: 'submit' })}</form>`
  const actions =
    kind === 'setting' && !view.c.approvals.settingConfirmableOn('web')
      ? html`<p class="approval__done">${ic('info', 'ic--sm')}${t('approval.settingInChat')}</p>`
      : html`<div class="approval__actions">${answer(true)}${answer(false)}</div>`
  return html`<section class="approval${done ? ' approval--done' : ''}" aria-label="${done ? t('approval.answeredLabel') : t('approval.label')}: ${title}">
<p class="approval__by">${t('approval.by')}</p>
<h2 class="approval__title">${ic(kind === 'access' ? 'shield' : 'shield-alert')}${title}</h2>
<pre class="codeblock">${text}</pre>
${done ? html`<p class="approval__done">${ic('check', 'ic--sm')}${done}</p>` : actions}
</section>`
}

function message(view: View, item: ChatItem, back: string): Html {
  const { c } = view
  const id = raw(` id="m-${item.id}"`)
  const viaMaster = item.via
    ? html`<span class="msg__meta">${ic('mark', 'ic--xs')}${t('chat.viaMaster')}${item.via.request ? html` · <a class="link" href="/#m-${item.via.request}">${t('chat.yourRequest')}</a>` : ''} · ${clock(item.ts)}</span>`
    : ''
  // Shown inside the voice message or the card it is about (chat-voice.html, chat-cards-states.html).
  if (item.about === 'heard' || item.about === 'card-done') return html``
  if (item.from === 'operator') {
    if (item.voice) return voiceMessage(item, id)
    const meta =
      viaMaster ||
      html`<span class="msg__meta"><span class="via">${ic('globe', 'ic--xs')}${t('chat.web')}</span> · ${clock(item.ts)}</span>`
    return html`<div class="msg msg--me"${id}><div class="bubble">${paragraphs(item.text)}</div>${meta}</div>`
  }
  if (item.card) {
    const card = actionCard(view, item.card)
    if (card) return html`<div class="msg"${id}>${card}</div>`
  }
  if (item.about === 'confirm') return html`<div class="msg"${id}>${voiceConfirm(view, item)}</div>`
  if (item.approval) {
    return html`<div class="msg"${id}>${approvalCard(view, item.approval, item.text, back)}</div>`
  }
  const thread = item.thread ? c.threads.find(item.thread) : undefined
  const who = item.via
    ? html`<div class="msg__who">${av('mark', { size: 'xs', accent: 'av--master' })}<span>${t('chat.masterOnYourBehalf')}</span></div>`
    : ''
  // A thread's report starts with its tag; the card says which task it is.
  const text = thread ? item.text.replace(/^\[t\d+\]\s*/, '') : item.text
  return html`<div class="msg"${id}>${who}<div class="bubble">${paragraphs(text)}</div>${thread ? taskcard(c, thread) : ''}${item.via ? viaMaster : ''}</div>`
}

// --- voice messages (PLAN 5.23, chat-voice*.html) --------------------------------------------------

function voiceMessage(item: ChatItem, id: Html): Html {
  const voice = item.voice ?? {}
  const body = voice.pending
    ? html`<p class="voice__heard">${t('chat.transcribingNow')}</p>`
    : voice.error
      ? html`<p>${t('chat.notUnderstood', { reason: voice.error })}</p>`
      : html`<p><span class="voice__heard">${t('chat.heardLabel')}</span> “${item.text}”</p>`
  return html`<div class="msg msg--me"${id}><div class="bubble bubble--voice"><span class="voice">${ic('mic', 'ic--sm')}${t('chat.voice')}</span>${body}</div><span class="msg__meta"><span class="via">${ic('globe', 'ic--xs')}${t('chat.web')}</span> · ${clock(item.ts)} · ${t('chat.audioDeleted')}</span></div>`
}

/** The question about unsure words: yes sends the voice message on, no drops it. */
function voiceConfirm(view: View, item: ChatItem): Html {
  const voice = item.ref ? view.c.store.chatMessage(item.ref) : undefined
  const waiting =
    voice?.state === 'received' &&
    (JSON.parse(voice.meta_json) as { voice?: { confirm?: boolean } }).voice?.confirm === true
  return html`<section class="actcard${waiting ? '' : ' actcard--done'}" aria-label="${item.text}">
<p class="actcard__by">${t('chats.master')}</p>
<p class="actcard__q">${item.text}</p>
${waiting ? html`<div class="actcard__choices">${btn(t('chat.confirmYes'), { attrs: raw('data-say="yes"') })}${btn(t('chat.confirmNo'), { kind: 'quiet', attrs: raw('data-say="no"') })}</div>` : html`<p class="actcard__done">${ic('check', 'ic--sm')}${t('chat.confirmDone')}</p>`}
</section>`
}

// --- action cards (PLAN 5.25, chat-cards*.html) -------------------------------------------------

const CARD_ICONS: Record<string, IconName> = {
  'set-setting': 'sliders',
  'pause-node': 'pause',
  'sign-in-account': 'key',
  'connect-telegram': 'plane',
  'add-mcp': 'plug',
  'add-node': 'fleet',
  'restore-backup': 'refresh',
}

/** Where the same flow lives in the settings, for a card that is better done there. */
function settingsFor(kind: string, params: Record<string, string>): string {
  if (kind === 'connect-telegram') return '/settings/connections?dialog=telegram'
  if (kind === 'add-mcp') return '/settings/connections?dialog=add'
  if (kind === 'add-node') return '/fleet/add'
  if (kind === 'sign-in-account')
    return `/settings/accounts/${encodeURIComponent(params.account ?? '')}`
  if (kind === 'pause-node') return `/nodes/${encodeURIComponent(params.node ?? '')}`
  if (kind === 'set-setting') return `/settings?q=${encodeURIComponent(params.key ?? '')}`
  return ''
}

/** A message that may be missing: `fallback` (the card's own English) when it is. */
const sayOr = (id: string, fallback: string, values: Record<string, string> = {}): string => {
  const said = t(id as never, values as never)
  return said === id ? fallback : said
}

/** A card's title, labels and options in the interface language (PLAN 5.27). */
function cardWords(kind: string, params: Record<string, string>) {
  const setting = kind === 'set-setting' ? (params.key ?? '') : ''
  return {
    title: (english: string): string => {
      if (setting) {
        const name = sayOr(`set.${setting}`, setting)
        if (params.node)
          return t('card.title.set-setting.node', { setting: name, node: params.node })
        if (params.project)
          return t('card.title.set-setting.project', { setting: name, project: params.project })
        return name
      }
      return sayOr(
        `card.title.${kind}${kind === 'add-mcp' && params.id ? '.named' : ''}`,
        english,
        params,
      )
    },
    field: (field: CardField): CardField => ({
      ...field,
      label: setting
        ? sayOr(`set.${setting}`, field.label)
        : sayOr(`card.field.${kind}.${field.name}`, field.label),
      ...(field.options && field.type === 'choice'
        ? {
            options: field.options.map((o) => ({
              ...o,
              label: setting
                ? sayOr(`opt.${setting}.${o.value}`, o.label)
                : sayOr(`card.option.${kind}.${field.name}.${o.value}`, o.label),
            })),
          }
        : {}),
    }),
  }
}

/** An action card: a small form the master proposed, single-use and only for this operator. */
export function actionCard(view: View, id: string): Html | undefined {
  const { c } = view
  const row = c.store.actionCard(id)
  const card = c.cards.view(id)
  if (!row || !card || row.operator_id !== view.operatorId) return undefined
  const icon = CARD_ICONS[card.kind] ?? 'spark'
  const params = JSON.parse(row.params_json) as Record<string, string>
  const words = cardWords(card.kind, params)
  const title = words.title(card.title)
  const head = html`<p class="actcard__by">${t('card.by')} · <code>${card.kind}</code></p>
<h2 class="actcard__title">${ic(icon)}${title}</h2>`
  if (card.state !== 'open') {
    const at = clock(card.state === 'expired' ? card.expiresAt : (row.used_at ?? row.created_at))
    const text =
      card.state === 'expired'
        ? t('card.expiredAt', { at })
        : card.state === 'used'
          ? t('card.working')
          : t('card.doneAt', { result: card.result ?? '', at })
    const state = card.state === 'done' ? 'done' : card.state === 'failed' ? 'failed' : 'expired'
    return html`<section class="actcard actcard--${state}" aria-label="${t('card.label', { title })}">${head}
<p class="actcard__done">${ic(state === 'done' ? 'check' : state === 'failed' ? 'alert' : 'clock', 'ic--sm')}<span>${text}</span></p></section>`
  }
  const fields = card.fields.map((shown) => {
    const field = words.field(shown)
    const name = `${id}-${field.name}`
    if (field.type === 'choice') {
      return html`<fieldset class="actcard__choices actcard__choices--list"><legend class="field__label">${field.label}</legend>${(field.options ?? []).map((option) => html`<label class="opt"><input class="sr" type="radio" name="${field.name}" value="${option.value}"${option.value === field.value ? raw(' checked') : ''}${field.required ? raw(' required') : ''}><span class="opt__t">${option.label}</span></label>`)}</fieldset>`
    }
    if (field.type === 'setting' && field.setting) {
      // The settings screen's own control: no format to type (PLAN 5.16).
      return html`<fieldset class="actcard__setting" data-setting="${field.setting}" data-card-setting><legend class="field__label">${field.label}</legend>${settingControl(field.setting, field.current, field.label, pickData(view, field.setting))}</fieldset>`
    }
    if (field.type === 'choices') {
      const ticked = new Set((field.value ?? '').split(','))
      return html`<fieldset class="actcard__choices actcard__choices--list" data-card-choices="${field.name}"><legend class="field__label">${field.label}</legend>${(field.options ?? []).map((option) => html`<label class="opt"><input class="sr" type="checkbox" name="${field.name}" value="${option.value}"${ticked.has(option.value) ? raw(' checked') : ''}><span class="opt__t">${option.label}</span></label>`)}</fieldset>`
    }
    const control =
      field.type === 'multiline'
        ? html`<textarea class="input input--area" rows="3" id="${name}" name="${field.name}"${field.required ? raw(' required') : ''}>${field.value ?? ''}</textarea>`
        : html`<input class="input${field.type === 'secret' ? ' input--mono' : ''}" id="${name}" name="${field.name}" type="${field.type === 'secret' ? 'password' : 'text'}" value="${field.value ?? ''}" autocomplete="off" spellcheck="false"${field.required ? raw(' required') : ''}>`
    return html`<label class="field" for="${name}"><span class="field__label">${field.label}</span>${control}</label>`
  })
  const where = settingsFor(card.kind, params)
  const left = Math.max(1, Math.ceil((card.expiresAt - c.store.now()) / 60_000))
  return html`<form class="actcard actcard--form" aria-label="${t('card.label', { title })}" data-card="${id}" novalidate>${head}
${fields}
<p class="field__err" data-card-err hidden></p>
<div class="actcard__actions">${btn(t(`card.submit.${card.kind}` as never), { kind: 'primary', type: 'submit' })}${where ? btn(t('card.openSettings'), { kind: 'quiet', href: where }) : ''}</div>
<p class="actcard__exp">${ic('clock', 'ic--xs')}${t('card.expiresIn', { n: left })}</p></form>`
}

/** `/cards/<id>`: a card on its own page, for the link a chat service sends (PLAN 5.25). */
export function cardPage(view: View, id: string): Html | undefined {
  const card = actionCard(view, id)
  if (!card) return undefined
  return shell({
    title: t('card.pageTitle'),
    section: 'chat',
    state: shellState(view),
    side: chatList(view),
    main: html`${pageTop({ icon: 'mark', title: t('card.pageTitle'), back: '/' })}
${page(html`${card}<div class="acts">${btn(t('card.toChat'), { href: '/', kind: 'quiet' })}</div>`, { narrow: true })}`,
  })
}

/** Tool calls in a row fold into one "steps" line that opens without a script. */
function steps(items: TimelineItem[]): Html {
  const n = items.length
  return html`<details class="steps"><summary>${ic('spark')}${n === 1 ? t('chat.step') : t('chat.steps', { n })}${ic('chev-right', 'ic--sm')}</summary><ol class="steps__list">${items.map(
    (item) => {
      const [tool, ...rest] = item.text.split(' ')
      return html`<li><span class="steps__tool">${tool}</span><span class="steps__arg clip">${rest.join(' ')}</span><span class="steps__res">${clock(item.ts)}</span></li>`
    },
  )}</ol></details>`
}

/** A task chat: the task's own timeline, with what the master or the fleet said in this chat. */
function taskMessages(view: View, chat: WebChatRow, thread: ThreadRow, back: string): Html[] {
  const { c } = view
  const timeline = c.web.timeline(thread).filter((item) => item.kind !== 'state')
  const extra = c.webChats
    .items(chat)
    .filter((item) => item.from === 'fleet' || item.via)
    .map((item) => ({ ts: item.ts, item }))
  const merged = [...timeline.map((entry) => ({ ts: entry.ts, entry })), ...extra].sort(
    (a, b) => a.ts - b.ts,
  )
  const out: Html[] = [
    html`<p class="note">${t('chat.taskOpened', { at: clock(thread.created_at) })}</p>`,
  ]
  let tools: TimelineItem[] = []
  const flush = () => {
    if (tools.length) out.push(html`<div class="msg">${steps(tools)}</div>`)
    tools = []
  }
  for (const next of merged) {
    if ('item' in next && next.item) {
      flush()
      out.push(message(view, next.item, back))
      continue
    }
    const entry = (next as { entry: TimelineItem }).entry
    if (entry.kind === 'tool') {
      tools.push(entry)
      continue
    }
    flush()
    if (entry.kind === 'operator') {
      out.push(
        html`<div class="msg msg--me"><div class="bubble">${paragraphs(entry.text)}</div><span class="msg__meta">${clock(entry.ts)}</span></div>`,
      )
    } else if (entry.kind === 'note' || entry.kind === 'error') {
      out.push(html`<p class="note${entry.kind === 'error' ? ' note--bad' : ''}">${entry.text}</p>`)
    } else {
      out.push(html`<div class="msg"><div class="bubble">${paragraphs(entry.text)}</div></div>`)
    }
  }
  flush()
  return out
}

// --- the header: target selector and model menu --------------------------------------------------

interface Target {
  chat: WebChatRow
  icon: Html
  title: string
  sub: string
  thread?: ThreadRow
  node?: string
  open: boolean
  composer: string
}

function target(view: View, chat: WebChatRow): Target {
  const { c } = view
  const described = c.webChats.describe(chat)
  if (chat.target_kind === 'thread') {
    const thread = c.store.thread(chat.target_id ?? '') as ThreadRow
    const worker = latestWorker(c, thread)
    const node = nodeOf(c, worker)
    const state = stateOf(thread.state)
    return {
      chat,
      thread,
      node,
      icon: nodeAv(node, 'sm', state.tone),
      title: thread.title,
      sub: t('chat.taskSub', {
        project: thread.project ?? t('chats.noProject'),
        node,
        account: worker?.account_id ?? '-',
      }),
      open: described.open,
      composer: t('chat.messageTask'),
    }
  }
  if (chat.target_kind === 'node') {
    const node = described.node ?? ''
    return {
      chat,
      node,
      icon: nodeAv(node, 'sm', described.open ? 'ok' : 'off'),
      title: node,
      sub: t('chat.nodeSub', { project: chat.project_id ?? t('chats.noProject') }),
      open: described.open,
      composer: t('chat.messageNode', { node }),
    }
  }
  const down = !c.master.available
  return {
    chat,
    icon: av('mark', { size: 'sm', accent: 'av--master' }),
    title: t('chats.master'),
    sub: down ? t('chat.masterDownSub') : t('chats.mainChat'),
    open: true,
    composer: down ? t('chat.messageMasterOrCommand') : t('chat.messageMaster'),
  }
}

function targetMenu(view: View, current: Target): Html {
  const { c } = view
  const list = c.webChats.list()
  const item = (
    href: string,
    avatar: Html,
    name: string,
    sub: string,
    on: boolean,
    end: Part = '',
  ) =>
    html`<a class="menu__item" href="${href}"${on ? raw(' aria-current="page"') : ''}>${avatar}<span class="menu__b"><span class="menu__name clip">${name}</span><span class="menu__sub clip">${sub}</span></span>${end || (on ? ic('check') : raw('<span></span>'))}</a>`
  const off = (avatar: Html, name: string, sub: string) =>
    html`<div class="menu__item" aria-disabled="true">${avatar}<span class="menu__b"><span class="menu__name clip">${name}</span><span class="menu__sub clip">${sub}</span></span><span></span></div>`
  const isDefault = list.defaultTarget.kind === 'master'
  const tasks = c.store.threads(['running', 'waiting_owner', 'open']).slice(-5).reverse()
  return html`<div class="menu">
<p class="menu__label">${t('chat.talkTo')}</p>
${item('/', av('mark', { size: 'sm', accent: 'av--master' }), t('chats.master'), t('chat.masterAbout'), current.chat.target_kind === 'master', isDefault ? html`<span class="acts">${tag(t('chat.default'))}${current.chat.target_kind === 'master' ? ic('check') : ''}</span>` : '')}
<p class="menu__label">${t('chat.aNode')}</p>
${list.nodes.map((node) =>
  node.available === true
    ? item(
        `/chats/node/${node.node}`,
        nodeAv(node.node, 'sm', 'ok'),
        node.node,
        t('chats.online'),
        current.node === node.node && current.chat.target_kind === 'node',
      )
    : off(nodeAv(node.node, 'sm', 'off'), node.node, String(node.available)),
)}
${tasks.length ? html`<p class="menu__label">${t('chat.aTask')}</p>` : ''}
${tasks.map((thread) => {
  const state = stateOf(thread.state)
  const node = nodeOf(c, latestWorker(c, thread))
  return item(
    `/chats/task/${c.threads.tag(thread)}`,
    nodeAv(node, 'sm', state.tone),
    thread.title,
    `${state.label} · ${thread.project ?? t('chats.noProject')} · ${node}`,
    current.thread?.id === thread.id,
  )
})}
<div class="menu__foot"><span>${t('chat.opensByDefault', { target: list.defaultTarget.kind === 'master' ? t('chats.master') : (list.defaultTarget as { label: string }).label })}</span><a class="link" href="/settings/general">${t('chat.change')}</a></div>
</div>`
}
type Part = Parameters<typeof html>[1]

/** The model and effort for the next turn; what the policy leaves out is greyed with the reason. */
function modelPick(view: View, current: Target, menu: ModelMenu, back: string): Html {
  const label = `${modelFrom(menu)} · ${menu.effort || t('chat.defaultEffort')}`
  const form = (field: 'model' | 'effort', value: string, inner: Html, cls: string, on: boolean) =>
    html`<form method="post" action="/api/chats/${current.chat.id}/model">${hidden(view, back)}<input type="hidden" name="${field}" value="${value}"><button class="${cls}" type="submit"${on ? raw(' aria-current="true" aria-pressed="true"') : raw(' aria-pressed="false"')}>${inner}</button></form>`
  // A model that came from a default is the "default" row; only a choice checks its own name.
  const picked =
    menu.model && (menu.modelFrom === 'chat' || menu.modelFrom === 'master') ? menu.model : ''
  const models = menu.changeable
    ? html`<p class="menu__label">${t('chat.modelNext')}</p>
${[{ name: '', allowed: true, reason: undefined as string | undefined }, ...menu.models].map(
  (choice) =>
    choice.allowed
      ? form(
          'model',
          choice.name,
          html`${av('cpu', { size: 'sm' })}<span class="menu__b"><span class="menu__name">${choice.name || t('chat.defaultModel')}</span><span class="menu__sub clip">${choice.name ? '' : t('settings.useDefault')}</span></span>${picked === choice.name ? ic('check') : raw('<span></span>')}`,
          'menu__item',
          picked === choice.name,
        )
      : html`<div class="menu__item" aria-disabled="true">${av('cpu', { size: 'sm' })}<span class="menu__b"><span class="menu__name">${choice.name}</span><span class="menu__sub clip">${choice.reason ?? ''}</span></span>${ic('lock', 'ic--sm')}</div>`,
)}
${menu.efforts.length ? html`<p class="menu__label">${t('chat.effort')}</p><div class="mpick__eff"><div class="seg" role="group" aria-label="${t('chat.effort')}">${menu.efforts.map((choice) => form('effort', choice.name, html`${choice.name}`, '', menu.effort === choice.name))}</div></div>` : ''}`
    : html`<p class="menu__label">${t('chat.modelNext')}</p><p class="menu__sub small">${menu.reason ?? ''}</p>`
  const runsOn = current.node
    ? html`<span class="clip">${t('chat.runsOn', { node: current.node })}</span>`
    : html`<span></span>`
  return html`<details class="pop mpick"><summary class="chip chip--line mpick__sum" aria-label="${t('chat.modelLabel', { model: label })}">${ic('cpu', 'ic--sm')}<span class="mpick__t">${label}</span><span class="mpick__s">${menu.model || (menu.observed ? modelName(menu.observed) : t('chat.defaultModel'))}</span>${ic('chev-down', 'ic--sm')}</summary><div class="menu menu--end">
${models}
<div class="menu__foot">${runsOn}<a class="link" href="/settings/nodes">${t('chat.policy')}</a></div>
</div></details>`
}

function chatTop(view: View, current: Target, back: string): Html {
  const menu = view.c.webChats.modelMenu(current.chat)
  return html`<header class="top"><div class="top__l">${ibtn('chev-left', t('chat.backToChats'), { href: '/chats', cls: 'only-phone' })}</div>
<details class="pop"><summary class="hpill" aria-label="${t('chat.targetLabel', { target: current.title })}">${current.icon}<h1 class="hpill__t"><span class="hpill__title clip">${current.title}</span><span class="hpill__sub clip">${current.sub}</span></h1>${ic('chev-down', 'ic--sm')}</summary>${targetMenu(view, current)}</details>
<div class="top__r">${modelPick(view, current, menu, back)}${ibtn('panel-right', t('chat.togglePanel'), { cls: 'only-wide', attrs: raw('aria-pressed="true" data-toggle-work') })}</div></header>`
}

function composer(view: View, current: Target, back: string, above: Html | string = ''): Html {
  if (!current.open) {
    const why = current.thread
      ? t('chat.taskClosed', { state: stateOf(current.thread.state).label.toLowerCase() })
      : t('chat.nodeClosed', { node: current.node ?? '' })
    return html`<div class="composer"><div class="inline-banner" role="status">${ic('info')}<span>${why}</span>${btn(t('chat.toMaster'), { href: '/' })}</div></div>`
  }
  return html`<form class="composer" method="post" action="/api/chats/${current.chat.id}/messages" aria-label="${t('chat.write')}" data-composer="${current.chat.id}">${hidden(view, back)}${above}
<div class="composer__in"><div class="composer__field"><textarea name="text" rows="1" required maxlength="8000" placeholder="${current.composer}" aria-label="${current.composer}"></textarea>${view.c.chat.voice?.service.canTranscribe ? ibtn('mic', t('chat.record'), { cls: 'composer__mic', attrs: raw(`data-record data-cancel="${esc(t('chat.cancelRecording'))}" data-send="${esc(t('chat.stopSend'))}" data-voice="${esc(t('chat.voice'))}"`) }) : ''}<button class="composer__send" type="submit" aria-label="${t('chat.send')}">${ic('send', 'ic--sm')}</button></div></div>
<p class="composer__hint" role="status" data-rec-hint="${t('chat.recHint')}" hidden>${t('chat.recHint')}</p>
</form>`
}

// --- the work panel -----------------------------------------------------------------------------

function wcard(c: Conductor, thread: ThreadRow, now: Part): Html {
  const worker = latestWorker(c, thread)
  const node = nodeOf(c, worker)
  return html`<a class="wcard" href="/chats/task/${c.threads.tag(thread)}"><span class="wcard__top">${nodeAv(node, 'sm', stateOf(thread.state).tone)}<span class="list__b"><span class="wcard__title clip">${thread.title}</span><span class="wcard__meta clip">${thread.project ?? t('chats.noProject')} · ${node} · ${mdl(worker?.model, worker?.effort, true)}</span></span></span>${now ? html`<span class="wcard__now">${now}</span>` : ''}</a>`
}

function masterWork(c: Conductor): Html {
  const open = c.store.threads(['open', 'running', 'waiting_owner'])
  const loops = c.store.loops(['running', 'backoff', 'idle', 'paused'])
  const since = c.store.now() - 86_400_000
  const finished = c.store
    .threads()
    .filter((thread) => !ACTIVE.includes(thread.state) && (thread.ended_at ?? 0) >= since)
    .slice(0, 5)
  const now = (thread: ThreadRow) =>
    thread.state === 'waiting_owner'
      ? html`${badge('wait', t('task.waiting'))} ${thread.note ?? ''}`
      : (thread.note ?? '')
  return html`<aside class="work" aria-label="${t('chat.workLabel')}" data-work>
<div class="work__head"><h2>${t('chat.work')}</h2><span class="muted small">${t(open.length === 1 ? 'chat.openTasksOne' : 'chat.openTasks', { n: open.length })}</span></div>
${open.length ? open.map((thread) => wcard(c, thread, now(thread))) : html`<div class="wcard"><p class="wcard__meta">${t('chat.noWork')}</p></div>`}
${loops.length ? html`<p class="work__label">${t('chat.loops')}</p>${loops.map((loop) => html`<a class="wcard" href="${loop.project ? `/projects/${loop.project}` : '/projects'}"><span class="wcard__top"><span class="av av--sm av--off">${ic('loop')}</span><span class="list__b"><span class="wcard__title clip">${loop.name}</span><span class="wcard__meta clip">${loop.project ?? t('chats.noProject')} · ${loopState(loop.state)}</span></span></span>${loop.note ? html`<span class="wcard__now">${loop.note}</span>` : ''}</a>`)}` : ''}
${finished.length ? html`<p class="work__label">${t('chat.finishedToday')}</p>${finished.map((thread) => wcard(c, thread, ''))}` : ''}
</aside>`
}

function taskWork(view: View, current: Target, back: string): Html {
  const { c } = view
  const thread = current.thread as ThreadRow
  const worker = latestWorker(c, thread)
  const state = stateOf(thread.state)
  const tools = worker
    ? c.store.events(worker.id).filter((event) => event.type === 'tool_use').length
    : 0
  const files = worker
    ? c.store.artifactList({ workerIds: c.store.threadWorkers(thread.id).map((w) => w.id) })
    : []
  const stop = ACTIVE.includes(thread.state)
    ? html`<form method="post" action="/api/chats/${current.chat.id}/messages">${hidden(view, back)}<input type="hidden" name="text" value="stop">${btn(t('chat.stopTask'), { kind: 'danger', icon: 'stop', type: 'submit' })}</form>`
    : ''
  return html`<aside class="work" aria-label="${t('chat.taskDetails')}" data-work>
<div class="work__head"><h2>${t('chat.task')}</h2>${badge(state.tone, state.label)}</div>
<div class="wcard">${kv([
    [
      t('chat.project'),
      thread.project
        ? html`<a class="link" href="/projects/${thread.project}">${thread.project}</a>`
        : t('chats.noProject'),
    ],
    [
      t('chat.node'),
      worker
        ? html`<a class="link" href="/nodes/${current.node}">${current.node}</a>`
        : t('chat.notPlaced'),
    ],
    [t('chat.account'), worker?.account_id ?? '-'],
    [t('chat.model'), modelText(worker?.model, worker?.effort)],
    [t('chat.worker'), worker ? html`<code>${worker.id}</code>` : '-'],
    [
      t('chat.started'),
      `${clock(thread.created_at)} · ${relTime(thread.created_at, c.store.now())}`,
    ],
    [t('chat.stepsLabel'), String(tools)],
  ])}</div>
<p class="work__label">${t('chat.artifacts')}</p>
<div class="wcard">${files.length ? html`<p class="wcard__meta">${files.map((file) => file.name).join(', ')}</p>` : html`<p class="wcard__meta">${t('chat.noArtifacts')}</p>`}</div>
<div class="acts">${stop}${btn(t('chat.openMain'), { href: '/', kind: 'quiet' })}</div>
</aside>`
}

function nodeWork(view: View, current: Target): Html {
  const { c } = view
  const node = c.store.nodeByLabel(current.node ?? '')
  if (!node) return html``
  const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
  const policy = c.policies.active(node.id)?.policy
  const online = c.hub.isOnline(node.id)
  const total = Number(metrics.totalMemMB) || 0
  const used = total ? total - (Number(metrics.freeMemMB) || 0) : 0
  const running = c.store.activeWorkers({ nodeId: node.id })
  const max = policy?.master.maxWorkers ?? 0
  const menu = c.webChats.modelMenu(current.chat)
  const here = c.store
    .threads(['open', 'running', 'waiting_owner'])
    .filter((thread) => latestWorker(c, thread)?.node_id === node.id)
  return html`<aside class="work" aria-label="${t('chat.nodeDetails')}" data-work>
<div class="work__head"><h2>${node.label}</h2>${online ? badge('ok', t('chats.online')) : badge('off', t('chat.offline'))}</div>
<div class="wcard">${total ? meter(t('chat.memory'), t('chat.memoryValue', { used: (used / 1024).toFixed(1), total: (total / 1024).toFixed(1) }), (used / total) * 100) : ''}${metrics.load1 !== undefined ? meter(t('chat.load'), t('chat.loadValue', { load: Number(metrics.load1).toFixed(1), cores: metrics.cores ?? '?' }), ((Number(metrics.load1) || 0) / (Number(metrics.cores) || 1)) * 100) : ''}${max ? meter(t('chat.workers'), t('chat.workersValue', { n: running.length, max }), (running.length / max) * 100) : ''}</div>
<p class="work__label">${t('chat.runsAs')}</p>
<div class="wcard">${kv([
    [t('chat.model'), `${modelFrom(menu)} · ${menu.effort || t('chat.defaultEffort')}`],
    [
      t('chat.policy'),
      html`<a class="link" href="/nodes/${node.label}">${t('chat.tier', { tier: policy?.master.permissionTierMax ?? 'strict' })}</a>`,
    ],
    [
      t('chat.folders'),
      policy?.master.fsRoots.length ? policy.master.fsRoots.join(', ') : t('chat.none'),
    ],
    [
      t('chat.network'),
      ((n) => t(n === 1 ? 'chat.hostsOne' : 'chat.hosts', { n }))(
        policy?.master.network.length ?? 0,
      ),
    ],
  ])}</div>
${here.length ? html`<p class="work__label">${t('chat.runningHere')}</p>${here.map((thread) => wcard(c, thread, ''))}` : ''}
<div class="acts">${btn(t('chat.nodeDetailsLink'), { href: `/nodes/${node.label}`, kind: 'quiet' })}</div>
</aside>`
}

// --- pages --------------------------------------------------------------------------------------

/** Opens the chat a path names: `/` the master, `/chats/node/<label>`, `/chats/task/<tN>`, `/chats/<id>`. */
function chatFor(view: View, kind: string, ref: string): WebChatRow | { error: string } {
  const { webChats } = view.c
  try {
    if (kind === 'master') return webChats.open({ kind: 'master' }, view.operatorId)
    if (kind === 'node') return webChats.open({ kind: 'node', label: ref }, view.operatorId)
    if (kind === 'task') return webChats.open({ kind: 'thread', ref }, view.operatorId)
    return webChats.get(ref)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return { error: error.message }
  }
}

export function chatPage(
  view: View,
  kind: 'master' | 'node' | 'task' | 'id',
  ref = '',
): Html | undefined {
  const { c, url } = view
  const found = chatFor(view, kind, ref)
  if ('error' in found) return kind === 'id' ? undefined : unavailable(view, found.error)
  const chat = found
  const back = url.pathname
  const current = target(view, chat)
  const items = c.webChats.items(chat)
  const messages = current.thread
    ? taskMessages(view, chat, current.thread, back)
    : items.map((item) => message(view, item, back))
  let live: Html | string = ''
  let above: Html | string = ''
  if (chat.target_kind === 'master') {
    const running = c.store.threads(['open', 'running', 'waiting_owner']).length
    if (running)
      live = html`<div class="live" role="status">${av('mark', { size: 'xs', accent: 'av--master' })}<span>${t(running === 1 ? 'chat.tasksRunningOne' : 'chat.tasksRunning', { n: running })}</span><span class="live__dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`
    if (!c.master.available)
      above = html`<div class="inline-banner" role="status">${ic('alert')}<span><b>${t('chat.masterDown')}</b> ${t('chat.masterDownBody')}</span>${btn(t('chat.talkToNode'), { href: '/chats' })}</div>`
  } else if (current.thread && ACTIVE.includes(current.thread.state)) {
    const waiting = current.thread.state === 'waiting_owner'
    live = html`<div class="live" role="status">${nodeAv(current.node ?? '', 'xs')}<span>${waiting ? t('chat.waitingForYou') : t('chat.working')}</span>${waiting ? '' : raw('<span class="live__dots" aria-hidden="true"><i></i><i></i><i></i></span>')}</div>`
  }
  const hello =
    !messages.length && chat.target_kind === 'master'
      ? html`<div class="hello">${av('mark', { size: 'xl', accent: 'av--master' })}<h2>${t('chat.helloTitle')}</h2><p>${t('chat.helloBody')}</p><div class="suggest"><a href="/fleet/add">${ic('fleet')}<span>${t(c.store.nodes().length ? 'chats.addNode' : 'chat.suggestNode')}</span></a><a href="/projects">${ic('folder')}<span>${t('chat.suggestProjects')}</span></a><a href="/waiting">${ic('shield')}<span>${t('chat.suggestApprovals')}</span></a></div></div>`
      : ''
  const intro =
    chat.target_kind === 'node' && !messages.length
      ? html`<p class="note">${t('chat.nodeIntro', { node: current.node ?? '' })}</p>`
      : ''
  const main = html`${chatTop(view, current, back)}
<div class="thread" tabindex="0" role="log" aria-label="${t('chat.conversation')}" data-thread="${chat.id}"><div class="msgs">
${hello}${intro}${messages}${live}
</div></div>
${composer(view, current, back, above)}`
  const work =
    chat.target_kind === 'thread'
      ? taskWork(view, current, back)
      : chat.target_kind === 'node'
        ? nodeWork(view, current)
        : masterWork(c)
  const active =
    chat.target_kind === 'master'
      ? 'master'
      : chat.target_kind === 'node'
        ? `node:${current.node}`
        : `task:${current.thread?.id}`
  return shell({
    title: current.title,
    section: 'chat',
    state: shellState(view),
    side: chatList(view, active),
    main,
    work,
  })
}

/** A node or task that cannot be talked to: say why and offer the master. */
function unavailable(view: View, why: string): Html {
  const main = html`<header class="top"><div class="top__l">${ibtn('chev-left', t('chat.backToChats'), { href: '/chats', cls: 'only-phone' })}</div><div class="hpill"><span class="av av--sm av--off">${ic('offline')}</span><h1 class="hpill__t"><span class="hpill__title clip">${t('chat.unavailableTitle')}</span></h1></div><div class="top__r"></div></header>
<div class="page"><div class="page__in page__in--narrow">${empty({ icon: 'offline', title: t('chat.unavailableTitle'), body: why, extra: btn(t('chat.toMaster'), { href: '/', kind: 'primary' }) })}</div></div>`
  return shell({
    title: t('chat.unavailableTitle'),
    section: 'chat',
    state: shellState(view),
    side: chatList(view, ''),
    main,
  })
}

/** On a phone the chat list is its own screen (chats.html). */
export function chatsPage(view: View): Html {
  const master = view.c.webChats.open({ kind: 'master' }, view.operatorId)
  const current = target(view, master)
  return shell({
    title: t('chats.title'),
    section: 'chat',
    state: shellState(view),
    side: chatList(view, 'master'),
    main: html`${chatTop(view, current, '/')}<div class="thread" tabindex="0" role="log" aria-label="${t('chat.conversation')}"><div class="msgs">${view.c.webChats.items(master).map((item) => message(view, item, '/'))}</div></div>${composer(view, current, '/')}`,
    phone: 'list',
  })
}

/** What waits on the operator, as cards across chats (chat-approvals.html, rail "Waiting"). */
export function waitingPage(view: View): Html {
  const { c } = view
  const open = c.store.openApprovals()
  const cards = open.map((row) => {
    const said = c.store.approvalMessage(row.id)
    const text = said ? (c.store.text(said.body_ref) ?? '') : row.kind
    const thread = said?.thread_id ? c.store.thread(said.thread_id) : undefined
    const who = thread
      ? html`<div class="msg__who">${nodeAv(nodeOf(c, latestWorker(c, thread)), 'xs')}<span>${thread.title} · ${t('chat.taskWord')}</span></div>`
      : ''
    return html`<div class="msg">${who}${approvalCard(view, row.id, text, '/waiting')}${thread ? html`<div class="acts">${btn(t('chat.openTask'), { href: `/chats/task/${c.threads.tag(thread)}`, kind: 'quiet' })}</div>` : ''}</div>`
  })
  const main = html`<header class="top"><div class="top__l"><button class="ibtn only-phone" type="button" popovertarget="drawer" aria-label="${t('nav.openMenu')}">${ic('panel')}</button></div><div class="hpill"><span class="av av--sm av--off">${ic('shield-alert')}</span><h1 class="hpill__t"><span class="hpill__title clip">${t('nav.waitingLong')}</span><span class="hpill__sub clip">${t(open.length === 1 ? 'chat.waitingSubOne' : 'chat.waitingSub', { n: open.length })}</span></h1></div><div class="top__r"></div></header>
<div class="thread" tabindex="0" role="log" aria-label="${t('nav.waitingLong')}"><div class="msgs">
${cards.length ? cards : empty({ icon: 'shield', title: t('chat.nothingWaits'), body: t('chat.nothingWaitsBody') })}
${cards.length ? html`<div class="live" role="status">${av('mark', { size: 'xs', accent: 'av--master' })}<span>${t(cards.length === 1 ? 'chat.waitingLiveOne' : 'chat.waitingLive', { n: cards.length })}</span></div>` : ''}
</div></div>`
  return shell({
    title: t('nav.waitingLong'),
    section: 'waiting',
    state: shellState(view),
    side: chatList(view, 'waiting'),
    main,
    work: masterWork(c),
    refresh: true,
  })
}
