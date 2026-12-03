import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import { silentLogger } from '@fleetmind/core'
import { accountProfileDir, createNode, enrol, type Node } from '@fleetmind/node'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONDUCTOR_BUNDLE,
  Harness,
  NODE_BUNDLE,
  openLink,
  readyProbe,
  STUB_CLAUDE,
  sleep,
  waitFor,
} from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const TOKEN = '123456:TEST-TOKEN'
const OPERATOR = 1001
const STRANGER = 2002

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sentTo = (mock: TelegramMock, chatId: number) =>
  mock
    .callsOf('sendMessage')
    .filter((call) => Number(call.params.chat_id) === chatId)
    .map((call) => String(call.params.text))

describe('Telegram as the chat surface', () => {
  it('a non-operator gets no reply and has no effect (acceptance 9)', async () => {
    const mock = await TelegramMock.start()
    cleanups.push(() => mock.close())
    const h = await Harness.start({
      config: {
        approvals: { mode: 'chat' },
        chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } },
      },
      env: { FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN },
    })
    cleanups.push(() => h.close())
    const node = await h.addNode('alpha')
    const { conductor } = h

    // The operator pairs, and creates something that waits for an approval.
    mock.pushMessage({
      chatId: OPERATOR,
      userId: OPERATOR,
      text: `/pair ${conductor.chat.createPairingCode()}`,
    })
    await waitFor(() => sentTo(mock, OPERATOR).some((text) => text.startsWith('Paired')), 'pairing')
    mock.pushMessage({
      chatId: OPERATOR,
      userId: OPERATOR,
      text: '/policy alpha allow some-account',
    })
    const ask = await waitFor(
      () => mock.callsOf('sendMessage').find((call) => call.params.reply_markup),
      'the approval question',
    )
    await waitFor(
      () => sentTo(mock, OPERATOR).some((text) => text.startsWith('Proposal')),
      'the answer to the command',
    )
    const keyboard = ask.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }
    const approve = keyboard.inline_keyboard[0]?.[0]?.callback_data as string
    const before = {
      calls: mock.calls.filter((call) => call.method !== 'getUpdates').length,
      audit: conductor.store.auditRows({ limit: 1000 }).length,
      rows: conductor.store.db.prepare('SELECT count(*) AS n FROM chat_messages').get(),
    }

    // A stranger writes, sends commands, tries to pair, and presses a real approval button.
    for (const text of ['hello there', '/nodes', '/node add mine', '/pair guess', '/approve x']) {
      mock.pushMessage({ chatId: STRANGER, userId: STRANGER, text })
    }
    mock.pushCallback({ chatId: STRANGER, userId: STRANGER, data: approve })
    mock.pushCallback({ chatId: STRANGER, userId: STRANGER, data: 'ap:made-up:y' })
    // In a group the operator is in, the stranger is still a stranger.
    mock.pushMessage({ chatId: -500, userId: STRANGER, text: '/nodes' })
    await waitFor(() => mock.pending.length === 0, 'every update to be consumed')
    await sleep(600)

    // Nothing was sent anywhere because of them, and nothing changed.
    expect(sentTo(mock, STRANGER)).toEqual([])
    expect(sentTo(mock, -500)).toEqual([])
    expect(mock.callsOf('answerCallbackQuery')).toEqual([])
    expect(mock.calls.filter((call) => call.method !== 'getUpdates')).toHaveLength(before.calls)
    expect(conductor.store.db.prepare('SELECT count(*) AS n FROM chat_messages').get()).toEqual(
      before.rows,
    )
    expect(conductor.store.operators()).toHaveLength(1)
    expect(conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual([])
    expect(conductor.store.proposals()).toHaveLength(1)
    // The one trace: the press of a real button by someone else is in the audit log.
    const audit = conductor.store.auditRows({ limit: 1000 })
    expect(audit).toHaveLength(before.audit + 1)
    expect(audit[0]).toMatchObject({ action: 'approval.rejected', actor: 'stranger' })

    // The operator's own press of the same button works and is answered.
    mock.pushCallback({ chatId: OPERATOR, userId: OPERATOR, data: approve })
    const answered = await waitFor(() => mock.callsOf('answerCallbackQuery')[0], 'the answer')
    expect(String(answered.params.text)).toMatch(/approved/)
    expect(conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual(['some-account'])

    // A good code sent in the group pairs nobody there, not even the operator (DECISIONS 354).
    mock.pushMessage({
      chatId: -500,
      userId: OPERATOR,
      text: `/pair ${conductor.chat.createPairingCode()}`,
    })
    await waitFor(() => mock.pending.length === 0, 'the group message to be consumed')
    await sleep(300)
    expect(sentTo(mock, -500)).toEqual([])
    expect(conductor.store.operators().map((row) => row.chat_ref)).toEqual([String(OPERATOR)])
    expect(h.logs.join('\n')).not.toContain(TOKEN)
  })
})

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

describe('killing the conductor (acceptance 18e)', () => {
  it('Settings › Connections shows the bot connected and sends a test message there', async () => {
    const mock = await TelegramMock.start()
    cleanups.push(() => mock.close())
    const h = await Harness.start({
      config: { chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } } },
      env: { FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN },
    })
    cleanups.push(() => h.close())
    const { conductor } = h
    mock.pushMessage({
      chatId: OPERATOR,
      userId: OPERATOR,
      text: `/pair ${conductor.chat.createPairingCode()}`,
    })
    await waitFor(() => sentTo(mock, OPERATOR).some((text) => text.startsWith('Paired')), 'pairing')
    const operator = conductor.store.operators()[0]?.id as string
    const opened = await openLink(conductor.web.loginLink(operator))
    const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
    const read = async (path: string) =>
      (await fetch(`${conductor.web.url}${path}`, { headers: { cookie } })).text()
    const list = await read('/settings/connections')
    expect(list).toContain('Token from the environment · 1 paired chat · text replies')
    expect(list).toContain('href="/settings/connections/telegram"')
    // The links of the two sections Connections replaced still open it.
    expect(await read('/settings/surfaces')).toContain('Chat surfaces')
    const page = await read('/settings/connections/telegram')
    expect(page).toMatch(/Last update (just now|\d+ min ago)/)
    expect(page).toContain('data-setting="surfaces.telegram.topics"')
    expect(page).toContain('data-setting="surfaces.telegram.voiceReplies"')
    expect(page).toContain('data-test-message')
    // A token from the environment is changed there: no Disconnect here.
    expect(page).not.toContain('data-tg-disconnect')
    for (const text of [list, page]) expect(text).not.toContain(TOKEN)
    const csrf = /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string
    const sent = await fetch(`${conductor.web.url}/api/surfaces/test`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(await sent.json()).toEqual({ sent: 1 })
    await waitFor(
      () => sentTo(mock, OPERATOR).some((text) => text.startsWith('Test message')),
      'the test message on Telegram',
    )
  })

  it('loses no message, no reply and no thread, and re-attaches the running workers', async () => {
    const mock = await TelegramMock.start()
    const dir = mkdtempSync(join(tmpdir(), 'fleetmind-kill-'))
    const dataDir = join(dir, 'conductor')
    const port = await freePort()
    const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`
    writeFileSync(
      join(dir, 'scenario.json'),
      JSON.stringify([
        {
          match: said('long job (\\w+)'),
          do: [
            '!mcp threads_open {"title":"Long job $1","prompt":"!echo working on $1\\n!sleep 1200\\n!echo finished $1"}',
            '!echo Started $1.',
          ],
        },
      ]),
    )
    // JSON is YAML: the conductor reads this as its config file.
    writeFileSync(
      join(dir, 'config.yaml'),
      JSON.stringify({
        conductor: { listen: `127.0.0.1:${port}`, publicUrl: `http://127.0.0.1:${port}`, dataDir },
        chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 }, ackSeconds: 5 },
        master: { account: 'master-account' },
        accounts: { allowVaultToken: true },
        adapters: {
          claudeCode: { command: [...STUB_CLAUDE, '--scenario', join(dir, 'scenario.json')] },
        },
        // Its own port for the web page, so another conductor on this machine does not collide.
        web: { bind: '127.0.0.1:0' },
        log: { level: 'error' },
      }),
    )
    const env = {
      PATH: process.env.PATH ?? '',
      FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN,
      FLEETMIND_VAULT_KEY: randomBytes(32).toString('base64'),
      FLEETMIND_CONFIG: join(dir, 'config.yaml'),
      FLEETMIND_CONDUCTOR_DIRS_FILE: process.env.FLEETMIND_CONDUCTOR_DIRS_FILE ?? '',
    }
    let child: ChildProcess | undefined
    const start = async () => {
      child = spawn(process.execPath, [CONDUCTOR_BUNDLE, 'serve'], { env, stdio: 'ignore' })
      for (let attempt = 0; attempt < 100; attempt++) {
        const up = await fetch(`http://127.0.0.1:${port}/healthz`).then(
          (r) => r.ok,
          () => false,
        )
        if (up) return
        await sleep(50)
      }
      throw new Error('the conductor did not start')
    }
    const kill = async () => {
      const dying = child
      if (!dying || dying.exitCode !== null || dying.signalCode !== null) return
      await new Promise((resolve) => {
        dying.once('exit', resolve)
        dying.kill('SIGKILL')
      })
    }
    let node: Node | undefined
    cleanups.push(async () => {
      await node?.agent.stop()
      await kill()
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const cli = async (...argv: string[]) =>
      (
        await promisify(execFile)(process.execPath, [CONDUCTOR_BUNDLE, ...argv], { env })
      ).stdout.trim()

    // --- a conductor, a master, a paired operator, one node with one account -------------------
    await start()
    await cli(
      'account',
      'add',
      'master-account',
      '--provider',
      'claude-code',
      '--mode',
      'vault-token',
    )
    await cli('account', 'token', 'master-account', 'master-token-for-the-stub')
    const pairing = /\/pair (\S+)/.exec(await cli('pair'))?.[1] as string
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: `/pair ${pairing}` })
    await waitFor(() => sentTo(mock, OPERATOR).some((text) => text.startsWith('Paired')), 'pairing')

    const code = /--code (\S+)/.exec(await cli('node', 'add', 'alpha'))?.[1] as string
    const nodeDir = join(dir, 'node')
    await enrol(code, nodeDir)
    const profile = accountProfileDir(nodeDir, 'worker-account', 'claude-code')
    mkdirSync(profile, { recursive: true })
    await promisify(execFile)(
      STUB_CLAUDE[0] as string,
      [STUB_CLAUDE[1] as string, 'auth', 'login'],
      {
        env: { PATH: env.PATH, CLAUDE_CONFIG_DIR: profile },
      },
    )
    node = createNode({
      dir: nodeDir,
      probe: readyProbe(join(nodeDir, '..', 'ready-machine')),
      log: silentLogger,
      adapters: [new ClaudeCodeAdapter({ command: STUB_CLAUDE })],
      bridgeCommand: [process.execPath, NODE_BUNDLE],
      timing: { reconnectBaseMs: 30, reconnectMaxMs: 200, metricsMs: 100 },
      // Fixed numbers: on a busy machine the real free memory falls under the adapter's minimum.
      metrics: () => ({ freeMemMB: 8192, totalMemMB: 16384, load1: 0, cores: 4 }),
    })
    node.agent.start()
    await cli(
      'account',
      'add',
      'worker-account',
      '--provider',
      'claude-code',
      '--nodes',
      'alpha',
      '--max',
      '16',
    )
    await cli('policy', 'alpha', 'template', 'personal', 'worker-account')
    await cli('policy', 'alpha', 'set', 'master.maxWorkers', '16')
    await waitFor(
      () => node?.agent.state.policy?.master.maxWorkers === 16,
      'the policy on the node',
    )

    // --- the conversation, with the conductor killed twice in the middle ------------------------
    const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']
    const sending = new Set<string>()
    const noteSending = () => {
      // What was "may have been sent" at the moment of the kill: the only replies that may repeat.
      const db = new Database(join(dataDir, 'fleetmind.sqlite'))
      const rows = db
        .prepare(
          "SELECT t.body FROM chat_messages m JOIN texts t ON t.id = m.body_ref WHERE m.state = 'sending'",
        )
        .all() as { body: string }[]
      for (const row of rows) sending.add(row.body)
      db.close()
    }
    for (const [index, name] of names.entries()) {
      mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: `start long job ${name}` })
      if (index === 2) {
        // In the middle of triage: messages are stored, answers are not.
        await sleep(120)
        await kill()
        noteSending()
        await start()
      }
      if (index === 5) {
        // Right as a reply goes out: the narrow window where a send may repeat.
        await waitFor(
          () => sentTo(mock, OPERATOR).includes(`Started ${name}.`),
          `the reply for ${name}`,
          20_000,
        )
        await kill()
        noteSending()
        await start()
      }
    }

    // --- afterwards: everything stored was handled exactly once ----------------------------------
    const texts = () => sentTo(mock, OPERATOR)
    await waitFor(
      () => names.every((name) => texts().includes(`Started ${name}.`)),
      'every message to be answered',
      30_000,
    )
    await waitFor(
      () => names.every((name) => texts().some((text) => text.endsWith(`done: finished ${name}`))),
      'every thread to finish',
      30_000,
    )
    await sleep(300)
    await kill()
    const db = new Database(join(dataDir, 'fleetmind.sqlite'))
    const incoming = db
      .prepare(
        "SELECT state, thread_id FROM chat_messages WHERE direction = 'in' AND surface_msg_id IS NOT NULL",
      )
      .all() as { state: string; thread_id: string | null }[]
    const jobs = incoming.filter((row) => row.thread_id !== null)
    // No message lost and none stored twice, though Telegram delivered some of them again.
    expect(incoming).toHaveLength(names.length)
    expect(incoming.every((row) => row.state === 'triaged')).toBe(true)
    // No thread lost and none opened twice.
    const threads = db.prepare('SELECT title, state FROM threads ORDER BY seq').all() as {
      title: string
      state: string
    }[]
    expect(threads.map((thread) => thread.title).sort()).toEqual(
      names.map((name) => `Long job ${name}`).sort(),
    )
    expect(new Set(jobs.map((row) => row.thread_id)).size).toBe(names.length)
    // Running workers were re-attached to their threads: every one of them finished.
    expect(threads.every((thread) => thread.state === 'done')).toBe(true)
    const unsent = db
      .prepare(
        "SELECT count(*) AS n FROM chat_messages WHERE direction = 'out' AND state != 'sent'",
      )
      .get()
    expect(unsent).toEqual({ n: 0 })
    db.close()
    // No reply lost. None sent twice, except one that was in flight when the conductor died.
    // A reply is its text and the message it answers: every receipt has the same text.
    const replies = mock
      .callsOf('sendMessage')
      .filter((call) => Number(call.params.chat_id) === OPERATOR)
      .map((call) => {
        const to = (call.params.reply_parameters as { message_id?: number } | undefined)?.message_id
        return { key: `${to}|${call.params.text}`, text: String(call.params.text) }
      })
    for (const { key, text } of replies) {
      const count = replies.filter((reply) => reply.key === key).length
      expect(count, key).toBeLessThanOrEqual(sending.has(text) ? 2 : 1)
    }
    expect(mock.pending).toEqual([])
  }, 120_000)
})
