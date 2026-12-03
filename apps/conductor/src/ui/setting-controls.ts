import { FORMS, LANGUAGES, read } from '../setting-forms.js'
import { type Html, html, ic, raw, select, toggle } from './html.js'
import { t } from './messages.js'

/**
 * The control of one setting, in the shape of its value (PLAN 5.16, acceptance 35;
 * docs/mockups-clean/settings-new-*.html). Each part a person changes carries `data-p`: the page
 * script posts the parts of a row and the server turns them into the compact configuration form
 * (`fromParts`, then `write`, in setting-forms.ts). A part shown only for some choices carries
 * `data-when="part=value"`.
 */

/** A message that may not exist: the key itself when it does not. */
const tx = (id: string, values?: Record<string, string | number>): string =>
  t(id as never, values as never)
const has = (id: string): boolean => tx(id) !== id

/** What exists in the install, for the pickers. */
export interface PickData {
  target: Array<[string, string]>
  node: string[]
  skill: string[]
  service: string[]
  model: string[]
  effort: string[]
  secret: string[]
}

export function seg(
  part: string,
  label: string,
  options: Array<[string, string]>,
  value: string,
): Html {
  return html`<div class="seg" role="radiogroup" aria-label="${label}" data-p="${part}">${options.map(([v, text]) => html`<button type="button" role="radio" data-v="${v}" aria-checked="${String(v === value)}" aria-pressed="${String(v === value)}">${text}</button>`)}</div>`
}

/** Option cards: a choice where each option needs a sentence. */
export function opts(
  part: string,
  label: string,
  options: Array<[string, string, string]>,
  value: string,
): Html {
  return html`<div class="opts" role="radiogroup" aria-label="${label}" data-p="${part}">${options.map(([v, title, sub]) => html`<button class="opt" type="button" role="radio" data-v="${v}" aria-checked="${String(v === value)}" aria-pressed="${String(v === value)}"><span class="opt__t">${title}</span>${sub ? html`<span class="opt__s">${sub}</span>` : ''}</button>`)}</div>`
}

export const num = (
  part: string,
  label: string,
  value: number | string,
  min: number,
  max: number,
): Html =>
  html`<span class="num"><button type="button" aria-label="${t('settings.less')}" data-step="-1"${Number(value) <= min ? raw(' disabled') : ''}>−</button><input type="number" inputmode="numeric" value="${String(value)}" min="${String(min)}" max="${String(max)}" aria-label="${label}" data-p="${part}"><button type="button" aria-label="${t('settings.more')}" data-step="1"${Number(value) >= max ? raw(' disabled') : ''}>+</button></span>`

const time = (part: string, label: string, value: string): Html =>
  html`<input class="input input--time" type="time" value="${value}" aria-label="${label}" data-p="${part}">`

const pick = (part: string, label: string, options: Array<[string, string]>, value: string) =>
  select(label, part, options, value, raw(`data-p="${part}"`))

const words = (text: string): Html => html`<span class="inl__t">${text}</span>`

/** Parts shown only while another part has one value. */
const when = (cond: string, shown: boolean, inner: Html): Html =>
  html`<span class="inl" data-when="${cond}"${shown ? '' : raw(' hidden')}>${inner}</span>`

const field = (label: string, inner: Html): Html =>
  html`<label class="field"><span class="field__label">${label}</span>${inner}</label>`

const input = (part: string, label: string, value: string, type = 'text'): Html =>
  html`<input class="input" type="${type}" value="${value}" aria-label="${label}" data-p="${part}" autocomplete="off" spellcheck="false">`

const UNITS: Record<string, string> = {
  m: 'settings.unit.minutes',
  h: 'settings.unit.hours',
  d: 'settings.unit.days',
  w: 'settings.unit.weeks',
  mo: 'settings.unit.months',
  y: 'settings.unit.years',
}
const unitPick = (label: string, units: readonly string[], value: string): Html =>
  pick(
    'unit',
    t('settings.unitOf', { name: label }),
    // A stored unit the row does not offer (2w set in the chat) stays shown as it is.
    (units.includes(value) ? units : [...units, value]).map((u): [string, string] => [
      u,
      tx(UNITS[u] ?? u),
    ]),
    value,
  )

/** The words for one value of a choice: `opt.<key>.<value>`, or the value with its unit. */
export function optionLabel(key: string, value: string): string {
  const id = `opt.${key}.${value}`
  if (has(id)) return tx(id)
  if (key.endsWith('Percent')) return `${value} %`
  if (key.endsWith('Seconds')) return tx('settings.seconds', { n: value })
  if (key.endsWith('Minutes')) return tx('settings.minutes', { n: value })
  return value
}

/** Choices shown as option cards (a sentence each) or a segmented control. */
const CARDS = new Set(['approvals.mode', 'notifications.level', 'voice.stt', 'voice.tts'])
const SEGMENTS = new Set(['surfaces.telegram.voiceReplies', 'voice.confirmBelow'])
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  'pt-BR': 'Português (Brasil)',
  es: 'Español',
}

/** A row whose control needs the full width (option cards, a sentence of controls). */
export function isWide(key: string): boolean {
  const kind = FORMS[key]?.control.kind
  return (
    CARDS.has(key) ||
    kind === 'identity' ||
    kind === 'backup-target' ||
    kind === 'placement' ||
    kind === 'retention' ||
    kind === 'picks' ||
    kind === 'words'
  )
}

export function control(key: string, value: unknown, label: string, data: PickData): Html {
  const form = FORMS[key]
  if (!form) return html``
  const c = form.control
  const v = read(key, value)
  switch (c.kind) {
    case 'switch':
      return toggle(label, v === true, raw('data-p="v"'))
    case 'choice': {
      const list = c.options.map(String)
      if (CARDS.has(key))
        return opts(
          'v',
          label,
          list.map((o): [string, string, string] => [
            o,
            optionLabel(key, o),
            has(`opt.${key}.${o}.s`) ? tx(`opt.${key}.${o}.s`) : '',
          ]),
          String(v),
        )
      const options = list.map((o): [string, string] => [o, optionLabel(key, o)])
      return SEGMENTS.has(key)
        ? seg('v', label, options, String(v))
        : pick('v', label, options, String(v))
    }
    case 'stepper':
      // A value from the configuration file above the usual range stays reachable.
      return num('v', label, v as number, c.min, Math.max(c.max, v as number))
    case 'limit': {
      const n = v as number | null
      return html`<span class="inl">${seg(
        'mode',
        label,
        [
          ['none', t('settings.noLimit')],
          ['set', tx(`opt.${key}.set`)],
        ],
        n === null ? 'none' : 'set',
      )}${when('mode=set', n !== null, html`${num('n', t('settings.howMany', { name: label }), n ?? 20, c.min, c.max)}${words(t('settings.tasksADay'))}`)}</span>`
    }
    case 'size': {
      const size = v as { amount: number; unit: string } | null
      return html`<span class="inl">${seg(
        'mode',
        label,
        [
          ['auto', t('settings.automatic')],
          ['set', t('settings.atLeast')],
        ],
        size ? 'set' : 'auto',
      )}${when(
        'mode=set',
        size !== null,
        html`${num('n', t('settings.howMany', { name: label }), size?.amount ?? 2, 1, 9999)}${pick(
          'unit',
          t('settings.unitOf', { name: label }),
          [
            ['MB', 'MB'],
            ['GB', 'GB'],
          ],
          size?.unit ?? 'GB',
        )}`,
      )}</span>`
    }
    case 'duration':
    case 'seconds': {
      const amount = v as { amount: number; unit: string }
      return html`<span class="inl">${num('n', label, amount.amount, 1, 999)}${unitPick(label, c.units, amount.unit)}</span>`
    }
    case 'retention': {
      const r = v as { mode: string; amount?: number; unit?: string }
      const keep = r.mode === 'keep'
      return html`<span class="inl">${seg(
        'mode',
        label,
        [
          ['keep', t('settings.keepForever')],
          ['delete', t('settings.deleteAfter')],
        ],
        keep ? 'keep' : 'delete',
      )}${when(
        'mode=delete',
        !keep,
        html`${num('n', t('settings.howMany', { name: label }), r.amount ?? 30, 1, 999)}${unitPick(label, c.units, r.unit ?? 'd')}${pick(
          'after',
          t('settings.counted', { name: label }),
          [
            ['after-created', t('settings.afterMade')],
            ['after-task', t('settings.afterTask')],
          ],
          keep ? 'after-task' : r.mode,
        )}`,
      )}</span>`
    }
    case 'placement': {
      const p = v as { mode: string; node?: string }
      const nodes = [...new Set([...data.node, ...(p.node ? [p.node] : [])])]
      return html`<div class="stack stack--sm">${opts(
        'mode',
        label,
        [
          ['stay', t('settings.placeStay'), t('settings.placeStayS')],
          ['home', t('settings.placeHome'), t('settings.placeHomeS')],
        ],
        p.mode,
      )}${when(
        'mode=home',
        p.mode === 'home',
        nodes.length
          ? pick(
              'node',
              t('settings.whichComputer'),
              nodes.map((n): [string, string] => [n, n]),
              p.node ?? nodes[0] ?? '',
            )
          : words(t('settings.noComputers')),
      )}</div>`
    }
    case 'time':
      return time('v', label, v as string)
    case 'hours': {
      const h = v as { from: string; to: string } | null
      return html`<span class="inl">${toggle(label, h !== null, raw('data-p="mode" data-on="on" data-off="off"'))}${when('mode=on', h !== null, html`${words(t('settings.from'))}${time('from', t('settings.fromOf', { name: label }), h?.from ?? '22:00')}${words(t('settings.to'))}${time('to', t('settings.toOf', { name: label }), h?.to ?? '07:00')}`)}</span>`
    }
    case 'budget': {
      const b = v as { tasksPerDay: number | null; hours: { from: string; to: string } | null }
      return html`<div class="stack stack--sm"><span class="inl">${words(t('settings.budgetTasks'))}${seg(
        'cap',
        t('settings.budgetTasks'),
        [
          ['none', t('settings.noLimit')],
          ['set', t('settings.atMost')],
        ],
        b.tasksPerDay === null ? 'none' : 'set',
      )}${when('cap=set', b.tasksPerDay !== null, html`${num('n', t('settings.budgetTasks'), b.tasksPerDay ?? 20, 1, 9999)}${words(t('settings.tasksADay'))}`)}</span><span class="inl">${words(t('settings.budgetHours'))}${seg(
        'when',
        t('settings.budgetHours'),
        [
          ['any', t('settings.anyTime')],
          ['between', t('settings.onlyBetween')],
        ],
        b.hours ? 'between' : 'any',
      )}${when('when=between', b.hours !== null, html`${time('from', t('settings.fromOf', { name: t('settings.budgetHours') }), b.hours?.from ?? '09:00')}${words(t('settings.and'))}${time('to', t('settings.toOf', { name: t('settings.budgetHours') }), b.hours?.to ?? '18:00')}`)}</span></div>`
    }
    case 'keep': {
      const k = v as { daily: number; weekly: number }
      return html`<span class="inl">${num('daily', t('settings.dailyCopies'), k.daily, 1, 366)}${words(t('settings.daily'))}${num('weekly', t('settings.weeklyCopies'), k.weekly, 0, 520)}${words(t('settings.weekly'))}</span>`
    }
    case 'identity': {
      const id = v as { name: string; email: string } | null
      return html`<div class="stack stack--sm"><span class="inl">${seg(
        'mode',
        label,
        [
          ['node', t('settings.identityNode')],
          ['set', t('settings.identitySet')],
        ],
        id ? 'set' : 'node',
      )}</span><span class="pickrow" data-when="mode=set"${id ? '' : raw(' hidden')}>${field(t('settings.name'), input('name', t('settings.name'), id?.name ?? ''))}${field(t('settings.email'), input('email', t('settings.email'), id?.email ?? '', 'email'))}</span></div>`
    }
    case 'backup-target': {
      const target = (v ?? { kind: 'off' }) as Record<string, string>
      const kind = target.kind ?? 'off'
      const secret = (part: string, name: string) =>
        field(
          name,
          data.secret.length
            ? pick(
                part,
                name,
                [...new Set([...(target[part] ? [target[part]] : []), ...data.secret])].map(
                  (s): [string, string] => [s, s],
                ),
                target[part] ?? data.secret[0] ?? '',
              )
            : html`<span class="small muted">${t('settings.noSecrets')}</span>`,
        )
      const sub = (k: string, inner: Html) =>
        html`<div class="sub" data-when="kind=${k}"${kind === k ? '' : raw(' hidden')}>${inner}</div>`
      return html`${opts(
        'kind',
        label,
        (['off', 'path', 's3', 'git'] as const).map((k): [string, string, string] => [
          k,
          t(`settings.backup.${k}`),
          t(`settings.backup.${k}.s`),
        ]),
        kind,
      )}${sub('path', field(t('settings.backup.folder'), input('path', t('settings.backup.folder'), target.path ?? '')))}${sub(
        's3',
        html`${field(t('settings.backup.endpoint'), input('endpoint', t('settings.backup.endpoint'), target.endpoint ?? '', 'url'))}${field(t('settings.backup.bucket'), input('bucket', t('settings.backup.bucket'), target.bucket ?? ''))}${secret('accessKeyIdSecret', t('settings.backup.accessKey'))}${secret('secretAccessKeySecret', t('settings.backup.secretKey'))}`,
      )}${sub(
        'git',
        html`${field(t('settings.backup.remote'), input('remote', t('settings.backup.remote'), target.remote ?? ''))}${field(t('settings.backup.branch'), input('branch', t('settings.backup.branch'), target.branch ?? 'fleetmind-backups'))}`,
      )}`
    }
    case 'pick': {
      const current = (v ?? '') as string
      const options: Array<[string, string]> =
        c.from === 'language' || c.from === 'ui-language'
          ? LANGUAGES.map((l): [string, string] => [l, LANGUAGE_NAMES[l] ?? l])
          : c.from === 'target'
            ? data.target
            : (data[c.from as 'node' | 'model' | 'effort' | 'skill' | 'service'] ?? []).map(
                (o): [string, string] => [o, o],
              )
      const list = c.inherit
        ? [['', t('settings.useDefault')] as [string, string], ...options]
        : options
      if (current && !list.some(([o]) => o === current)) list.push([current, current])
      return pick('v', label, list, current)
    }
    case 'picks': {
      const chosen = v as string[] | null
      const all = chosen === null
      const names = [
        ...new Set([...data[c.from as 'skill' | 'service' | 'node'], ...(chosen ?? [])]),
      ]
      const boxes = names.length
        ? names.map(
            (name) =>
              html`<label class="check"><input type="checkbox" value="${name}" data-p="list" data-many${!all && chosen?.includes(name) ? raw(' checked') : ''}> ${name}</label>`,
          )
        : html`<span class="small muted">${t(`settings.none.${c.from}` as never)}</span>`
      return html`<div class="stack stack--sm">${c.all ? html`<label class="check"><input type="checkbox" data-p="all" data-on="true" data-off="false"${all ? raw(' checked') : ''}> ${t(`settings.all.${c.from}` as never)}</label>` : ''}<span class="inl" data-when="all=false"${all ? raw(' hidden') : ''}>${boxes}</span></div>`
    }
    case 'words': {
      const list = v as string[]
      return html`<div class="stack stack--sm"><span class="chips" data-words>${list.map((word) => wordChip(word))}</span><span class="inl"><input class="input input--md" aria-label="${t('settings.addWordOf', { name: label })}" data-word-in autocomplete="off" spellcheck="false">${html`<button class="btn btn--quiet" type="button" data-word-add>${ic('plus', 'ic--sm')}${t('settings.addWord')}</button>`}</span></div>`
    }
  }
}

/** One word of a word list, with its remove button; the page script makes the same markup. */
export const wordChip = (word: string): Html =>
  html`<span class="chip">${word}<input type="hidden" value="${word}" data-p="list" data-many><button class="chip__x" type="button" aria-label="${t('settings.removeWord', { word })}" data-word-del>${ic('x', 'ic--sm')}</button></span>`
