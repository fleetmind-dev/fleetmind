import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { words } from '../src/commands.js'
import { CONDUCTOR_BUNDLE, Harness, sleep, type TestNode, waitFor } from './harness.js'

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    ...options,
    config: { accounts: { allowVaultToken: true }, approvals: { mode: 'chat' }, ...options.config },
  })
  node = await h.addNode('alpha')
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

const cli = async (...argv: string[]) => {
  const env = { ...process.env, FLEETMIND_CONDUCTOR_DATA_DIR: join(h.dir, 'conductor') }
  const run = promisify(execFile)(process.execPath, [CONDUCTOR_BUNDLE, ...argv], { env })
  return run.then(
    (done) => ({ code: 0, out: done.stdout.trim() }),
    (error: { code: number; stdout: string; stderr: string }) => ({
      code: error.code,
      out: `${error.stdout}${error.stderr}`.trim(),
    }),
  )
}

describe('command line parsing', () => {
  it('keeps quoted text together', () => {
    expect(words(`run --node "my node" 'single quoted' plain "with \\"escapes\\""`)).toEqual([
      'run',
      '--node',
      'my node',
      'single quoted',
      'plain',
      'with "escapes"',
    ])
  })
})

describe('commands in chat', () => {
  it('set up a node and an account, change policy with approval, and run a job', async () => {
    await start()
    expect(await command('/help')).toContain('node add <label>')
    expect(await command('/nodes')).toMatch(
      /^alpha: online, \d+ MB free.*accounts: none \(deny-all\)$/,
    )
    expect(await command('/status')).toContain('master: off (account not configured')

    const added = await command('/node_add laptop')
    expect(added).toMatch(
      /curl -fsSL http:\/\/127\.0\.0\.1:\d+\/install\.sh \| sh -s -- --code fm1\./,
    )
    expect(await command('/node add alpha')).toBe('Error: a node named alpha already exists')

    expect(await command('/account add personal-account --provider fake --nodes alpha')).toContain(
      'fleetmind-node login personal-account',
    )
    expect(await command('/accounts')).toContain(
      'personal-account: fake, node-login, ok, nodes: alpha',
    )

    // A policy change typed in chat is still a proposal with its risks and an approval.
    const proposed = await command('/policy alpha template personal personal-account')
    expect(proposed).toMatch(
      /^Proposal prop_\w+ created\. Read what it allows and approve it with the buttons\.$/,
    )
    const ask = await h.heard(/Policy change for node alpha/)
    expect(ask.text).toContain('workers under personal-account will be able to run on alpha')
    expect(h.conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual([])
    expect(await h.surface.press(ask.buttons?.[0]?.data as string)).toMatch(/approved/)

    // A second change, approved by id instead of a button.
    const second = await command('/policy alpha set master.adapters ["fake"]')
    const id = /prop_\w+/.exec(second)?.[0] as string
    expect(await command('/proposals')).toContain('allows the fake adapter on alpha')
    expect(await command(`/approve ${id}`)).toMatch(/approved; the node has its new policy/)
    expect(await command('/proposals')).toBe('No proposal is waiting.')
    await waitFor(() => node.agent.state.policy?.master.adapters.includes('fake'), 'the policy')
    expect(await command('/policy alpha')).toContain('"allowedAccounts": [\n    "personal-account"')

    // The deterministic way to run something, with no master at all.
    h.login(node, 'personal-account', 'fake')
    expect(await command('/run --account personal-account !echo hello from run')).toBe('t1 running')
    await h.heard(/\[t1\] done: hello from run/)
    expect(await command('/threads')).toBe('t1 done: !echo hello from run (hello from run)')
    expect(await command('/logs t1')).toMatch(/text: hello from run/)
    expect(await command('/workers')).toBe('No worker is running.')
    expect(await command('/audit verify')).toMatch(/intact: \d+ entries/)
    expect(await command('/audit thread 5')).toContain('thread.opened')
    expect(await command('/frobnicate')).toBe(
      'Unknown command "frobnicate". Send help for the list.',
    )
    // Telegram's Start button in a paired chat, bare or from a pairing link opened again.
    expect(await command('/start')).toMatch(/^Commands/)
    expect(await command('/start@SomeBot spent-code')).toMatch(/^Commands/)
  })

  it('refuses policy by chat when approvals are decided on the host', async () => {
    await start({ config: { approvals: { mode: 'cli' } } })
    const proposed = await command('/policy alpha allow some-account')
    const id = /prop_\w+/.exec(proposed)?.[0] as string
    expect(proposed).toContain(`Approve it on the conductor host: fleetmind approve ${id}`)
    expect(h.surface.sent.some((message) => message.approvalId)).toBe(false)
    expect(await command(`/approve ${id}`)).toBe(
      'Approvals in chat are off on this install. Decide on the conductor host.',
    )
    expect(h.conductor.policies.active(node.id)?.version).toBe(1)
    // On the host it is one command.
    const done = await cli('approve', id)
    expect(done).toMatchObject({ code: 0, out: expect.stringMatching(/approved/) })
    expect(h.conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual(['some-account'])
  })

  it('takes a pasted token out of the chat and never stores it', async () => {
    await start()
    const token = 'pasted-token-canary-3c9e'
    const secret = 'pasted-secret-canary-77b1'
    await command('/account add personal-account --provider fake --mode vault-token --nodes alpha')
    const tokenMessage = await h.surface.say(`/account token personal-account ${token}`)
    await h.heard(/Token of personal-account stored encrypted/)
    const secretMessage = await h.surface.say(`/secret_set DEPLOY_KEY ${secret}`)
    await h.heard(/Secret DEPLOY_KEY stored encrypted/)
    // A sign-in code pasted for a node is a credential for a while too.
    const code = 'pasted-code-canary-5d2a'
    const codeMessage = await h.surface.say(`/account code personal-account --node alpha ${code}`)
    await h.heard(/waiting for a code/)

    // Removed from the chat where the surface can, and stored without the value.
    expect(h.surface.deleted).toEqual([tokenMessage, secretMessage, codeMessage])
    expect(h.conductor.vault.hasCredential('personal-account')).toBe(true)
    expect(await h.conductor.vault.secrets.get('DEPLOY_KEY')).toBe(secret)
    const stored = h.conductor.store.db.prepare('SELECT body FROM texts').all() as {
      body: string
    }[]
    expect(stored.map((row) => row.body)).toContain('/account token personal-account [removed]')
    // Every form the command parser accepts is recognised, not only the usual spelling.
    const { commands } = h.conductor
    for (const line of [
      '/account@ExampleBot token personal-account x',
      'account  token personal-account x',
      '/Account_Rotate@ExampleBot personal-account x',
      '"account" code personal-account x',
      '/secret_set@ExampleBot KEY x',
    ]) {
      expect(commands.isSensitive(line), line).toBe(true)
    }
    expect(commands.isSensitive('/account list')).toBe(false)
    expect(commands.isSensitive('/accounts token')).toBe(false)
    expect(stored.map((row) => row.body).join('\n')).not.toContain(code)
    const dataDir = join(h.dir, 'conductor')
    h.conductor.store.db.pragma('wal_checkpoint(TRUNCATE)')
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const name = entry.name
      const bytes = readFileSync(join(dataDir, name))
      expect(bytes.includes(token) || bytes.includes(secret), `${name} holds a pasted value`).toBe(
        false,
      )
    }
    expect(JSON.stringify(h.surface.sent)).not.toContain(token)
    expect(h.logs.join('\n')).not.toContain(token)
    expect(await command('/secret list')).toBe('DEPLOY_KEY')
    expect(await command('/account revoke personal-account')).toContain(
      'Revoke the token at the provider',
    )
    expect(h.conductor.vault.hasCredential('personal-account')).toBe(false)
  })

  it('saves a profile and applies it as a shorthand that grants nothing by itself', async () => {
    await start()
    await h.allow(node, 'personal-account')
    expect(await command('/profile add quick --account personal-account --nodes alpha')).toContain(
      'run --profile quick',
    )
    expect(await command('/profile list')).toBe(
      'quick: account personal-account, tier strict, nodes alpha',
    )
    expect(await command('/run --profile quick !whoami')).toBe('t1 running')
    await h.heard(/\[t1\] done: login:personal-account/)
    // A profile asking for more than the node policy allows is refused like any request.
    await command('/profile add wide --account personal-account --tier edit')
    expect(await command('/run --profile wide !whoami')).toMatch(
      /^t2 failed: .*tier edit is above strict/,
    )
    // Its nodes narrow placement, a named node included, and its capabilities reach the scope.
    const beta = await h.addNode('beta')
    await h.allow(beta, 'personal-account')
    expect(await command('/run --profile quick --node beta !whoami')).toMatch(
      /^t3 failed: .*the profile allows only the nodes alpha/,
    )
    expect(await command('/profile add ghost --account personal-account --nodes nowhere')).toBe(
      'Error: there is no node named nowhere',
    )
    await command('/profile add roots --account personal-account --nodes beta --fs /srv/other')
    expect(await command('/run --profile roots !whoami')).toMatch(
      /^t4 failed: .*path \/srv\/other is outside the roots of beta/,
    )
    expect(await command('/profile rm quick')).toBe('Profile quick deleted.')
    expect(await command('/run --profile quick x')).toBe('Error: there is no profile named quick')
  })
})

describe('follow-ups go to their thread (acceptance 18c)', () => {
  it('a reply to a thread message reaches that thread without the master', async () => {
    await start()
    await h.allow(node, 'personal-account')
    const started = await h.surface.say('/run !input')
    const running = await waitFor(
      () => h.surface.sent.find((m) => m.replyTo === started),
      'the answer',
    )
    expect(running.text).toBe('t1 running')
    await waitFor(() => node.supervisor.size === 1, 'the worker')

    // The operator answers the thread's message. No master is configured at all.
    const follow = await h.surface.say('use the green one', { replyTo: running.messageId })
    const routed = await waitFor(
      () => h.surface.sent.find((m) => m.replyTo === follow),
      'the routing',
    )
    expect(routed.text).toBe('Sent to t1.')
    await h.heard(/\[t1\] done: input: use the green one/)
    const row = h.conductor.store.db
      .prepare("SELECT state, thread_id FROM chat_messages WHERE state = 'routed'")
      .get()
    expect(row).toMatchObject({ state: 'routed', thread_id: h.conductor.store.threadBySeq(1)?.id })
    // A reply to a thread that has ended is an ordinary message again.
    await h.surface.say('one more thing', { replyTo: running.messageId })
    await h.heard(/No master is configured/)
  })

  it('"stop that" in reply to a thread stops only that thread, without the master', async () => {
    await start()
    await h.allow(node, 'personal-account', { account: { maxConcurrent: 2 } })
    const first = await h.surface.say('/run !sleep 60000')
    const t1 = await waitFor(() => h.surface.sent.find((m) => m.replyTo === first), 't1')
    expect(t1.text).toBe('t1 running')
    expect(await command('/run !sleep 60000')).toBe('t2 running')
    await waitFor(() => node.supervisor.size === 2, 'two workers')

    const stop = await h.surface.say('Stop that.', { replyTo: t1.messageId })
    const answer = await waitFor(() => h.surface.sent.find((m) => m.replyTo === stop), 'the stop')
    expect(answer.text).toBe('Stopped t1.')
    await waitFor(() => node.supervisor.size === 1, 'one worker left')
    expect(await command('/threads')).toMatch(/t2 running.*\nt1 stopped/s)
    expect(h.conductor.store.auditRows({ action: 'thread.routed' })).toEqual([])
    expect(await command('/stop t2 now')).toBe('Stopped t2.')
  })

  it('a message in a thread topic reaches that thread, and its reports go to the topic', async () => {
    h = await Harness.start()
    h.surface.topics = true
    node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    await h.pair()
    await h.surface.say('/run !input')
    await waitFor(() => h.conductor.store.threadBySeq(1)?.chat_topic_ref, 'the topic')
    expect(h.surface.opened).toEqual(['t1 !input'])
    await waitFor(() => node.supervisor.size === 1, 'the worker')

    await h.surface.say('pick the second option', { topicRef: 'topic-1' })
    const done = await h.heard(/\[t1\] done: input: pick the second option/)
    expect(done.topicRef).toBe('topic-1')

    // surfaces.telegram.topics off (PLAN 5.16): the next thread stays in the main chat.
    expect(await command('/set surfaces.telegram.topics off')).toMatch(/surfaces.telegram.topics/)
    await h.surface.say('/run !echo flat')
    await h.heard(/\[t2\] done/)
    expect(h.surface.opened).toEqual(['t1 !input'])
    expect(h.conductor.store.threadBySeq(2)?.chat_topic_ref).toBeNull()
  })

  it('/stop <thread> and the other commands work with the master down', async () => {
    await start({ master: [], masterTiming: { heartbeatTimeoutMs: 60_000 } })
    await h.allow(node, 'personal-account', { account: { maxConcurrent: 4 } })
    await waitFor(() => h.conductor.master.available, 'the master')
    // The master is frozen: nothing that needs it can happen.
    process.kill(h.conductor.master.pid as number, 'SIGSTOP')
    try {
      expect(await command('/run !sleep 60000')).toBe('t1 running')
      expect(await command('/run !sleep 60000')).toBe('t2 running')
      await waitFor(() => node.supervisor.size === 2, 'two workers')
      expect(await command('/stop t1 now')).toBe('Stopped t1.')
      await waitFor(() => node.supervisor.size === 1, 'one worker left')
      expect(await command('/threads')).toMatch(/t2 running.*\nt1 stopped/s)
      expect(await command('/stop t1')).toBe('t1 is already stopped.')
      expect(await command('/stop t9')).toBe('Error: there is no thread or worker t9')
      expect(await command('/nodes')).toContain('alpha: online')
      // Pausing and resuming a node needs no master either (acceptance 22d), audited with who asked.
      expect(await command('/node_pause alpha')).toMatch(/alpha is paused/)
      expect(await command('/node_resume alpha')).toBe('alpha takes work again.')
      // A chat command holds no hyphen: underscores after the first stand for them.
      expect(await command('/node_full_control alpha')).toMatch(/^Error: Usage: node full-control/)
      // A value keeps an `=` of its own.
      await command(
        '/connection add pad --kind mcp-stdio --service pad --command "node pad.js" --env PAD_URL=https://example.com/a?b=c',
      )
      expect(await command('/connection show pad')).toContain(
        '"PAD_URL": "https://example.com/a?b=c"',
      )
      // A secret's value is all of it, even a part that looks like a flag.
      await command('/secret set PAD_KEY ab --cd ef')
      expect(await h.conductor.vault.secrets.get('PAD_KEY')).toBe('ab --cd ef')
      const operator = h.conductor.store.operators()[0]?.id
      for (const action of ['node.paused', 'node.resumed']) {
        expect(h.conductor.store.auditRows({ action, limit: 1 })[0]?.actor).toBe(operator)
      }
      // A plain message waits for the master, but is acknowledged all the same.
      await h.surface.say('are you there?')
      await h.heard(/^Received\. Working on it\.$/)
      expect(await command('/stop t2')).toBe('Stopped t2.')
    } finally {
      process.kill(h.conductor.master.pid as number, 'SIGCONT')
    }
  })
})

describe('the CLI on the conductor host', () => {
  it('sends commands to the running conductor and applies policy at once', async () => {
    await start()
    expect((await cli('nodes')).out).toContain('alpha: online')
    const added = await cli('node', 'add', 'gamma')
    expect(added.out).toContain('--code fm1.')
    expect(
      (await cli('account', 'add', 'personal-account', '--provider', 'fake', '--nodes', 'alpha'))
        .code,
    ).toBe(0)

    // The host is the operator: no proposal, the risks are printed.
    const policy = await cli('policy', 'alpha', 'allow', 'personal-account')
    expect(policy.out).toContain('Policy of alpha updated.')
    expect(policy.out).toContain('- workers under personal-account will be able to run on alpha')
    expect(h.conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual([
      'personal-account',
    ])
    expect((await cli('policy', 'alpha', 'set', 'master.maxWorkers', '3')).out).toContain(
      'raises workers on alpha to 3',
    )

    const pair = await cli('pair')
    expect(pair.out).toMatch(/\/pair \S+/)
    expect(await command('/pair')).toBe('Error: pairing codes are created on the conductor host')
    expect(await cli('frobnicate')).toMatchObject({
      code: 1,
      out: expect.stringMatching(/Unknown command/),
    })
    expect((await cli('audit', 'policy', '3')).out).toContain('cli policy.set')
    await sleep(10)
  })

  it('says so when the conductor is not running', async () => {
    await start()
    const dataDir = join(h.dir, 'nowhere')
    const run = promisify(execFile)(process.execPath, [CONDUCTOR_BUNDLE, 'nodes'], {
      env: { ...process.env, FLEETMIND_CONDUCTOR_DATA_DIR: dataDir },
    })
    await expect(run).rejects.toMatchObject({
      stderr: expect.stringMatching(/the conductor is not running/),
    })
  })

  it('prints the usage on --help and does not start a conductor or a restore', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fm-help-'))
    for (const command of ['serve', 'restore', 'transfer-receive']) {
      const run = await promisify(execFile)(
        process.execPath,
        [CONDUCTOR_BUNDLE, command, '--help'],
        {
          cwd,
          env: { ...process.env, FLEETMIND_CONDUCTOR_DATA_DIR: join(cwd, 'data') },
          timeout: 10_000,
        },
      )
      expect(run.stdout).toContain('Usage:')
    }
    expect(readdirSync(cwd)).toEqual([])
    rmSync(cwd, { recursive: true })
  })

  it('prints no deprecation warning from a bundled dependency', async () => {
    const run = await promisify(execFile)(process.execPath, [CONDUCTOR_BUNDLE, 'setup', '--help'])
    expect(run.stderr).not.toMatch(/DeprecationWarning/)
  })
})
