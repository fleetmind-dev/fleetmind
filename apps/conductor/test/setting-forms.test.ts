import { afterEach, describe, expect, it } from 'vitest'
import { Config } from '../src/config.js'
import {
  buttons,
  FORMS,
  fromParts,
  type Parts,
  presets,
  read,
  write,
} from '../src/setting-forms.js'
import { SETTINGS } from '../src/settings.js'
import { ES } from '../src/ui/messages.es.js'
import { EN } from '../src/ui/messages.js'
import { PT_BR } from '../src/ui/messages.pt-BR.js'
import { control, type PickData } from '../src/ui/setting-controls.js'
import { Harness, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const at = (object: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part], object)
const nest = (key: string, value: unknown): unknown =>
  key.split('.').reduceRight<unknown>((inner, part) => ({ [part]: inner }), value)
/** What the configuration loader makes of a value written at `key`. */
const load = (key: string, value: unknown): unknown =>
  at(Config.parse(value === undefined ? {} : nest(key, value)), key)

/** Every value each control can write, by control kind. */
function samples(key: string): unknown[] {
  const control = FORMS[key]?.control
  switch (control?.kind) {
    case 'switch':
      return [true, false]
    case 'choice':
      return [...control.options]
    case 'stepper':
      return [control.min, control.max]
    case 'limit':
      return [null, control.min, 50]
    case 'size':
      return [null, { amount: 512, unit: 'MB' }, { amount: 2, unit: 'GB' }]
    case 'duration':
      return control.units.map((unit) => ({ amount: 5, unit }))
    case 'seconds':
      return control.units.map((unit) => ({ amount: 2, unit }))
    case 'retention':
      return [
        { mode: 'keep' },
        ...control.units.flatMap((unit) => [
          { mode: 'after-created', amount: 3, unit },
          { mode: 'after-task', amount: 12, unit },
        ]),
      ]
    case 'placement':
      return [{ mode: 'stay' }, { mode: 'home', node: 'nas' }]
    case 'time':
      return ['00:00', '09:30', '23:59']
    case 'hours':
      return [null, { from: '22:00', to: '07:00' }]
    case 'budget':
      return [
        { tasksPerDay: null, hours: null },
        { tasksPerDay: 5, hours: null },
        { tasksPerDay: null, hours: { from: '09:00', to: '18:00' } },
        { tasksPerDay: 20, hours: { from: '22:00', to: '06:00' } },
      ]
    case 'keep':
      return [
        { daily: 7, weekly: 0 },
        { daily: 366, weekly: 520 },
      ]
    case 'identity':
      return [null, { name: 'Ada Example', email: 'ada@example.com' }]
    case 'backup-target':
      return [
        null,
        { kind: 'path', path: '/srv/backups' },
        { kind: 'git', remote: 'git@example.com:backups.git', branch: 'fleetmind-backups' },
      ]
    case 'pick': {
      const values = {
        target: ['master', 'node:company-pc'],
        language: ['en', 'pt-BR', 'es'],
        'ui-language': ['en', 'pt-BR', 'es'],
        model: ['example-model'],
        effort: ['high'],
        node: ['company-pc'],
        skill: ['review'],
        service: ['github'],
      }[control.from]
      return [...(control.inherit ? [null] : []), ...values]
    }
    case 'picks':
      return [...(control.all ? [null] : []), [], ['review', 'deploy']]
    case 'words':
      return [[], ['robot', 'assistant']]
    default:
      throw new Error(`no samples for ${key}`)
  }
}

/** The parts of a rendered control, read the way the page script reads them (web/app.js). */
function partsOf(markup: string): Parts {
  const out: Parts = {}
  const many = (name: string, value: string) => {
    const list = Array.isArray(out[name]) ? (out[name] as string[]) : []
    out[name] = [...list, value]
  }
  const tag = /<(div|input|select)\b([^>]*\bdata-p="([^"]+)"[^>]*)>/g
  for (let m = tag.exec(markup); m; m = tag.exec(markup)) {
    const [, kind, attrs = '', name = ''] = m
    const rest = markup.slice(m.index)
    if (kind === 'div') {
      const group = rest.slice(0, rest.indexOf('</div>'))
      out[name] = /data-v="([^"]*)" aria-checked="true"/.exec(group)?.[1] ?? ''
    } else if (kind === 'select') {
      const list = rest.slice(0, rest.indexOf('</select>'))
      out[name] = /<option value="([^"]*)" selected>/.exec(list)?.[1] ?? ''
    } else if (/type="checkbox"/.test(attrs)) {
      const checked = /\bchecked\b/.test(attrs)
      if (/data-many/.test(attrs)) {
        if (!Array.isArray(out[name])) out[name] = []
        if (checked) many(name, /value="([^"]*)"/.exec(attrs)?.[1] ?? '')
      } else {
        const on = /data-on="([^"]*)"/.exec(attrs)?.[1] ?? 'true'
        const off = /data-off="([^"]*)"/.exec(attrs)?.[1] ?? 'false'
        out[name] = checked ? on : off
      }
    } else {
      const value = /value="([^"]*)"/.exec(attrs)?.[1] ?? ''
      if (/data-many/.test(attrs)) many(name, value)
      else out[name] = value
    }
  }
  return out
}

const DATA: PickData = {
  target: [
    ['master', 'Master'],
    ['node:company-pc', 'company-pc'],
  ],
  node: ['company-pc', 'nas'],
  skill: ['review', 'deploy'],
  service: ['github'],
  model: ['example-model'],
  effort: ['high'],
  secret: ['S3_KEY', 'S3_SECRET'],
}

describe('settings with fixed choices (acceptance 35)', () => {
  it('(a) every setting has a control with its shape; free text is only a list of words', () => {
    expect(Object.keys(FORMS).sort()).toEqual(Object.keys(SETTINGS).sort())
    const words = Object.entries(FORMS).filter(([, form]) => form.control.kind === 'words')
    expect(words.map(([key]) => key)).toEqual(['attribution.allowTerms'])
    // Retention: keep forever, or delete after a number of hours, days, weeks, months or years.
    const retention = control(
      'artifacts.retention',
      load('artifacts.retention', 'ttl:30d'),
      'Files',
      DATA,
    ).value
    expect(retention).toContain('Keep forever')
    expect(retention).toContain('Delete after')
    const units = [...retention.matchAll(/<option value="([a-z]+)"/g)].map((m) => m[1])
    expect(units).toEqual(expect.arrayContaining(['h', 'd', 'w', 'mo', 'y']))
  })

  it('(b) every setting has a plain-language name in the catalogue', () => {
    const names = EN as Record<string, string>
    expect(Object.keys(FORMS).filter((key) => !names[`set.${key}`])).toEqual([])
  })

  it('(b) every setting has a one-line help in each language, never the compact form', () => {
    for (const [name, catalogue] of Object.entries({ EN, PT_BR, ES })) {
      const lines = catalogue as Record<string, string | undefined>
      const missing = Object.keys(SETTINGS).filter((key) => !lines[`help.${key}`])
      expect(missing, name).toEqual([])
      for (const key of Object.keys(SETTINGS)) {
        const help = lines[`help.${key}`] ?? ''
        expect(help.includes('\n') || /<|ttl:|home:/.test(help), `${name} ${key}`).toBe(false)
      }
    }
  })

  it('(a) each control shows the value it holds and posts it back unchanged', () => {
    for (const key of Object.keys(FORMS)) {
      const forms = [...samples(key)]
      if (FORMS[key]?.control.kind === 'backup-target')
        forms.push({
          kind: 's3',
          endpoint: 'https://storage.example.com',
          bucket: 'fleet-backups',
          accessKeyIdSecret: 'S3_KEY',
          secretAccessKeySecret: 'S3_SECRET',
        })
      for (const form of forms) {
        const stored = write(key, form)
        const markup = control(key, load(key, stored), key, DATA).value
        const posted = fromParts(key, partsOf(markup))
        expect(write(key, posted), `${key} ${JSON.stringify(form)}`).toEqual(stored)
      }
    }
  })

  it('(a) a row refuses a part that is not a whole number, in plain words', () => {
    expect(() => fromParts('limits.maxWorkers', { v: 'lots' })).toThrow('give a whole number')
    expect(() => fromParts('artifacts.retention', { mode: 'delete', n: '', unit: 'd' })).toThrow(
      'fill in every part',
    )
  })

  it('(c) every value a control writes is what the configuration loader reads, and back', () => {
    for (const key of Object.keys(FORMS)) {
      for (const form of samples(key)) {
        const written = write(key, form)
        const loaded = load(key, written)
        if (written !== undefined) expect(loaded, key).toEqual(written)
        expect(read(key, loaded), `${key} ${JSON.stringify(form)}`).toEqual(form)
      }
      // The shipped default shows in the control and writes back as itself.
      const shipped = load(key, undefined)
      expect(load(key, write(key, read(key, shipped))), key).toEqual(shipped)
    }
  })

  it('(c) the compact forms of the configuration file read into a control and write back', () => {
    const compact: [string, unknown][] = [
      ['artifacts.retention', 'keep'],
      ['artifacts.retention', 'ttl:7d'],
      ['artifacts.retention', 'ttl:90s'],
      ['artifacts.retention', 'job+1h'],
      ['artifacts.retention', 'ttl:6mo'],
      ['artifacts.retention', 'job+2y'],
      ['artifacts.default', 'stay'],
      ['artifacts.default', 'home:nas'],
      ['approvals.grantTtl', '30m'],
      ['approvals.grantTtl', '2w'],
      ['notifications.quietHours', '22:00-07:00'],
      ['git.identity', 'Ada Example <ada@example.com>'],
      ['limits.minFreeMemMB', 512],
      ['limits.minFreeMemMB', 2048],
      ['continuous.budget', { tasksPerDay: 3, hours: { from: '09:00', to: '17:00' } }],
    ]
    for (const [key, value] of compact) {
      expect(load(key, value), key).toEqual(value)
      expect(write(key, read(key, value)), key).toEqual(value)
    }
    expect(read('artifacts.retention', 'ttl:6mo')).toEqual({
      mode: 'after-created',
      amount: 6,
      unit: 'mo',
    })
    expect(read('limits.minFreeMemMB', 2048)).toEqual({ amount: 2, unit: 'GB' })
    expect(() => Config.parse({ artifacts: { retention: 'ttl:7x' } })).toThrow()
  })

  it('(c) a stored unit the row does not list stays shown and selected', () => {
    // 2w and ttl:90s are valid in the chat and the file, but weeks and seconds are not offered.
    for (const [key, stored, unit] of [
      ['approvals.grantTtl', '2w', 'w'],
      ['artifacts.retention', 'ttl:90s', 's'],
    ] as const) {
      const markup = control(key, stored, key, DATA).value
      const units = /<select name="unit"[\s\S]*?<\/select>/.exec(markup)?.[0] ?? ''
      expect(units, key).toContain(`<option value="${unit}" selected>`)
    }
  })

  it('(d) the buttons of a choice are the values of its control, in plain words', () => {
    expect(buttons('notifications.level').map((b) => b.label)).toEqual([
      "Only when I'm needed",
      'Results',
      'Progress',
      'Everything',
    ])
    expect(buttons('chat.language').map((b) => b.value)).toEqual(['en', 'pt-BR', 'es'])
    expect(buttons('limits.usageSoftPercent')).toHaveLength(11)
    expect(buttons('limits.usageSoftPercent')[6]).toEqual({ value: '80', label: '80 %' })
    // A stepper offers every value the web form does, not only the first few.
    for (const [key, form] of Object.entries(FORMS)) {
      if (form.control.kind !== 'stepper') continue
      const values = buttons(key).map((b) => Number(b.value))
      expect(values[0], key).toBe(form.control.min)
      expect(values.at(-1), key).toBe(form.control.max)
    }
    expect(buttons('master.model', { model: ['example-model'] })).toEqual([
      { value: 'default', label: 'Use the default' },
      { value: 'example-model', label: 'example-model' },
    ])
    // A number with a unit, two times or a form are not one choice: they open on the web.
    for (const key of ['artifacts.retention', 'notifications.quietHours', 'backup.target'])
      expect(buttons(key), key).toEqual([])
  })
})

describe('the same choices in Telegram (acceptance 35 d)', () => {
  let h: Harness
  let mock: TelegramMock
  afterEach(async () => {
    await h?.close()
    await mock?.close()
  })

  it('`/set <key>` offers the choices as buttons, and a press sets the value', async () => {
    mock = await TelegramMock.start()
    h = await Harness.start({
      config: { chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } } },
      env: { FLEETMIND_TELEGRAM_BOT_TOKEN: '123456:TEST-TOKEN' },
    })
    const store = h.conductor.store
    mock.pushMessage({
      chatId: 1001,
      userId: 1001,
      text: `/pair ${h.conductor.chat.createPairingCode()}`,
    })
    await waitFor(() => store.operators().length === 1, 'pairing')

    type Keyboard = { inline_keyboard: { text: string; callback_data: string }[][] }
    const card = async (key: string) => {
      mock.pushMessage({ chatId: 1001, userId: 1001, text: `/set ${key}` })
      const sent = await waitFor(
        () =>
          mock
            .callsOf('sendMessage')
            .find((call) =>
              String(call.params.text).startsWith(EN[`set.${key}` as keyof typeof EN]),
            ),
        `the ${key} card`,
      )
      return (sent.params.reply_markup as Keyboard | undefined)?.inline_keyboard
    }

    const level = (await card('notifications.level'))?.flat() ?? []
    expect(level.map((button) => button.text)).toEqual([
      "Only when I'm needed",
      'Results',
      'Progress',
      'Everything',
    ])
    const blockers = level[0]?.callback_data as string
    mock.pushCallback({ chatId: 1001, userId: 1001, data: blockers })
    await waitFor(
      () => h.conductor.settings.get('notifications.level') === 'blockers',
      'the level set from a button',
    )

    // Eleven percentages sit four to a row.
    const percent = (await card('limits.usageSoftPercent')) ?? []
    expect(percent.map((row) => row.length)).toEqual([4, 4, 3])
    const ninety = percent.flat().find((button) => button.text === '90 %')
    mock.pushCallback({ chatId: 1001, userId: 1001, data: ninety?.callback_data as string })
    await waitFor(() => h.conductor.settings.get('limits.usageSoftPercent') === 90, 'the percent')

    const language = (await card('chat.language'))?.flat() ?? []
    const portuguese = language.find((button) => button.text === 'Português (Brasil)')
    mock.pushCallback({ chatId: 1001, userId: 1001, data: portuguese?.callback_data as string })
    await waitFor(() => h.conductor.settings.get('chat.language') === 'pt-BR', 'the language')
    expect(
      store
        .auditRows({ action: 'setting.changed', limit: 10 })
        .map((row) => row.target)
        .sort(),
    ).toEqual(['chat.language', 'limits.usageSoftPercent', 'notifications.level'])

    // A value with a unit offers its usual values as buttons; any other is on the web card.
    const retention = (await card('artifacts.retention'))?.flat() ?? []
    expect(retention.map((button) => button.text)).toEqual(
      expect.arrayContaining(['Keep forever', 'Delete 30 days after it is made']),
    )
    const month = retention.find((button) => button.text === 'Delete 30 days after it is made')
    mock.pushCallback({ chatId: 1001, userId: 1001, data: month?.callback_data as string })
    await waitFor(
      () => h.conductor.settings.get('artifacts.retention') === 'ttl:30d',
      'the retention set from a button',
    )
    const quiet = (await card('notifications.quietHours'))?.flat() ?? []
    const night = quiet.find((button) => button.text === '22:00–07:00')
    mock.pushCallback({ chatId: 1001, userId: 1001, data: night?.callback_data as string })
    await waitFor(
      () => h.conductor.settings.get('notifications.quietHours') === '22:00-07:00',
      'the quiet hours set from a button',
    )

    // A long value goes by a digest of itself: a node enrolled between the card and the press,
    // sorting before the others, does not turn the press into another node.
    await h.addNode('m-long-computer-name-for-files')
    await h.addNode('z-long-computer-name-for-files')
    const placement = (await card('artifacts.default'))?.flat() ?? []
    const z = placement.find((button) => button.text === 'Move to z-long-computer-name-for-files')
    expect(z?.callback_data).toMatch(/^cd:[\w-]+:#[\w-]{16}$/)
    await h.addNode('a-long-computer-name-for-files')
    mock.pushCallback({ chatId: 1001, userId: 1001, data: z?.callback_data as string })
    await waitFor(
      () => h.conductor.settings.get('artifacts.default') === 'home:z-long-computer-name-for-files',
      'the placement set from a button',
    )
  })
})

describe('the usual values of a setting that is not a single choice (acceptance 35 d)', () => {
  it('offers buttons for every control of one value, each a value the configuration loads', () => {
    const data = { node: ['alpha'], target: ['master', 'node:alpha'], model: ['m'], effort: ['e'] }
    for (const [key, { control }] of Object.entries(FORMS)) {
      if (buttons(key, data).length > 0) continue
      const quick = presets(key, data)
      const parts = ['budget', 'keep', 'identity', 'backup-target', 'picks', 'words']
      if (parts.includes(control.kind)) {
        // A form of several parts is only on the web card.
        expect(quick, key).toEqual([])
        continue
      }
      expect(quick.length, key).toBeGreaterThan(2)
      expect(quick[0], key).toEqual({ value: 'default', label: 'Use the default' })
      for (const { value, label } of quick.slice(1)) {
        expect(label, `${key} ${value}`).not.toMatch(/^(ttl:|job\+|home:)|\d[mhdwy]$/)
        // The button's value is what the chat sends; the loader reads it, and the control
        // shows and writes back the same value.
        const loaded = load(key, /^\d+$/.test(value) ? Number(value) : value)
        expect(write(key, read(key, loaded)), `${key} ${value}`).toEqual(loaded)
      }
    }
  })
})

describe('a setting card on the web (acceptance 35 d)', () => {
  let h: Harness
  afterEach(() => h?.close())

  it('holds the settings control and saves what its parts make, with no format to type', async () => {
    h = await Harness.start()
    await h.pair()
    const operator = h.conductor.store.operators()[0]?.id as string
    const to = { surface: 'memory', chatRef: 'chat-operator', operatorId: operator }
    const by = { operatorId: operator, surface: 'web' }
    const make = (key: string) => h.conductor.cards.create('set-setting', { key }, to, 'test')

    const quiet = make('notifications.quietHours')
    expect(quiet.fields).toMatchObject([{ type: 'setting', setting: 'notifications.quietHours' }])
    const parts = { mode: 'on', from: '21:30', to: '06:45' }
    await h.conductor.cards.submit(quiet.id, by, { parts: JSON.stringify(parts) })
    expect(h.conductor.settings.get('notifications.quietHours')).toBe('21:30-06:45')

    // Any number and unit, not only the buttons' values.
    const files = make('artifacts.retention')
    await h.conductor.cards.submit(files.id, by, {
      parts: JSON.stringify({ mode: 'after', after: 'after-task', n: '11', unit: 'w' }),
    })
    expect(h.conductor.settings.get('artifacts.retention')).toBe('job+11w')
    // The next card starts from the value in force.
    expect(make('artifacts.retention').fields[0]?.current).toBe('job+11w')

    // A part that is not a whole number is refused in plain words, and the card stays open.
    const grant = make('approvals.grantTtl')
    await expect(
      h.conductor.cards.submit(grant.id, by, { parts: JSON.stringify({ n: 'two', unit: 'h' }) }),
    ).rejects.toThrow(/whole number/i)
    expect(h.conductor.cards.view(grant.id)?.state).toBe('open')

    // The page shows the control's parts, never a text field for the value.
    const { actionCard } = await import('../src/ui/chat.js')
    const html = String(
      actionCard({ c: h.conductor, operatorId: operator } as never, grant.id) ?? '',
    )
    expect(html).toContain('data-setting="approvals.grantTtl"')
    expect(html).toContain('data-p="unit"')
    expect(html).not.toMatch(/<input[^>]*name="value"/)
  })
})

describe('a setting card for one node (acceptance 35 d)', () => {
  let h: Harness
  afterEach(() => h?.close())

  it('lists the models offered, and "Use the default" removes the override', async () => {
    h = await Harness.start()
    await h.pair()
    const node = await h.addNode('alpha')
    const operator = h.conductor.store.operators()[0]?.id as string
    const to = { surface: 'memory', chatRef: 'chat-operator', operatorId: operator }
    const by = { operatorId: operator, surface: 'web' }
    const make = () =>
      h.conductor.cards.create('set-setting', { key: 'workers.model', node: 'alpha' }, to, 'test')
    const first = make()
    expect(first.title).toBe('Default model for tasks on alpha')
    const offered = first.fields[0]?.options?.map((option) => option.value)
    expect(offered?.[0]).toBe('default')
    expect(offered).toEqual(expect.arrayContaining(['fake-large', 'fake-small']))
    await h.conductor.cards.submit(first.id, by, { value: 'fake-small' })
    const where = { nodeId: node.id }
    expect(h.conductor.settings.effective('workers.model', where)).toMatchObject({
      value: 'fake-small',
      source: 'node',
    })
    await h.conductor.cards.submit(make().id, by, { value: 'default' })
    expect(h.conductor.settings.get('workers.model', where)).toBeUndefined()
  })
})
