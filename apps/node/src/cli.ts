#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { runBridge } from '@fleetmind/core'
import { AGENT_VERSION, enrol } from './enrol.js'
import { disableFullControl, enableFullControl, readFullControl } from './full-control.js'
import { createNode, holdAgentLock, loginOnNode } from './node.js'
import {
  browserToken,
  checkReadiness,
  fixPlan,
  fixReadiness,
  hostProbe,
  setAllowSleep,
  setBrowserToken,
  stepLine,
} from './readiness.js'
import { readStatus, uninstall } from './service.js'
import { NodeState } from './state.js'
import { runWrapper } from './wrap.js'

const USAGE = `fleetmind-node ${AGENT_VERSION}

Usage:
  fleetmind-node enrol --code <one-time-code> [--dir <dir>] [--tag <tag>]...
  fleetmind-node run [--dir <dir>]
  fleetmind-node login <account> [--dir <dir>]    sign in to an account on this node (node-login)
  fleetmind-node status [--dir <dir>]
  fleetmind-node ready [--fix] [--dry-run] [--sleep allow|prevent] [--dir <dir>]
                                                   check (and fix) starting at boot, never sleeping
                                                   and the browser (set the machine up once)
  fleetmind-node browser [<token> | off] [--dir <dir>]
                                                   the Playwright MCP Bridge extension's token
  fleetmind-node uninstall [--yes] [--dir <dir>]  remove the service, keys, state and profiles

The state directory defaults to $FLEETMIND_NODE_DIR or ~/.fleetmind/node.`

async function main(): Promise<void> {
  if (process.argv[2] === 'cli-wrap') {
    // A wrapper on a worker's PATH: what follows is another program's command line.
    await runWrapper(process.argv.slice(3))
    return
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      code: { type: 'string' },
      dir: { type: 'string' },
      tag: { type: 'string', multiple: true },
      adapter: { type: 'string' },
      'allow-insecure': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      sudoers: { type: 'string' },
      fix: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      sleep: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const dir = resolve(
    values.dir ?? process.env.FLEETMIND_NODE_DIR ?? join(homedir(), '.fleetmind', 'node'),
  )
  const command = values.help ? 'help' : positionals[0]

  if (command === 'mcp-bridge') {
    // Started by an agent CLI as its MCP server: relays stdio to the worker's socket.
    await runBridge(positionals[1] ?? '')
    return
  }
  if (command === 'enrol') {
    if (!values.code) throw new Error('enrol needs --code <one-time-code>')
    const config = await enrol(values.code, dir, {
      tags: values.tag,
      allowInsecure: values['allow-insecure'],
    })
    console.log(`enrolled as ${config.label} (${config.nodeId}) with ${config.conductorUrl}`)
    return
  }
  if (command === 'run') {
    // Before the node is built: building it reaps what looks like a dead agent's workers.
    await holdAgentLock(dir)
    const { agent } = createNode({ dir })
    const stop = () => void agent.stop().then(() => process.exit(0))
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    agent.start()
    agent.log.info('node agent started', { conductor: agent.state.config.conductorUrl })
    return
  }
  if (command === 'login') {
    const account = positionals[1]
    if (!account) throw new Error('login needs an account name')
    const health = await loginOnNode(dir, account, values.adapter)
    console.log(health.loggedIn ? `${account} is logged in on this node` : 'still not logged in')
    return
  }
  if (command === 'full-control') {
    // Run by the installer (`on`) or by hand; the conductor's operator still has to approve.
    const what = positionals[1]
    if (what === 'on') {
      const marker = enableFullControl(dir, values.sudoers)
      console.log(
        `full control requested${marker.sudoers ? ` (drop-in ${marker.sudoers})` : ''}; approve it in the conductor chat`,
      )
    } else if (what === 'off') {
      const removed = disableFullControl(dir)
      console.log(`full control is off${removed.sudoers ? `; removed ${removed.sudoers}` : ''}`)
    } else {
      console.log(JSON.stringify(readFullControl(dir) ?? { enabled: false }))
    }
    return
  }
  if (command === 'ready') {
    if (values.sleep !== undefined) {
      if (values.sleep !== 'allow' && values.sleep !== 'prevent') {
        throw new Error('--sleep takes allow or prevent')
      }
      setAllowSleep(dir, values.sleep === 'allow')
    }
    const probe = hostProbe(dir)
    if (values['dry-run']) {
      // What --fix would run, as the commands themselves.
      const plan = await fixPlan(probe, await checkReadiness(probe))
      for (const step of plan) {
        console.log(stepLine(step, probe))
      }
      if (plan.length === 0) console.log('# nothing to run')
      return
    }
    const result = values.fix
      ? await fixReadiness(probe, 'interactive')
      : { items: await checkReadiness(probe) }
    for (const ran of result.ran ?? []) console.log(`${ran.ok ? 'ran' : 'failed'}: ${ran.step}`)
    for (const item of result.items) {
      const mark = item.state === 'ok' ? 'ok' : item.state === 'missing' ? 'missing' : 'unknown'
      console.log(`${item.id}: ${mark} - ${item.detail}`)
    }
    if (result.items.some((item) => item.state !== 'ok')) process.exitCode = 1
    return
  }
  if (command === 'browser') {
    // `-` reads it from stdin, so it is in no process list (the installer does this).
    const token = positionals[1] === '-' ? readFileSync(0, 'utf8').trim() : positionals[1]
    if (token === 'off') {
      setBrowserToken(dir, undefined)
      console.log('the browser token is removed')
    } else if (token) {
      setBrowserToken(dir, token)
      console.log("saved: agents may use this machine's browser where the node policy allows it")
    } else {
      const set = browserToken(dir) !== undefined
      console.log(set ? 'a browser token is set' : 'no browser token is set')
      if (!set) process.exitCode = 1
    }
    return
  }
  if (command === 'status') {
    const state = new NodeState(dir)
    const { nodeId, label, conductorUrl } = state.config
    const { policyVersion } = state
    const status = { nodeId, label, conductorUrl, policyVersion, ...readStatus(dir) }
    console.log(JSON.stringify(status, null, 2))
    return
  }
  if (command === 'uninstall') {
    if (!values.yes) {
      if (!process.stdin.isTTY) throw new Error('uninstall needs a confirmation: pass --yes')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const answer = await rl.question(
        `Remove the node service and delete its keys, state and profiles in ${dir}? [y/N] `,
      )
      rl.close()
      if (!/^y(es)?$/i.test(answer.trim())) {
        console.log('nothing removed')
        return
      }
    }
    for (const line of uninstall(dir)) console.log(line)
    console.log('uninstalled. Remove the node on the conductor too: node remove <label>')
    return
  }
  console.log(USAGE)
  if (command !== 'help' && command !== undefined) process.exitCode = 2
}

main().catch((error: unknown) => {
  console.error(`fleetmind-node: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
