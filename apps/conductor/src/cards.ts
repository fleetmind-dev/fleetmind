import { createHash } from 'node:crypto'
import { newId } from '@fleetmind/core'
import { Label } from '@fleetmind/protocol'
import { z } from 'zod'
import type { Destination } from './chat.js'
import type { Conductor } from './conductor.js'
import { ConnectionInput } from './connections.js'
import { HttpError } from './http.js'
import { r } from './replies.js'
import {
  buttons,
  type Data,
  FORMS,
  fromParts,
  type Parts,
  presets,
  write,
} from './setting-forms.js'
import { SETTINGS } from './settings.js'
import type { ActionCardRow } from './store.js'
import { EN } from './ui/messages.js'

/** How long a card can be used after the master put it in the chat. */
export const CARD_TTL_MS = 30 * 60_000

/**
 * Telegram holds 64 bytes of button data: a long value goes by a digest of itself, not by its
 * place in the list, since the options are read again at the press (a node added in between);
 * so does a value with a character the press does not read back (a space, `@`, `/`).
 */
export const pickOf = (value: string): string =>
  /^[\w:+.-]{1,30}$/.test(value)
    ? value
    : `#${createHash('sha256').update(value).digest('base64url').slice(0, 16)}`

/** One field of a card's form, for the surfaces to render. */
export interface CardField {
  name: string
  label: string
  /**
   * `choices`: several of `options`, sent as one comma-separated value. `setting`: the settings
   * screen's control for `setting` (its parts posted as `parts`), with `options` as quick picks.
   */
  type: 'text' | 'secret' | 'choice' | 'choices' | 'multiline' | 'setting'
  options?: { value: string; label: string }[]
  required?: boolean
  value?: string
  setting?: string
  /** The value the control starts from: the master's proposal, else the one in force. */
  current?: unknown
}

interface CardKind<P extends z.ZodType = z.ZodType> {
  title: (params: z.infer<P>) => string
  /** What the master may set in advance: shown, never trusted for the operator's own answers. */
  params: P
  /** The conductor is there when a field lists what exists in the install. */
  fields: (params: z.infer<P>, c?: Conductor) => CardField[]
  /**
   * Runs the same handler as the matching settings screen, as the operator. Returns one line
   * for the chat. Validation, sensitive-key confirmation and audit are that handler's own.
   */
  submit(
    c: Conductor,
    params: z.infer<P>,
    values: Record<string, string>,
    operatorId: string,
  ): Promise<string> | string
  /**
   * The handler changes nothing when it refuses, so a refused card stays open to be corrected
   * (a mistyped token, value or recovery key). Without it a failure spends the card.
   */
  retry?: true
}

/** A comma-separated field as a list. */
const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** What the install has, for a setting's buttons: nodes, and the models and efforts offered. */
function settingData(c: Conductor, key: string): Data {
  const nodes = c.store.nodes().map((node) => node.label)
  const offered = key.startsWith('master.')
    ? [c.accounts.offers(c.config.master.account ?? '')]
    : [...c.adapters.values()].map((adapter) => adapter.capabilities())
  return {
    target: ['master', ...nodes.map((label) => `node:${label}`)],
    node: nodes,
    model: [...new Set(offered.flatMap((caps) => caps.models ?? []))],
    effort: [...new Set(offered.flatMap((caps) => caps.efforts ?? []))],
  }
}

/** A setting's name in plain words, as the settings screen shows it. */
const settingName = (key: string): string => (EN as Record<string, string>)[`set.${key}`] ?? key

const kind = <P extends z.ZodType>(definition: CardKind<P>) => definition as unknown as CardKind

const picks = (name: string, label: string, values: string[]): CardField => ({
  name,
  label,
  type: 'choices',
  options: values.map((value) => ({ value, label: value })),
  value: values.join(','),
})

const choice = (name: string, label: string, options: [string, string][], value?: string) => ({
  name,
  label,
  type: 'choice' as const,
  options: options.map(([v, l]) => ({ value: v, label: l })),
  required: true,
  ...(value ? { value } : {}),
})

/**
 * The card kinds of PLAN 5.25. Each one reuses an operator handler that already exists (the
 * settings form, the node pause, the account sign-in, Connect Telegram, Add custom MCP, node
 * enrolment, backup test), so a card can do nothing the matching screen cannot.
 */
export const CARD_KINDS: Record<string, CardKind> = {
  'set-setting': kind({
    title: (p) =>
      p.node
        ? `${settingName(p.key)} on ${p.node}`
        : p.project
          ? `${settingName(p.key)} in ${p.project}`
          : settingName(p.key),
    // A key that exists, at one scope it may be set at: refused before the card is posted.
    params: z
      .strictObject({
        key: z.string().min(1),
        value: z.string().optional(),
        node: Label.optional(),
        project: z.string().min(1).optional(),
      })
      .superRefine((p, ctx) => {
        const kind = p.node ? 'node' : p.project ? 'project' : 'global'
        const problem = !SETTINGS[p.key]
          ? r('setting.noSetting', { key: p.key })
          : p.node && p.project
            ? r('card.oneScope')
            : !SETTINGS[p.key]?.scopes.includes(kind)
              ? r('setting.noScope', { key: p.key, kind })
              : undefined
        if (problem) ctx.addIssue({ code: 'custom', message: problem })
      }),
    // A setting with a fixed few values is a choice: buttons in Telegram, options on the web.
    // Any other shape is its settings control on the web, with its usual values as buttons.
    fields: (p, c) => {
      const data = c ? settingData(c, p.key) : {}
      const options = buttons(p.key, data)
      if (options.length > 0)
        return [
          choice(
            'value',
            settingName(p.key),
            options.map((o): [string, string] => [o.value, o.label]),
            p.value,
          ),
        ]
      let current: unknown
      if (c && FORMS[p.key]) {
        const node = p.node ? c.store.nodes().find((row) => row.label === p.node) : undefined
        current = c.settings.get(p.key, { nodeId: node?.id, project: p.project })
        try {
          if (p.value !== undefined) current = c.settings.parse(p.key, p.value)
        } catch {
          // a proposal that does not parse: the control starts from the value in force
        }
      }
      return [
        {
          name: 'value',
          label: settingName(p.key),
          type: 'setting',
          setting: p.key,
          options: presets(p.key, data),
          current,
          ...(p.value !== undefined ? { value: p.value } : {}),
        },
      ]
    },
    submit: (c, p, values, operatorId) => {
      const by = { actor: operatorId, surface: 'web' as const, operator: true }
      const node = p.node ? c.store.nodes().find((row) => row.label === p.node) : undefined
      if (p.node && !node) throw new Error(r('setting.noSuchNode'))
      const scope = node
        ? { kind: 'node' as const, id: node.id }
        : p.project
          ? { kind: 'project' as const, id: p.project }
          : { kind: 'global' as const, id: '' }
      let value: unknown
      if (values.parts) {
        // The web card posts its control's parts, as a settings row does (PLAN 5.16).
        let parts: Parts
        try {
          parts = JSON.parse(values.parts)
        } catch {
          throw new Error(r('card.missing'))
        }
        value = write(p.key, fromParts(p.key, parts))
      } else if (!values.value) {
        throw new Error(r('card.missing'))
      } else {
        // "Use the default" removes the override.
        value = values.value === 'default' ? undefined : values.value
      }
      const outcome = c.settings.request({ key: p.key, value, scope }, by)
      return outcome.message || r('card.done')
    },
    retry: true,
  }),
  'pause-node': kind({
    title: (p) => `Pause ${p.node}`,
    params: z.strictObject({ node: Label }),
    fields: () => [
      choice('how', 'Running work', [
        ['finish', 'Let it finish'],
        ['now', 'Stop now'],
        ['move', 'Save and move'],
      ]),
    ],
    submit: (c, p, values, operatorId) => {
      const how = values.how === 'now' || values.how === 'move' ? values.how : 'finish'
      return c.workers.pauseNode(p.node, how, operatorId, undefined, values.to || undefined)
    },
  }),
  'sign-in-account': kind({
    title: (p) => `Sign in ${p.account} on ${p.node}`,
    params: z.strictObject({ node: Label, account: Label }),
    fields: () => [],
    submit: (c, p, _values, operatorId) => {
      const started = c.signIns.start(p.node, p.account, operatorId) as { state?: string }
      return r('card.signInStarted', {
        account: p.account,
        node: p.node,
        state: started.state ?? '',
      })
    },
  }),
  'connect-telegram': kind({
    title: () => 'Connect Telegram',
    params: z.strictObject({}),
    fields: () => [
      { name: 'token', label: 'Token, or BotFather’s message', type: 'secret', required: true },
    ],
    submit: async (c, _p, values, operatorId) => {
      const done = await c.telegramSetup.connect(values.token ?? '', operatorId, () =>
        c.chat.createPairingCode(),
      )
      return r('card.telegramConnected', { bot: done.username, link: done.pairLink })
    }, // Connecting the same bot again repeats nothing harmful.
    retry: true,
  }),
  'add-mcp': kind({
    title: (p) => `Add the MCP server ${p.id ?? ''}`.trim(),
    params: z.strictObject({ id: Label.optional(), url: z.string().optional() }),
    fields: (p, c) => [
      { name: 'id', label: 'Name', type: 'text', required: true, value: p.id },
      { name: 'service', label: 'Service', type: 'text', required: true },
      { name: 'url', label: 'Server URL', type: 'text', required: true, value: p.url },
      // Pickers of what exists, all ticked, as on the Add custom MCP screen.
      picks('accounts', 'Accounts that may use it', c?.accounts.list().map((a) => a.id) ?? []),
      picks('nodes', 'Nodes it may run on', c?.store.nodes().map((n) => n.label) ?? []),
      choice(
        'auth',
        'Sign-in',
        [
          ['none', 'None'],
          ['oauth', 'OAuth'],
        ],
        'none',
      ),
    ],
    submit: (c, _p, values, operatorId) => {
      const input = ConnectionInput.parse({
        id: values.id,
        service: values.service,
        allowedAccounts: list(values.accounts),
        allowedNodes: list(values.nodes),
        config: { kind: 'mcp-http', url: values.url, oauth: values.auth === 'oauth' },
      })
      const added = c.connections.add(input, operatorId)
      return r('card.mcpAdded', { id: added.id, reach: c.connections.reachHint(added) })
    },
  }),
  'add-node': kind({
    title: (p) => `Add the node ${p.label}`,
    params: z.strictObject({ label: Label }),
    fields: () => [],
    submit: (c, p, _values, operatorId) => {
      const code = c.enrolment.createCode(p.label, operatorId)
      return [
        r('command.nodeEnrol', { label: p.label }),
        r('command.nodeInstall', { url: c.url, code }),
      ].join('\n')
    },
  }),
  'restore-backup': kind({
    title: () => 'Test a restore of the newest backup',
    params: z.strictObject({}),
    fields: () => [{ name: 'recoveryKey', label: 'Recovery key', type: 'secret', required: true }],
    submit: async (c, _p, values, operatorId) => {
      const tested = await c.backups.test(operatorId, values.recoveryKey ?? '')
      return r('card.restoreTested', { archive: tested.archive })
    }, // A test restore only reads the archive.
    retry: true,
  }),
}
// No prototype: a name typed in a chat or sent by the master, such as `constructor`, is not a key.
Object.setPrototypeOf(CARD_KINDS, null)

/** What a surface shows of a card. Never the operator's answers. */
export interface CardView {
  id: string
  kind: string
  title: string
  fields: CardField[]
  state: ActionCardRow['state']
  result: string | null
  expiresAt: number
}

/**
 * Action cards (PLAN 5.25): the master proposes a card with `ui.card`; only the operator it was
 * made for submits it, once, from its chat or its own link, before it expires.
 */
export class Cards {
  constructor(private readonly c: Conductor) {}

  /** The master's `ui.card`. Refuses an unknown kind or bad params, before anything is posted. */
  create(
    kindName: string,
    params: unknown,
    to: Destination & { operatorId: string },
    actor: string,
  ): CardView {
    const definition = CARD_KINDS[kindName]
    if (!definition)
      throw new Error(
        r('card.unknownKind', { kind: kindName, kinds: Object.keys(CARD_KINDS).join(', ') }),
      )
    const parsed = definition.params.safeParse(params ?? {})
    if (!parsed.success) {
      throw new Error(
        r('card.badParams', { kind: kindName, why: parsed.error.issues[0]?.message ?? '' }),
      )
    }
    const { store } = this.c
    const id = newId('card')
    store.addActionCard({
      id,
      kind: kindName,
      params_json: JSON.stringify(parsed.data),
      surface: to.surface,
      chat_ref: to.chatRef,
      operator_id: to.operatorId,
      created_by: actor,
      expires_at: store.now() + CARD_TTL_MS,
    })
    store.audit(actor, 'card.created', id, { kind: kindName, chat: to.chatRef })
    const view = this.view(id) as CardView
    const fields = view.fields
    // Telegram holds choices as buttons; a field it cannot hold opens the card on the web. A
    // setting's usual values are buttons, and the web card holds every other value.
    const pressable = fields.every(
      (field) => field.type === 'choice' || (field.type === 'setting' && field.options?.length),
    )
    const typed = !pressable || fields.some((field) => field.type === 'setting')
    const buttons = !pressable
      ? []
      : fields.length === 0
        ? [{ label: r('card.go'), data: `cd:${id}:go` }]
        : (fields[0]?.options ?? []).map((option) => ({
            label: option.label,
            data: `cd:${id}:${pickOf(option.value)}`,
          }))
    const link = this.c.web.url ? `${this.c.web.url}/cards/${id}` : ''
    const text = [
      view.title,
      typed && link
        ? pressable
          ? r('card.moreOnWeb', { link })
          : r('card.openOnWeb', { link })
        : '',
    ]
      .filter(Boolean)
      .join('\n')
    this.c.chat.say(to, text, `card:${id}`, undefined, undefined, { card: id, buttons })
    return view
  }

  view(id: string): CardView | undefined {
    const row = this.c.store.actionCard(id)
    const definition = row && CARD_KINDS[row.kind]
    if (!row || !definition) return undefined
    const params = JSON.parse(row.params_json)
    return {
      id: row.id,
      kind: row.kind,
      title: definition.title(params),
      fields: definition.fields(params, this.c),
      state: row.expires_at <= this.c.store.now() && row.state === 'open' ? 'expired' : row.state,
      result: row.result,
      expiresAt: row.expires_at,
    }
  }

  /**
   * The operator submits a card. Refused, and audited, when it is not theirs, comes from
   * another chat, was used already or expired; the handler's own refusals come back as they are.
   */
  async submit(
    id: string,
    by: { operatorId: string; surface: string; chatRef?: string },
    values: Record<string, string>,
  ): Promise<string> {
    const { store } = this.c
    const row = store.actionCard(id)
    const refuse = (message: string, reason: string, status = 403): never => {
      store.audit(by.operatorId, 'card.refused', id, { reason })
      throw new HttpError(status, message)
    }
    if (!row) return refuse(r('card.unknown'), 'unknown', 404)
    if (!store.operators().some((operator) => operator.id === by.operatorId))
      return refuse(r('card.notOperator'), 'notOperator')
    if (row.operator_id !== by.operatorId) return refuse(r('card.notYours'), 'notYours')
    // From a chat service, the press must come from the card's own chat; the web page opens
    // the card by its id for the operator it was made for.
    if (by.surface !== 'web' && (by.surface !== row.surface || by.chatRef !== row.chat_ref)) {
      return refuse(r('card.otherChat'), 'otherChat')
    }
    if (row.expires_at <= store.now()) return refuse(r('card.expired'), 'expired', 410)
    const definition = CARD_KINDS[row.kind] as CardKind
    for (const field of definition.fields(JSON.parse(row.params_json), this.c)) {
      // A value the master filled in stands unless the operator changed it.
      if (values[field.name] === undefined && field.value) values[field.name] = field.value
      if (field.required && !values[field.name]) return refuse(r('card.missing'), 'missing', 400)
      if (field.type === 'choice' && values[field.name] !== undefined) {
        if (!field.options?.some((option) => option.value === values[field.name])) {
          return refuse(r('card.missing'), 'missing', 400)
        }
      }
      if (field.type === 'choices' && values[field.name]) {
        const known = new Set(field.options?.map((option) => option.value))
        if (!list(values[field.name]).every((value) => known.has(value))) {
          return refuse(r('card.missing'), 'missing', 400)
        }
      }
    }
    // Single use: taken before the handler runs, so a second press finds nothing.
    if (!store.takeActionCard(id)) return refuse(r('card.used'), 'used', 409)
    let result: string
    try {
      result = await definition.submit(this.c, JSON.parse(row.params_json), values, by.operatorId)
    } catch (error) {
      // A mistyped answer, refused by the input check before the handler did anything: the
      // operator corrects it on the same card.
      if (error instanceof z.ZodError) {
        store.reopenActionCard(id)
        throw new HttpError(400, z.prettifyError(error))
      }
      result = (error as Error).message
      if (definition.retry) {
        store.reopenActionCard(id)
        store.audit(by.operatorId, 'card.refused', id, { reason: 'handler' })
        throw new HttpError(400, result)
      }
      store.finishActionCard(id, 'failed', result)
      store.audit(by.operatorId, 'card.failed', id, { kind: row.kind })
      throw new HttpError(400, result)
    }
    store.finishActionCard(id, 'done', result)
    store.audit(by.operatorId, 'card.submitted', id, { kind: row.kind, surface: by.surface })
    this.c.chat.say({ surface: row.surface, chatRef: row.chat_ref }, result, `card-done:${id}`)
    return result
  }

  /** A Telegram button of a card: `cd:<id>:<choice>`. Answered once; strangers get silence. */
  async press(
    operator: { id: string } | undefined,
    surface: string,
    chatRef: string,
    data: string,
  ): Promise<string | undefined> {
    const [, id, pick] = /^cd:([A-Za-z0-9_-]+):(#?[\w:+.-]{1,30})$/.exec(data) ?? []
    if (!id || !pick) return undefined
    if (!operator) return undefined
    const row = this.c.store.actionCard(id)
    const field = row && CARD_KINDS[row.kind]?.fields(JSON.parse(row.params_json), this.c)[0]
    const value = pick.startsWith('#')
      ? field?.options?.find((option) => pickOf(option.value) === pick)?.value
      : pick
    // A pick that names no offered value is sent empty, so the master's proposal never stands in.
    const values = field ? { [field.name]: value ?? '' } : {}
    try {
      return await this.submit(id, { operatorId: operator.id, surface, chatRef }, values)
    } catch (error) {
      return (error as Error).message
    }
  }
}
