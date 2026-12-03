import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import {
  checkReadiness,
  fixPlan,
  fixReadiness,
  hostProbe,
  type Probe,
  setAllowSleep,
  setBrowserToken,
  stepLine,
} from '@fleetmind/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NEEDS_GAP_MS } from '../src/readiness.js'
import { Harness, openLink, readyProbe, type TestNode, waitFor } from './harness.js'

/** Acceptance 36: machine readiness (PLAN 5.29). */

/** Signs in to the web UI through the chat's `/web` link. */
async function webSession(h: Harness) {
  const id = await h.surface.say('/web')
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    'the sign-in link',
  )
  const opened = await openLink(/(http:\/\/\S+)/.exec(reply.text)?.[1] as string)
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const url = (path: string) => `${h.conductor.web.url}${path}`
  const settings = (await (await fetch(url('/api/settings'), { headers: { cookie } })).json()) as {
    csrf: string
  }
  return { url, cookie, settings }
}

const SCRIPT = fileURLToPath(new URL('../../../scripts/install-node.sh', import.meta.url))
const CLI = { via: 'cli' as const, actor: 'cli' }
let h: Harness | undefined
const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await h?.close()
  h = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetmind-ready-'))
  dirs.push(dir)
  return dir
}

/** A machine where nothing is set up yet: every check answers "not done". */
function bareMachine(system: Probe['system'], root = false): Probe & { ran: string[][] } {
  const dir = tempDir()
  const ran: string[][] = []
  return {
    system,
    root,
    user: 'operator',
    home: dir,
    dir,
    distro: 'Ubuntu',
    ran,
    exists: () => true,
    async run(argv) {
      ran.push(argv)
      const line = argv.join(' ')
      if (line.startsWith('loginctl show-user')) return { status: 0, stdout: 'no\n' }
      if (line.startsWith('systemctl is-enabled'))
        return { status: 0, stdout: 'enabled\n'.repeat(4) }
      if (line === 'pmset -g') return { status: 0, stdout: ' sleep 10\n SleepDisabled\t\t0\n' }
      if (line.startsWith('powercfg.exe /query')) {
        return {
          status: 0,
          stdout:
            'Current AC Power Setting Index: 0x00000708\nCurrent DC Power Setting Index: 0x00000384\n',
        }
      }
      if (line.startsWith('schtasks.exe /Query')) return { status: 1, stdout: '' }
      if (line === 'sudo -n true') return { status: 1, stdout: '' }
      return { status: 0, stdout: '' }
    },
  }
}

const commands = async (probe: Probe) =>
  (await fixPlan(probe, await checkReadiness(probe))).map(
    (step) => (step.root ? 'sudo ' : '') + step.argv.join(' '),
  )

const states = async (probe: Probe) =>
  Object.fromEntries(
    (await checkReadiness(probe)).map((item) => [item.id, [item.state, item.human]]),
  )

describe('machine readiness (acceptance 36)', () => {
  it('(a) reads each system and plans exactly the commands of PLAN 5.29, none when ready', async () => {
    const linux = bareMachine('linux')
    expect(await states(linux)).toEqual({
      boot: ['missing', true],
      awake: ['missing', true],
      browser: ['missing', true],
    })
    expect(await commands(linux)).toEqual([
      'sudo loginctl enable-linger operator',
      'sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target',
      expect.stringMatching(
        /^sudo sh -c mkdir -p \/etc\/systemd\/logind\.conf\.d && printf '\[Login\]\\nHandleLidSwitch=ignore\\n.*' > \/etc\/systemd\/logind\.conf\.d\/fleetmind-awake\.conf$/,
      ),
    ])

    const mac = bareMachine('darwin')
    expect((await states(mac)).boot).toEqual(['ok', false])
    expect((await states(mac)).awake).toEqual(['missing', true])
    expect(await commands(mac)).toEqual(['sudo pmset -a sleep 0 disablesleep 1'])

    // WSL: Windows' own power plan and a logon task, neither needs sudo.
    const wsl = bareMachine('wsl')
    expect((await states(wsl)).awake).toEqual(['missing', false])
    expect(await commands(wsl)).toEqual([
      'sudo loginctl enable-linger operator',
      'schtasks.exe /Create /F /SC ONLOGON /TN FleetmindNode /TR wsl.exe -d Ubuntu --exec sleep infinity',
      'powercfg.exe /change standby-timeout-ac 0',
      'powercfg.exe /change standby-timeout-dc 0',
      'powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0',
      'powercfg.exe /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0',
      'powercfg.exe /setactive SCHEME_CURRENT',
    ])

    // --allow-sleep leaves sleep alone; a ready machine plans nothing.
    setAllowSleep(linux.dir, true)
    expect(await commands(linux)).toEqual(['sudo loginctl enable-linger operator'])
    setAllowSleep(linux.dir, false)

    // What `ready --dry-run` prints pastes into a shell as the very same arguments.
    for (const probe of [linux, wsl]) {
      for (const step of await fixPlan(probe, await checkReadiness(probe))) {
        const words = spawnSync('sh', ['-c', `printf '%s\\0' ${stepLine(step, probe)}`], {
          encoding: 'utf8',
        }).stdout.split('\0')
        expect(words.slice(0, -1)).toEqual([...(step.root ? ['sudo'] : []), ...step.argv])
      }
    }
    // An installed unit turned off with `systemctl disable` does not start at boot; the node
    // turns it on again itself (its own unit, so no sudo).
    const off = readyProbe(tempDir())
    const offRun = off.run
    off.run = async (argv) =>
      argv.join(' ') === 'systemctl --user is-enabled fleetmind-node.service'
        ? { status: 1, stdout: 'disabled\n' }
        : offRun(argv)
    expect((await states(off)).boot).toEqual(['missing', false])
    expect(await commands(off)).toEqual(['systemctl --user enable fleetmind-node.service'])

    const ready = readyProbe(tempDir())
    expect(Object.values(await states(ready))).toEqual([
      ['ok', false],
      ['ok', false],
      ['ok', false],
    ])
    expect(await commands(ready)).toEqual([])
    // The browser token is the one item only a person can give.
    setBrowserToken(ready.dir, undefined)
    expect((await states(ready)).browser).toEqual(['missing', true])
    expect(() => setBrowserToken(ready.dir, 'no spaces allowed')).toThrow(/token/)
  })

  it('(a) a ready Mac and a ready WSL plan nothing; a Mac without its agent asks for the installer', async () => {
    const ready = (system: Probe['system']): Probe => {
      const p = bareMachine(system)
      setBrowserToken(p.dir, 'test-browser-token')
      const bare = p.run
      p.run = async (argv) => {
        const line = argv.join(' ')
        if (line.startsWith('loginctl show-user')) return { status: 0, stdout: 'yes\n' }
        if (line === 'pmset -g') return { status: 0, stdout: ' sleep 0\n SleepDisabled\t\t1\n' }
        if (line.startsWith('powercfg.exe /query')) {
          return {
            status: 0,
            stdout:
              'Current AC Power Setting Index: 0x00000000\nCurrent DC Power Setting Index: 0x00000000\n',
          }
        }
        if (line.startsWith('schtasks.exe /Query')) return { status: 0, stdout: '' }
        return bare(argv)
      }
      return p
    }
    for (const system of ['darwin', 'wsl'] as const) {
      const p = ready(system)
      expect(Object.values(await states(p)).map(([state]) => state)).toEqual(['ok', 'ok', 'ok'])
      expect(await commands(p)).toEqual([])
    }
    // No launchd agent: only the installer puts it back, so a person is needed and no command runs.
    const mac = ready('darwin')
    mac.exists = () => false
    expect((await states(mac)).boot).toEqual(['missing', true])
    expect(await commands(mac)).toEqual([])
  })

  it('(a) the installer sets the machine up in the same pass, and --allow-sleep leaves sleep alone', () => {
    // WSL runs the Linux installer; the node tells WSL apart when it plans the fix.
    for (const os of ['Linux', 'Darwin']) {
      const dry = (...args: string[]) =>
        spawnSync('sh', [SCRIPT, '--dry-run', '--dir', '/tmp/fleetmind-dry', ...args], {
          env: { ...process.env, FLEETMIND_OS: os },
          encoding: 'utf8',
        }).stdout
      expect(dry()).toContain('never sleeps, also with the lid closed (fleetmind-node ready --fix)')
      expect(dry()).toContain("browser extension's token")
      expect(dry('--allow-sleep')).toContain('sleep is left to the system (--allow-sleep)')
      expect(dry('--allow-sleep')).not.toContain('never sleeps')
    }
  })

  it("(b) a check on the machine leaves the node's event loop free (pings, other instructions)", async () => {
    // WSL's powercfg.exe and schtasks.exe take seconds; a blocking check would drop the connection.
    const probe = hostProbe(tempDir())
    let ticks = 0
    const timer = setInterval(() => ticks++, 20)
    const started = Date.now()
    const done = await probe.run(['sh', '-c', 'sleep 0.4; echo done'])
    clearInterval(timer)
    expect(done).toEqual({ status: 0, stdout: 'done\n' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
    expect(ticks).toBeGreaterThanOrEqual(5)
    expect(await probe.run(['fleetmind-no-such-command'])).toEqual({ status: null, stdout: '' })
  })

  it('(b) a remote fix runs only what needs no password, with sudo -n, and reports the rest', async () => {
    const linux = bareMachine('linux')
    const fixed = await fixReadiness(linux, 'never')
    const sudo = linux.ran.filter((argv) => argv[0] === 'sudo' && argv[2] !== 'true')
    expect(sudo.length).toBeGreaterThan(0)
    for (const argv of sudo) expect(argv[1]).toBe('-n')
    expect(fixed.ran?.map((ran) => ran.step)).toContain('loginctl enable-linger operator')
  })

  it('(b, c) the node reports its items; what needs a person is said once, until fixed and broken again', async () => {
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const probe = readyProbe(tempDir(), { token: false, masked: false, sudo: true })
    const node: TestNode = await h.addNode('home-pc', { probe })
    const push = vi.spyOn(h.conductor.push, 'send')
    // The browser only counts where the policy lets workers use it: nothing to say on a server.
    await waitFor(() => h?.conductor.readiness.items(node.id).length === 3, 'the first report')
    expect(h.conductor.readiness.items(node.id).find((i) => i.id === 'browser')).toMatchObject({
      state: 'ok',
      human: false,
    })
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], connections: ['browser'] },
      },
    })
    node.agent.sendMetrics()
    const told = await h.heard(/home-pc needs you once to use its browser/)
    expect(told.text).toContain('Playwright MCP Bridge')
    await waitFor(() => h?.conductor.readiness.items(node.id).length === 3, 'the readiness report')
    // Sleep can be fixed without a person here (sudo works): no message for it.
    expect(h.conductor.readiness.items(node.id).find((i) => i.id === 'awake')).toMatchObject({
      state: 'missing',
      human: false,
    })
    for (let i = 0; i < 3; i++) node.agent.sendMetrics()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const needs = () =>
      h?.conductor.store.auditRows({ action: 'node.readiness_needs_you', limit: 10 }).length
    expect(needs()).toBe(1)
    // Once: one push and one chat message, however many reports repeat it.
    const told1 = () => h?.surface.sent.filter((m) => /home-pc needs you once/.test(m.text)).length
    expect(push).toHaveBeenCalledTimes(1)
    expect(told1()).toBe(1)

    // The remote fix: through the command, with sudo -n, and the check after it.
    const answer = await h.conductor.commands.run('node ready home-pc fix', CLI)
    expect(answer).toMatch(/fixed: systemctl mask sleep\.target/)
    expect(answer).toMatch(/browser: missing \(needs you\)/)
    const masks = probe.ran.filter((argv) => argv.includes('mask'))
    expect(masks[0]?.slice(0, 2)).toEqual(['sudo', '-n'])
    expect(h.conductor.store.auditRows({ action: 'node.readiness_fixed', limit: 5 })).toHaveLength(
      1,
    )

    // Fixed, then broken again: one more message.
    setBrowserToken(probe.dir, 'test-browser-token')
    expect(await h.conductor.commands.run('node ready home-pc', CLI)).toMatch(/browser: ok/)
    setBrowserToken(probe.dir, undefined)
    await h.conductor.commands.run('node ready home-pc', CLI)
    await waitFor(() => needs() === 2, 'a second message after it broke again')
    expect(push).toHaveBeenCalledTimes(2)
    await waitFor(() => told1() === 2, 'the second chat message')
    // Pushes say nothing about the machine beyond its name.
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'home-pc needs you once to finish its setup.' }),
    )
  })

  it('(c) operator.needs from a worker is one push and one chat message, audited', async () => {
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const node = await h.addNode('home-pc')
    await h.allow(node, 'personal-account')
    const push = vi.spyOn(h.conductor.push, 'send')
    const spawned = h.conductor.workers.spawn({ prompt: '!sleep 2000', spawnedBy: 'test' })
    if (!spawned.ok) throw new Error(spawned.message)
    const actor = {
      kind: 'worker' as const,
      name: `worker:${spawned.workerId}`,
      workerId: spawned.workerId,
    }
    const ask = { what: 'approve the sign-in on your phone (two-factor)' }
    const first = h.conductor.capabilities.call(actor, 'operator_needs', ask)
    const again = h.conductor.capabilities.call(actor, 'operator_needs', ask)
    expect(first.isError).toBeUndefined()
    expect(again.text).toMatch(/already told/)
    const message = await h.heard(/needs you: approve the sign-in on your phone/)
    expect(message.text).toContain('on home-pc')
    expect(push).toHaveBeenCalledTimes(1)
    // Another ask right after is not a second push: a looping task cannot flood the phone.
    const other = { what: 'tap the passkey prompt' }
    expect(h.conductor.capabilities.call(actor, 'operator_needs', other).text).toMatch(
      /not told again yet/,
    )
    expect(push).toHaveBeenCalledTimes(1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NEEDS_GAP_MS)
    expect(h.conductor.capabilities.call(actor, 'operator_needs', other).isError).toBeUndefined()
    vi.mocked(Date.now).mockRestore()
    expect(push).toHaveBeenCalledTimes(2)
    // The phone's lock screen does not show what the task asks.
    expect(JSON.stringify(push.mock.calls)).not.toContain('two-factor')
    expect(h.conductor.store.auditRows({ action: 'operator.needs', limit: 5 })).toHaveLength(2)
    // The master cannot use it; it reads the readiness report instead.
    expect(
      h.conductor.capabilities.call({ kind: 'master', name: 'master' }, 'operator_needs', ask)
        .isError,
    ).toBe(true)
    expect(
      JSON.parse(
        h.conductor.capabilities.call({ kind: 'master', name: 'master' }, 'nodes_readiness', {
          node: 'home-pc',
        }).text,
      ).items.map((item: { id: string }) => item.id),
    ).toEqual(['boot', 'awake', 'browser'])
  })

  it('(c) operator.needs from a task names the task and its push opens it', async () => {
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const node = await h.addNode('home-pc')
    await h.allow(node, 'personal-account')
    const push = vi.spyOn(h.conductor.push, 'send')
    const thread = h.conductor.threads.open(
      { title: 'sign in', prompt: '!sleep 2000', node: 'home-pc', scope: {} },
      { surface: 'test', actor: 'operator' },
    )
    await waitFor(() => h?.conductor.store.threadWorkers(thread.id).length === 1, 'the worker')
    const workerId = h.conductor.store.threadWorkers(thread.id)[0]?.id as string
    const actor = { kind: 'worker' as const, name: `worker:${workerId}`, workerId }
    const tag = h.conductor.threads.tag(thread)
    h.conductor.capabilities.call(actor, 'operator_needs', { what: 'tap the passkey prompt' })
    const message = await h.heard(/needs you: tap the passkey prompt/)
    expect(message.text).toContain(`Task ${tag} on home-pc`)
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `/chats/task/${tag}`,
        body: `Task ${tag} needs you on home-pc.`,
      }),
    )
  })

  it("(d) the browser server reaches a worker only with the policy and the node's token, which never leaves the node", async () => {
    vi.stubEnv('DISPLAY', ':7')
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const probe = readyProbe(tempDir())
    const node = await h.addNode('home-pc', { probe })
    // Every frame the node sends, as the conductor opens it.
    const frames: string[] = []
    h.conductor.hub.on('frame', (_id, frame, payload) => {
      frames.push(JSON.stringify(frame), payload.toString('utf8'))
    })
    const policy = (connections: string[]) => ({
      policy: { master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], connections } },
    })
    const run = async (prompt: string) => {
      const spawned = h?.conductor.workers.spawn({
        prompt,
        spawnedBy: 'test',
        account: 'personal-account',
      })
      if (!spawned?.ok) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`)
      await waitFor(() => {
        const state = h?.conductor.store.worker(spawned.workerId)?.state
        return state !== 'starting' && state !== 'running'
      }, 'the worker to end')
      return (h?.conductor.store.events(spawned.workerId) ?? [])
        .filter((event) => event.type === 'text')
        .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    }
    const browserTools = (said: string[]) =>
      (JSON.parse(said[0] ?? '[]') as string[]).filter((name) => name.startsWith('browser__'))

    await h.allow(node, 'personal-account', policy([]))
    expect(browserTools(await run('!tools'))).toEqual([])

    await h.allow(node, 'personal-account', policy(['browser']))
    const used = await run('!tools\n!mcp browser__tabs {}')
    expect(browserTools(used)).toEqual(['browser__tabs'])
    // The server runs with the machine's own home and desktop session, where the operator's
    // Chrome profile and its extension are.
    expect(used[1]).toBe(`token ok, home ${probe.home}, display :7`)

    setBrowserToken(probe.dir, undefined)
    expect(browserTools(await run('!tools'))).toEqual([])

    // The token is in no frame, report, log line or audit row the conductor has.
    expect(frames.length).toBeGreaterThan(0)
    const everything = JSON.stringify([
      frames,
      h.logs,
      h.conductor.store.auditRows({ limit: 500 }),
      h.conductor.store.node(node.id),
    ])
    expect(everything).not.toContain('test-browser-token')
    // And a connection cannot take the machine's browser name.
    expect(() =>
      h?.conductor.connections.add(
        { id: 'browser', service: 'browser', config: { kind: 'mcp-stdio', command: ['x'] } },
        'operator',
      ),
    ).toThrow(/already a connection named browser/)
  })

  it('the web API shows the items on the node page and runs the check and the remote fix', async () => {
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const probe = readyProbe(tempDir(), { token: false, masked: false, sudo: true })
    const node = await h.addNode('home-pc', { probe })
    await waitFor(() => h?.conductor.readiness.items(node.id).length === 3, 'the first report')
    const { url, cookie, settings } = await webSession(h)
    const post = (path: string, body: unknown, csrf = settings.csrf) =>
      fetch(url(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify(body),
      })

    const detail = (await (
      await fetch(url('/api/nodes/home-pc'), { headers: { cookie } })
    ).json()) as {
      readiness: { id: string; state: string }[]
    }
    expect(detail.readiness.map((item) => item.id).sort()).toEqual(['awake', 'boot', 'browser'])
    expect(detail.readiness.find((item) => item.id === 'awake')?.state).toBe('missing')

    // Without the CSRF token nothing runs on the node.
    expect((await post('/api/nodes/home-pc/readiness', { fix: true }, 'forged')).status).toBe(403)
    expect(probe.ran.some((argv) => argv.includes('mask'))).toBe(false)

    const checked = (await (await post('/api/nodes/home-pc/readiness', {})).json()) as {
      ok: boolean
      ran: unknown[]
    }
    expect(checked).toMatchObject({ ok: true, ran: [] })
    const fixed = (await (await post('/api/nodes/home-pc/readiness', { fix: true })).json()) as {
      ok: boolean
      items: { id: string; state: string }[]
      ran: { step: string; ok: boolean }[]
    }
    expect(fixed.ok).toBe(true)
    expect(fixed.ran.some((step) => step.step.startsWith('systemctl mask sleep.target'))).toBe(true)
    expect(probe.ran.find((argv) => argv.includes('mask'))?.slice(0, 2)).toEqual(['sudo', '-n'])
    const operator = h.conductor.store.operators()[0]?.id
    expect(
      h.conductor.store.auditRows({ action: 'node.readiness_fixed', limit: 5 })[0]?.actor,
    ).toBe(operator)
    expect((await post('/api/nodes/nowhere/readiness', {})).status).toBe(404)
  })

  it('the node page shows the readiness panel, and its Fix form fixes and comes back', async () => {
    h = await Harness.start({})
    await h.pair()
    await h.heard(/Paired/)
    const probe = readyProbe(tempDir(), { token: false, masked: false, sudo: true })
    const node = await h.addNode('home-pc', { probe })
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], connections: ['browser'] },
      },
    })
    node.agent.sendMetrics()
    await waitFor(
      () =>
        h?.conductor.readiness.items(node.id).find((i) => i.id === 'browser')?.state === 'missing',
      'the browser item',
    )
    const { url, cookie, settings } = await webSession(h)
    const page = async () => (await fetch(url('/nodes/home-pc'), { headers: { cookie } })).text()
    // One row per item: its word and its plain line (docs/mockups-clean/node-readiness.html).
    const row = (html: string, title: string) =>
      new RegExp(`<li[^>]*>(?:(?!</li>).)*${title}(?:(?!</li>).)*</li>`, 's').exec(html)?.[0] ?? ''

    const before = await page()
    expect(before).toContain('Ready to work')
    expect(row(before, 'Starts by itself')).toContain('badge--ok')
    expect(row(before, 'Stays awake')).toMatch(/badge--wait[^<]*<[^>]*><\/span>Missing/)
    expect(row(before, 'Stays awake')).toContain('data-fixable')
    expect(row(before, 'Uses your browser')).toContain('Needs you')
    expect(row(before, 'Uses your browser')).not.toContain('data-fixable')
    expect(before).toContain('fleetmind-node browser &lt;token from the extension&gt;')
    expect(before).toContain('name="fix" value="true"')
    expect(before).toContain('Check again')

    // The plain form, as a browser without the page script sends it.
    const form = new URLSearchParams({ csrf: settings.csrf, back: '/nodes/home-pc', fix: 'true' })
    const posted = await fetch(url('/api/nodes/home-pc/readiness'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: form,
      redirect: 'manual',
    })
    expect(posted.status).toBe(303)
    expect(posted.headers.get('location')).toBe('/nodes/home-pc')
    expect(probe.ran.some((argv) => argv.includes('mask'))).toBe(true)

    // The node sent its new report before it answered: the page after the post shows it.
    const after = await page()
    expect(row(after, 'Stays awake')).toContain('badge--ok')
    expect(row(after, 'Uses your browser')).toContain('Needs you')
    expect(after).not.toContain('name="fix" value="true"')
    expect(after).not.toContain('Fix does now what needs no one')
    expect(after).toContain('Check again')

    // Without its CSRF token the form runs nothing.
    const forged = await fetch(url('/api/nodes/home-pc/readiness'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ csrf: 'forged', back: '/nodes/home-pc', fix: 'true' }),
      redirect: 'manual',
    })
    expect(forged.status).toBe(403)

    // A node that went away shows its last report and no buttons.
    await node.agent.stop()
    await waitFor(() => !h?.conductor.hub.isOnline(node.id), 'the node offline')
    const offline = await page()
    expect(offline).toContain('This node is offline; this is its last report.')
    expect(offline).not.toContain('data-readiness')
  })

  it('the page script shows "Fixing" on the fixable items while Fix runs', () => {
    let onSubmit: ((event: unknown) => void) | undefined
    const state = { hidden: false }
    const fixing = { hidden: true }
    const live = { hidden: true }
    const row = { querySelector: (sel: string) => (sel === '[data-state]' ? state : fixing) }
    const panel = {
      querySelectorAll: (sel: string) => (sel === '[data-fixable]' ? [row] : []),
      querySelector: (sel: string) => (sel === 'p[data-fixing]' ? live : null),
    }
    const form = {
      busy: '',
      closest: (sel: string) => (sel === 'section' ? panel : form),
      setAttribute(name: string, value: string) {
        form.busy = `${name}=${value}`
      },
    }
    const document = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === 'submit') onSubmit = fn
      },
    }
    const context = createContext({ document, navigator: {} })
    runInContext(readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), context)
    ;(context.readiness as () => void)()
    const target = { closest: () => form }
    // Check again changes nothing.
    onSubmit?.({ target, submitter: { name: '' } })
    expect([state.hidden, fixing.hidden, live.hidden]).toEqual([false, true, true])
    onSubmit?.({ target, submitter: { name: 'fix' } })
    expect([state.hidden, fixing.hidden, live.hidden]).toEqual([true, false, false])
    expect(form.busy).toBe('aria-busy=true')
    expect((form as { hidden?: boolean }).hidden).toBe(true)
  })
})
