import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { enableFullControl, readFullControl } from '@fleetmind/node'
import { checkScope, Scope } from '@fleetmind/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { policyTemplate } from '../src/policies.js'
import { Harness, type TestNode, waitFor } from './harness.js'

/** Acceptance 30: the full-control install (PLAN 5.26). */

const SCRIPT = fileURLToPath(new URL('../../../scripts/install-node.sh', import.meta.url))
const CLI = { via: 'cli' as const, actor: 'cli' }
let h: Harness
afterEach(() => h?.close())

const dryRun = (os: string, ...args: string[]) =>
  spawnSync('sh', [SCRIPT, '--dry-run', '--dir', '/tmp/fleetmind-dry', ...args], {
    env: { ...process.env, FLEETMIND_OS: os },
    encoding: 'utf8',
  })

describe('full-control install (acceptance 30)', () => {
  it.each([
    ['Linux', 'ExecStart='],
    ['Darwin', '<string>com.fleetmind.node</string>'],
  ])(
    '(a) on %s the dry run shows the service, and with --full-control the template and a sudoers drop-in visudo accepts',
    (os, service) => {
      const plain = dryRun(os)
      expect(plain.status).toBe(0)
      expect(plain.stdout).toContain('dry run: nothing is changed')
      expect(plain.stdout).toContain(service)
      expect(plain.stdout).not.toMatch(/full-control|sudoers|NOPASSWD/)

      const full = dryRun(os, '--full-control')
      expect(full.status).toBe(0)
      expect(full.stdout).toContain(service)
      expect(full.stdout).toContain('node policy template: full-control')
      // Never sleeping is no longer tied to full control: every install does it (PLAN 5.29).
      expect(full.stdout).toContain('never sleeps')
      const dropIn = full.stdout
        .split('\n')
        .filter((line) => line.startsWith('#') || /NOPASSWD/.test(line))
        .filter((line) => !line.startsWith('# The agent'))
        .join('\n')
      expect(dropIn).toMatch(
        /^# Written by the Fleetmind installer[^\n]*\n\S+ ALL=\(ALL\) NOPASSWD: ALL$/,
      )
      const visudo = ['/usr/sbin/visudo', '/usr/bin/visudo'].find((path) => existsSync(path))
      if (visudo) {
        const file = join(process.env.TMPDIR ?? '/tmp', `fleetmind-sudoers-${process.pid}`)
        writeFileSync(file, `${dropIn}\n`)
        expect(execFileSync(visudo, ['-cf', file], { encoding: 'utf8' })).toMatch(/parsed OK/)
      }
      // Contradictions are refused before anything happens.
      expect(
        spawnSync(
          'sh',
          [SCRIPT, '--full-control', '--no-service', '--url', 'https://example.com'],
          {
            encoding: 'utf8',
          },
        ).stderr,
      ).toMatch(/needs the service/)
    },
  )

  it('(b) the template is valid and allows a bypass-tier worker; the other templates do not', () => {
    const policy = policyTemplate('full-control', 'home-pc', ['personal-account'])
    expect(policy.master).toMatchObject({
      permissionTierMax: 'bypass',
      network: ['*'],
      fsRoots: ['/'],
    })
    expect(policy.master.secrets).toEqual([])
    expect(checkScope(policy, Scope.parse({ tier: 'bypass', fsRoots: ['/srv/app'] })).ok).toBe(true)
    const normal = policyTemplate('personal', 'home-pc', ['personal-account'])
    expect(checkScope(normal, Scope.parse({ tier: 'bypass' })).ok).toBe(false)
  })

  it('(b, c) asks the operator, applies only on approval, and turning it off removes the elevation', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    await h.pair()
    await h.heard(/Paired/)
    const node: TestNode = await h.addNode('home-pc')
    await h.allow(node, 'personal-account')
    // What the installer does on the machine: the drop-in (a stand-in file here) and the marker.
    const dropIn = join(h.dir, 'sudoers-fleetmind-node')
    writeFileSync(dropIn, 'stand-in')
    enableFullControl(node.agent.state.dir, dropIn)
    node.agent.sendMetrics()

    const ask = await h.heard(/Policy change for node home-pc/)
    expect(ask.text).toContain('this machine was installed with --full-control')
    // Nothing widened yet, and the request is asked only once.
    expect(h.conductor.policies.active(node.id)?.policy.master.permissionTierMax).not.toBe('bypass')
    node.agent.sendMetrics()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(
      h.conductor.store.auditRows({ action: 'node.full_control_requested', limit: 5 }),
    ).toHaveLength(1)

    expect(await h.surface.press(ask.buttons?.[0]?.data as string)).toMatch(/approved/)
    await waitFor(
      () => node.agent.state.policy?.master.permissionTierMax === 'bypass',
      'full control on the node',
    )
    const bypass = h.conductor.workers.spawn({
      prompt: '!echo hi',
      spawnedBy: 'test',
      scope: { tier: 'bypass' },
    })
    expect(bypass, JSON.stringify(bypass)).toMatchObject({ ok: true })

    // Off: a normal policy at once, and the node removes its drop-in and marker.
    expect(await h.conductor.commands.run('node full-control home-pc off', CLI)).toMatch(
      /Full control is off on home-pc/,
    )
    expect(h.conductor.policies.active(node.id)?.policy.master.permissionTierMax).toBe('edit')
    expect(existsSync(dropIn)).toBe(false)
    expect(readFullControl(node.agent.state.dir)).toBeUndefined()
    expect(
      h.conductor.store.auditRows({ action: 'node.full_control_disabled', limit: 5 }),
    ).toHaveLength(1)
    expect(h.conductor.store.auditRows({ action: 'policy.approved', limit: 5 })).toHaveLength(1)
  })

  it('narrowing an approved full control by another route also removes the elevation', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    await h.pair()
    await h.heard(/Paired/)
    const node: TestNode = await h.addNode('home-pc')
    await h.allow(node, 'personal-account')
    const dropIn = join(h.dir, 'sudoers-fleetmind-node')
    writeFileSync(dropIn, 'stand-in')
    enableFullControl(node.agent.state.dir, dropIn)
    node.agent.sendMetrics()
    const ask = await h.heard(/Policy change for node home-pc/)
    expect(await h.surface.press(ask.buttons?.[0]?.data as string)).toMatch(/approved/)
    await waitFor(
      () => node.agent.state.policy?.master.permissionTierMax === 'bypass',
      'full control on the node',
    )
    // Still full control: the node's reports change nothing.
    node.agent.sendMetrics()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(existsSync(dropIn)).toBe(true)

    // The operator applies a normal template instead of `node full-control <node> off`.
    h.conductor.engine.setPolicy(node.id, policyTemplate('personal', 'home-pc'), 'operator')
    node.agent.sendMetrics()
    await waitFor(() => !existsSync(dropIn), 'the drop-in removed after the narrowing')
    expect(readFullControl(node.agent.state.dir)).toBeUndefined()
    expect(
      h.conductor.store.auditRows({ action: 'node.full_control_disabled', limit: 5 }),
    ).toHaveLength(1)
  })

  it('turning it off never widens a policy that was narrower', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    const node: TestNode = await h.addNode('home-pc')
    await h.allow(node, 'personal-account', {
      policy: { master: { spawnWorkers: true, maxWorkers: 1, adapters: ['fake'] } },
    })
    const before = h.conductor.policies.active(node.id)?.policy
    await h.conductor.commands.run('node full-control home-pc off', CLI)
    const after = h.conductor.policies.active(node.id)?.policy
    expect(after).toEqual(before)

    // A bypass policy that was narrowed elsewhere keeps its limits and loses the elevation.
    const narrowBypass = {
      ...before,
      master: { ...before?.master, permissionTierMax: 'bypass', fsRoots: ['/', '/srv'] },
    }
    h.conductor.engine.setPolicy(node.id, narrowBypass, 'operator')
    await h.conductor.commands.run('node full-control home-pc off', CLI)
    expect(h.conductor.policies.active(node.id)?.policy.master).toMatchObject({
      permissionTierMax: 'edit',
      fsRoots: ['/srv'],
      network: [],
      maxWorkers: 1,
    })

    // Limits the normal template does not have (a model list, hidden metadata) are kept too.
    const limited = policyTemplate('full-control', 'home-pc', ['personal-account'])
    limited.master.adapters = ['fake']
    limited.master.models = ['model-a']
    limited.artifacts.metadataPrivate = true
    h.conductor.engine.setPolicy(node.id, limited, 'operator')
    await h.conductor.commands.run('node full-control home-pc off', CLI)
    const off = h.conductor.policies.active(node.id)?.policy
    expect(off?.master).toMatchObject({ permissionTierMax: 'edit', models: ['model-a'] })
    expect(off?.master.fsRoots).not.toContain('/')
    expect(off?.artifacts.metadataPrivate).toBe(true)
  })

  it('a refused request and an off while the node is away both remove the elevation', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    await h.pair()
    await h.heard(/Paired/)
    let node: TestNode = await h.addNode('home-pc')
    await h.allow(node, 'personal-account')
    const dropIn = join(h.dir, 'sudoers-fleetmind-node')

    // Refused: the drop-in the installer wrote does not outlive the operator's no.
    writeFileSync(dropIn, 'stand-in')
    enableFullControl(node.agent.state.dir, dropIn)
    node.agent.sendMetrics()
    const ask = await h.heard(/Policy change for node home-pc/)
    expect(await h.surface.press(ask.buttons?.[1]?.data as string)).toMatch(/denied|nothing/i)
    await waitFor(() => !existsSync(dropIn), 'the drop-in removed after the refusal')
    expect(readFullControl(node.agent.state.dir)).toBeUndefined()
    expect(h.conductor.policies.active(node.id)?.policy.master.permissionTierMax).not.toBe('bypass')
    expect(
      h.conductor.store.auditRows({ action: 'node.full_control_refused', limit: 5 }),
    ).toHaveLength(1)

    // Installed again, approved, then turned off while the node is offline.
    writeFileSync(dropIn, 'stand-in')
    enableFullControl(node.agent.state.dir, dropIn)
    const before = h.surface.sent.length
    node.agent.sendMetrics()
    const again = await waitFor(
      () => h.surface.sent.slice(before).find((m) => /Policy change for node home-pc/.test(m.text)),
      'a second request',
    )
    expect(await h.surface.press(again.buttons?.[0]?.data as string)).toMatch(/approved/)
    await waitFor(
      () => node.agent.state.policy?.master.permissionTierMax === 'bypass',
      'full control on the node',
    )
    node.agent.dropConnection()
    await node.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(node.id), 'the node to be offline')
    expect(await h.conductor.commands.run('node full-control home-pc off', CLI)).toMatch(
      /as soon as it is back/,
    )
    expect(existsSync(dropIn)).toBe(true)
    const back = h.node(node.dir, 'home-pc')
    const index = h.nodes.indexOf(node)
    node = { ...node, ...back }
    h.nodes[index] = node
    back.agent.start()
    await waitFor(() => !existsSync(dropIn), 'the drop-in removed once the node is back')
    expect(readFullControl(node.dir)).toBeUndefined()
  })
})
