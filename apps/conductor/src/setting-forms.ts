import { DURATION, type DurationUnit } from './config.js'
import { r } from './replies.js'

/**
 * How each setting is offered to an operator who is not technical (PLAN 5.16, acceptance 35):
 * a control with the value's own shape, never a text field to learn a format in. The settings
 * form, the chat and Telegram all use these. `read` turns what the configuration holds into the
 * control's value and `write` turns it back into the compact form the configuration file keeps
 * (`7d`, `ttl:7d`, `home:nas`, `Name <address>`). `write` returning undefined means "remove the
 * override": the next scope, or the shipped default, applies.
 */

/** Where a picker's options come from: what exists in this install, never typed by name. */
export type Source = 'node' | 'target' | 'model' | 'effort' | 'skill' | 'service'

export type Control =
  | { kind: 'switch' }
  | { kind: 'choice'; options: readonly (string | number)[] }
  | { kind: 'stepper'; min: number; max: number }
  /** "No limit" (null) or a whole number. */
  | { kind: 'limit'; min: number; max: number }
  /** "Automatic" (null) or a number and a unit. */
  | { kind: 'size' }
  | { kind: 'duration'; units: readonly DurationUnit[] }
  /** A number and a unit, kept in the configuration as whole seconds. */
  | { kind: 'seconds'; units: readonly SecondsUnit[] }
  | { kind: 'retention'; units: readonly DurationUnit[] }
  | { kind: 'placement' }
  | { kind: 'time' }
  /** Off (null) or from and to, each HH:MM. */
  | { kind: 'hours' }
  | { kind: 'budget' }
  | { kind: 'keep' }
  | { kind: 'identity' }
  | { kind: 'backup-target' }
  /** One of what exists; null where "Use the default" is offered. */
  | { kind: 'pick'; from: Source | 'language' | 'ui-language'; inherit?: true }
  /** Several of what exists; null where "All" is offered. */
  | { kind: 'picks'; from: Source; all?: true }
  /** Free words, one chip each: the only free text, and each word is still checked. */
  | { kind: 'words' }

export interface Form {
  control: Control
  /** Technical: under "Advanced". */
  advanced?: true
}

export type SecondsUnit = 'm' | 'h' | 'd'
export const SECONDS: Record<SecondsUnit, number> = { m: 60, h: 3600, d: 86_400 }

export const LANGUAGES = ['en', 'pt-BR', 'es'] as const
export const PERCENTS = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100] as const

const f = (control: Control, advanced?: true): Form =>
  advanced ? { control, advanced } : { control }

/** One entry per key of `SETTINGS`; a test holds the two lists together. */
export const FORMS: Record<string, Form> = {
  'continuous.enabled': f({ kind: 'switch' }),
  'continuous.maxLoopWorkers': f({ kind: 'stepper', min: 1, max: 8 }),
  'continuous.reportAt': f({ kind: 'time' }),
  'continuous.budget': f({ kind: 'budget' }),
  'approvals.mode': f({ kind: 'choice', options: ['chat', 'cli', 'off'] }),
  'approvals.grantTtl': f({ kind: 'duration', units: ['m', 'h', 'd'] }),
  'artifacts.default': f({ kind: 'placement' }),
  'artifacts.retention': f({ kind: 'retention', units: ['h', 'd', 'w', 'mo', 'y'] }),
  'notifications.level': f({ kind: 'choice', options: ['blockers', 'results', 'progress', 'all'] }),
  'notifications.quietHours': f({ kind: 'hours' }),
  'limits.maxWorkers': f({ kind: 'stepper', min: 1, max: 16 }),
  'limits.minFreeMemMB': f({ kind: 'size' }, true),
  'limits.maxConcurrentPerAccount': f({ kind: 'stepper', min: 1, max: 16 }),
  'limits.usageSoftCap': f({ kind: 'limit', min: 1, max: 10_000 }, true),
  'limits.usageSoftPercent': f({ kind: 'choice', options: PERCENTS }),
  'limits.usageHardPercent': f({ kind: 'choice', options: PERCENTS }),
  'limits.usageHardCap': f({ kind: 'limit', min: 1, max: 10_000 }, true),
  'chat.defaultTarget': f({ kind: 'pick', from: 'target' }),
  'skills.enabled': f({ kind: 'picks', from: 'skill', all: true }),
  'surfaces.telegram.topics': f({ kind: 'switch' }),
  'surfaces.telegram.voiceReplies': f({ kind: 'choice', options: ['off', 'on-voice', 'always'] }),
  'voice.stt': f({ kind: 'choice', options: ['none', 'whisper-local', 'http'] }),
  'voice.tts': f({ kind: 'choice', options: ['none', 'piper-local', 'http'] }),
  'chat.language': f({ kind: 'pick', from: 'language' }),
  'output.language': f({ kind: 'pick', from: 'language' }),
  'backup.target': f({ kind: 'backup-target' }),
  'backup.schedule': f({ kind: 'time' }),
  'backup.keep': f({ kind: 'keep' }),
  'master.model': f({ kind: 'pick', from: 'model', inherit: true }),
  'master.effort': f({ kind: 'pick', from: 'effort', inherit: true }),
  'workers.model': f({ kind: 'pick', from: 'model', inherit: true }),
  'workers.effort': f({ kind: 'pick', from: 'effort', inherit: true }),
  'ui.language': f({ kind: 'pick', from: 'ui-language' }),
  'chat.ackSeconds': f({ kind: 'choice', options: [3, 5, 10] }, true),
  'chat.triageTimeoutSeconds': f({ kind: 'choice', options: [10, 20, 30, 60] }, true),
  'git.identity': f({ kind: 'identity' }),
  'attribution.omitAi': f({ kind: 'switch' }),
  'attribution.allowBranded': f({ kind: 'picks', from: 'service' }),
  'attribution.allowTerms': f({ kind: 'words' }),
  'web.linkTtlMinutes': f({ kind: 'choice', options: [5, 15, 30, 60] }),
  // Rarely, Sometimes, Often: the probability itself is not a thing a person can set.
  'voice.confirmBelow': f({ kind: 'choice', options: [0.3, 0.5, 0.7] }),
  'workers.defaultTtlSeconds': f({ kind: 'seconds', units: ['m', 'h'] }, true),
  'workers.maxTtlSeconds': f({ kind: 'seconds', units: ['h', 'd'] }, true),
}
// No prototype: a name typed in a chat or sent by the master, such as `constructor`, is not a key.
Object.setPrototypeOf(FORMS, null)

export type Amount = { amount: number; unit: DurationUnit }
export type SizeValue = { amount: number; unit: 'MB' | 'GB' } | null
export type RetentionValue = { mode: 'keep' } | ({ mode: 'after-created' | 'after-task' } & Amount)
export type PlacementValue = { mode: 'stay' } | { mode: 'home'; node: string }
export type HoursValue = { from: string; to: string } | null
export type BudgetValue = { tasksPerDay: number | null; hours: HoursValue }
export type IdentityValue = { name: string; email: string } | null

const amount = (text: string): Amount => {
  const [, n, unit] = DURATION.exec(text) ?? []
  if (!n) throw new Error(`not a duration: ${text}`)
  return { amount: Number(n), unit: unit as DurationUnit }
}
const compact = (value: Amount): string => `${value.amount}${value.unit}`

/** The control's value for what the configuration holds (a stored override or the default). */
export function read(key: string, value: unknown): unknown {
  const control = FORMS[key]?.control
  if (!control) throw new Error(`no form for ${key}`)
  switch (control.kind) {
    case 'limit':
    case 'hours':
    case 'identity':
    case 'backup-target':
      if (value === undefined || value === null) return null
      break
    case 'pick':
      if (control.inherit && (value === undefined || value === '')) return null
      break
    case 'picks':
      if (control.all && value === undefined) return null
      break
  }
  switch (control.kind) {
    case 'size':
      if (value === undefined) return null
      return (value as number) % 1024 === 0 && (value as number) > 0
        ? { amount: (value as number) / 1024, unit: 'GB' }
        : { amount: value, unit: 'MB' }
    case 'duration':
      return amount(value as string)
    case 'seconds': {
      // shortcut: a value no unit divides (90 s under minutes and hours) shows rounded; such
      // values come only from the configuration file, where they stay until this row is saved.
      const seconds = value as number
      const units = [...control.units].reverse()
      const unit =
        units.find((u) => seconds % SECONDS[u] === 0) ?? (control.units[0] as SecondsUnit)
      return { amount: Math.max(1, Math.round(seconds / SECONDS[unit])), unit }
    }
    case 'retention': {
      if (value === 'keep') return { mode: 'keep' }
      const [, how, rest] = /^(ttl:|job\+)(.+)$/.exec(value as string) ?? []
      return { mode: how === 'ttl:' ? 'after-created' : 'after-task', ...amount(rest as string) }
    }
    case 'placement':
      return value === 'stay'
        ? { mode: 'stay' }
        : { mode: 'home', node: (value as string).slice(5) }
    case 'hours': {
      const [from, to] = (value as string).split('-')
      return { from, to }
    }
    case 'budget': {
      const budget = (value ?? {}) as { tasksPerDay?: number; hours?: HoursValue }
      return { tasksPerDay: budget.tasksPerDay ?? null, hours: budget.hours ?? null }
    }
    case 'identity': {
      const [, name, email] = /^(.+) <(.+)>$/.exec(value as string) ?? []
      return { name, email }
    }
    case 'words':
      return value ?? []
    case 'picks':
      return value ?? []
    default:
      return value
  }
}

/** The compact value the configuration loader reads, for what the control holds. */
export function write(key: string, form: unknown): unknown {
  const control = FORMS[key]?.control
  if (!control) throw new Error(`no form for ${key}`)
  // shortcut: "No limit", "Off", "All" and "Use the default" remove the override, so a project
  // cannot say "no limit" under a global limit; give the schema a null when that is needed.
  if (form === null) return undefined
  switch (control.kind) {
    case 'size': {
      const size = form as Exclude<SizeValue, null>
      return size.unit === 'GB' ? size.amount * 1024 : size.amount
    }
    case 'duration':
      return compact(form as Amount)
    case 'seconds': {
      const value = form as { amount: number; unit: SecondsUnit }
      return value.amount * SECONDS[value.unit]
    }
    case 'retention': {
      const retention = form as RetentionValue
      if (retention.mode === 'keep') return 'keep'
      return `${retention.mode === 'after-created' ? 'ttl:' : 'job+'}${compact(retention)}`
    }
    case 'placement': {
      const placement = form as PlacementValue
      return placement.mode === 'stay' ? 'stay' : `home:${placement.node}`
    }
    case 'hours': {
      const hours = form as Exclude<HoursValue, null>
      return `${hours.from}-${hours.to}`
    }
    case 'budget': {
      const budget = form as BudgetValue
      const out = {
        ...(budget.tasksPerDay !== null ? { tasksPerDay: budget.tasksPerDay } : {}),
        ...(budget.hours ? { hours: budget.hours } : {}),
      }
      return Object.keys(out).length ? out : undefined
    }
    case 'identity': {
      const identity = form as Exclude<IdentityValue, null>
      return `${identity.name.trim()} <${identity.email.trim()}>`
    }
    default:
      return form
  }
}

/** Words on a button, in plain language: for one key (`key=value`), else for the value. */
const LABELS: Record<string, string> = {
  on: 'On',
  off: 'Off',
  default: 'Use the default',
  'approvals.mode=chat': 'In the chat',
  'approvals.mode=cli': "Only on the server's command line",
  'approvals.mode=off': 'Off (not recommended)',
  blockers: "Only when I'm needed",
  results: 'Results',
  progress: 'Progress',
  all: 'Everything',
  'surfaces.telegram.voiceReplies=off': 'Never',
  'on-voice': 'To voice messages',
  always: 'Always',
  none: 'Off',
  'whisper-local': 'On this server',
  'piper-local': 'On this server',
  http: 'A speech service',
  en: 'English',
  'pt-BR': 'Português (Brasil)',
  es: 'Español',
  master: 'Master',
  'voice.confirmBelow=0.3': 'Rarely',
  'voice.confirmBelow=0.5': 'Sometimes',
  'voice.confirmBelow=0.7': 'Often',
}

const label = (key: string, value: string): string => {
  const unit = /Percent$/.test(key)
    ? ' %'
    : /Seconds$/.test(key)
      ? ' s'
      : /Minutes$/.test(key)
        ? ' min'
        : ''
  return LABELS[`${key}=${value}`] ?? LABELS[value] ?? `${value.replace(/^node:/, '')}${unit}`
}

/** What exists in this install, for the pickers. */
export type Data = Partial<Record<Source, string[]>>

/**
 * The choices a chat or Telegram offers as buttons for a key, each the compact value it sets
 * and the words on the button. Empty where the control is not a single choice (a number with
 * a unit, two times, a form): those open on the web.
 */
export function buttons(key: string, data: Data = {}): { value: string; label: string }[] {
  const control = FORMS[key]?.control
  if (!control) return []
  const each = (values: readonly (string | number)[]) =>
    values.map((value) => ({ value: String(value), label: label(key, String(value)) }))
  switch (control.kind) {
    case 'switch':
      return each(['on', 'off'])
    case 'choice':
      return each(control.options)
    case 'stepper':
      // Every value the web stepper offers (16 at most: four rows of four in Telegram).
      return each(Array.from({ length: control.max - control.min + 1 }, (_, i) => control.min + i))
    case 'pick': {
      const options =
        control.from === 'language' || control.from === 'ui-language'
          ? LANGUAGES
          : (data[control.from] ?? [])
      return each([...(control.inherit ? ['default'] : []), ...options])
    }
    default:
      return []
  }
}

const UNIT_WORDS: Record<string, [string, string]> = {
  m: ['minute', 'minutes'],
  h: ['hour', 'hours'],
  d: ['day', 'days'],
  w: ['week', 'weeks'],
  mo: ['month', 'months'],
  y: ['year', 'years'],
}
const spell = (text: string): string => {
  const { amount: n, unit } = amount(text)
  const [one, many] = UNIT_WORDS[unit] ?? [unit, unit]
  return `${n} ${n === 1 ? one : many}`
}
const fromSeconds = (s: number): string =>
  s % 86_400 === 0 ? `${s / 86_400}d` : s % 3600 === 0 ? `${s / 3600}h` : `${s / 60}m`

/**
 * The usual values of a setting that is not a single choice (a number with a unit, a time, two
 * times, a placement), as buttons for the chat and Telegram, each the compact value it sets.
 * The web card shows the whole control; these are the quick picks. Empty for a form of several
 * parts (a budget, a backup target, a list), which only the web card holds.
 */
export function presets(key: string, data: Data = {}): { value: string; label: string }[] {
  const control = FORMS[key]?.control
  if (!control) return []
  const each = (values: string[], words: (value: string) => string) => [
    { value: 'default', label: LABELS.default as string },
    ...values.map((value) => ({ value, label: words(value) })),
  ]
  switch (control.kind) {
    case 'limit':
      return each(['10', '20', '50', '100'], (n) => n)
    case 'size':
      return each(['512', '1024', '2048', '4096'], (mb) =>
        Number(mb) >= 1024 ? `${Number(mb) / 1024} GB` : `${mb} MB`,
      )
    case 'duration': {
      const usual = ['15m', '1h', '4h', '1d', '7d', '30d']
      return each(
        usual.filter((value) => control.units.includes(amount(value).unit)),
        spell,
      )
    }
    case 'seconds': {
      const usual = [900, 1800, 3600, 7200, 14_400, 43_200, 86_400, 259_200]
      const fits = (s: number) =>
        control.units.includes(fromSeconds(s).replace(/\d+/, '') as SecondsUnit)
      return each(usual.filter(fits).map(String), (s) => spell(fromSeconds(Number(s))))
    }
    case 'retention':
      return each(['keep', 'ttl:7d', 'ttl:30d', 'ttl:90d', 'ttl:1y', 'job+1d', 'job+7d'], (v) =>
        v === 'keep'
          ? 'Keep forever'
          : v.startsWith('ttl:')
            ? `Delete ${spell(v.slice(4))} after it is made`
            : `Delete ${spell(v.slice(4))} after its task ends`,
      )
    case 'placement':
      return each(['stay', ...(data.node ?? []).map((node) => `home:${node}`)], (v) =>
        v === 'stay' ? 'Stay where it was made' : `Move to ${v.slice(5)}`,
      )
    case 'time':
      return each(
        ['00', '03', '06', '08', '09', '12', '18', '21'].map((h) => `${h}:00`),
        (v) => v,
      )
    case 'hours':
      return each(['22:00-07:00', '23:00-08:00', '00:00-08:00', '21:00-06:00'], (v) =>
        v.replace('-', '–'),
      )
    default:
      return []
  }
}

/** What a settings row posts: each part of its control by name, as the page reads it. */
export type Parts = Record<string, string | string[] | undefined>

/**
 * The control's value for the parts a settings row posts (names in `ui/settings.ts`). The
 * server turns them into the compact form with `write`, so the page knows no format.
 */
export function fromParts(key: string, parts: Parts): unknown {
  const control = FORMS[key]?.control
  if (!control) throw new Error(r('setting.noSetting', { key }))
  const text = (name: string): string => {
    const value = parts[name]
    const out = typeof value === 'string' ? value.trim() : ''
    if (!out) throw new Error(r('setting.fillIn'))
    return out
  }
  const whole = (name: string): number => {
    const value = text(name)
    if (!/^\d+$/.test(value)) throw new Error(r('setting.wholeNumber'))
    return Number(value)
  }
  const list = (name: string): string[] => {
    const value = parts[name]
    return (Array.isArray(value) ? value : value ? [value] : []).map((item) => item.trim())
  }
  const amount = () => ({ amount: whole('n'), unit: text('unit') })
  const hours = () => ({ from: text('from'), to: text('to') })
  switch (control.kind) {
    case 'switch':
      return parts.v === 'true'
    case 'choice': {
      const value = text('v')
      return typeof control.options[0] === 'number' ? Number(value) : value
    }
    case 'stepper':
      return whole('v')
    case 'limit':
      return parts.mode === 'none' ? null : whole('n')
    case 'size':
      return parts.mode === 'auto' ? null : amount()
    case 'duration':
    case 'seconds':
      return amount()
    case 'retention':
      return parts.mode === 'keep' ? { mode: 'keep' } : { mode: text('after'), ...amount() }
    case 'placement':
      return parts.mode === 'stay' ? { mode: 'stay' } : { mode: 'home', node: text('node') }
    case 'time':
      return text('v')
    case 'hours':
      return parts.mode === 'off' ? null : hours()
    case 'budget':
      return {
        tasksPerDay: parts.cap === 'none' ? null : whole('n'),
        hours: parts.when === 'any' ? null : hours(),
      }
    case 'keep':
      return { daily: whole('daily'), weekly: whole('weekly') }
    case 'identity':
      return parts.mode === 'node' ? null : { name: text('name'), email: text('email') }
    case 'backup-target':
      switch (parts.kind) {
        case 'path':
          return { kind: 'path', path: text('path') }
        case 's3':
          return {
            kind: 's3',
            endpoint: text('endpoint'),
            bucket: text('bucket'),
            accessKeyIdSecret: text('accessKeyIdSecret'),
            secretAccessKeySecret: text('secretAccessKeySecret'),
          }
        case 'git':
          return { kind: 'git', remote: text('remote'), branch: text('branch') }
        default:
          return null
      }
    case 'pick':
      return parts.v ? String(parts.v) : null
    case 'picks':
      return parts.all === 'true' ? null : list('list').filter(Boolean)
    case 'words':
      return list('list').filter(Boolean)
  }
}
