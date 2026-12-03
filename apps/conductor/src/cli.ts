#!/usr/bin/env node
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { runBridge } from '@fleetmind/core'
import { callAdmin } from './admin.js'
import { startConductor } from './conductor.js'
import { loadConductorConfig } from './config.js'
import { runMasterChild } from './master-child.js'
import { CONDUCTOR_VERSION, receiveMove } from './move-files.js'
import { runRestore } from './restore.js'
import { runSetup } from './setup.js'

const USAGE = `fleetmind (conductor)

Usage:
  fleetmind setup [--help]                     first-run configuration (writes config.yaml)
  fleetmind restore --target <json> --dir <data dir> [--archive <name>] [--key-file <f>]
                                               rebuild a conductor from an encrypted backup
  fleetmind serve [--config <config.yaml>]     run the conductor
  fleetmind <command...>                       send a command to the running conductor
  fleetmind help                               list the commands

Configuration comes from the file (default: $FLEETMIND_CONFIG or ./config.yaml) and from
FLEETMIND_<SECTION>_<KEY> environment variables. See config.example.yaml.`

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    // Unknown flags belong to the command being sent, for example `account add x --pinned`.
    strict: false,
    options: {
      config: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      bundle: { type: 'string' },
      dir: { type: 'string' },
      url: { type: 'string' },
      listen: { type: 'string' },
      move: { type: 'string' },
      target: { type: 'string' },
      archive: { type: 'string' },
      // The plan's names for the same two flags.
      from: { type: 'string' },
      at: { type: 'string' },
      'key-file': { type: 'string' },
    },
  })
  const config = typeof values.config === 'string' ? values.config : undefined
  const command = positionals[0]
  if (command === 'mcp-bridge') {
    // Started by the agent CLI as its MCP server: relays stdio to the conductor's socket.
    await runBridge(positionals[1] ?? '')
    return
  }
  if (command === 'master-child') {
    // Started by the conductor: the supervised master process.
    runMasterChild(
      JSON.parse(process.env.FLEETMIND_MASTER_COMMAND ?? '["claude"]'),
      Number(process.env.FLEETMIND_MASTER_HEARTBEAT_MS ?? 5000),
    )
    return
  }
  // A command this process runs itself must not run on `--help`: `serve --help` started a conductor.
  if (values.help && ['serve', 'restore', 'transfer-receive'].includes(command ?? '')) {
    console.log(USAGE)
    return
  }
  // The two steps of moving the master that run on the target machine (PLAN 5.19).
  if (command === 'transfer-check') {
    console.log(JSON.stringify({ version: CONDUCTOR_VERSION }))
    return
  }
  if (command === 'transfer-receive') {
    const text = (name: string) => {
      const value = values[name]
      if (typeof value !== 'string' || !value) throw new Error(`transfer-receive needs --${name}`)
      return value
    }
    const received = receiveMove({
      bundle: text('bundle'),
      dir: text('dir'),
      url: text('url'),
      moveId: text('move'),
      listen: typeof values.listen === 'string' ? values.listen : undefined,
    })
    console.log(JSON.stringify(received))
    return
  }
  if (command === 'restore') {
    const restored = await runRestore({
      target: String(values.target ?? values.from ?? ''),
      dir: String(values.dir ?? ''),
      archive:
        typeof (values.archive ?? values.at) === 'string'
          ? String(values.archive ?? values.at)
          : undefined,
      keyFile: typeof values['key-file'] === 'string' ? values['key-file'] : undefined,
    })
    console.log(restored)
    return
  }
  if (command === 'setup') {
    await runSetup(process.argv.slice(2))
    return
  }
  if (command === 'serve') {
    const conductor = await startConductor({
      config: loadConductorConfig(config),
      // Moved to another machine and retired: nothing is left for this process to do.
      onRetired: () => stop('retired after a move to another machine'),
    })
    // Say why it stops: a clean exit is not restarted by a service manager, so the log is the only trace.
    const stop = (reason: string) => {
      conductor.log.info('conductor stopping', { reason })
      void conductor.stop().then(() => process.exit(0))
    }
    process.on('SIGINT', () => stop('SIGINT'))
    process.on('SIGTERM', () => stop('SIGTERM'))
    return
  }
  if (command === undefined || (values.help && positionals.length === 0)) {
    console.log(USAGE)
    return
  }
  // Everything else is a command for the conductor that is already running on this host.
  const dataDir = loadConductorConfig(config).conductor.dataDir
  const argv = process.argv.slice(2).filter((arg, index, all) => {
    return arg !== '--config' && all[index - 1] !== '--config' && !arg.startsWith('--config=')
  })
  const answer = await callAdmin(join(dataDir, 'admin.sock'), argv)
  console.log(answer)
  if (answer.startsWith('Error:') || answer.startsWith('Unknown command')) process.exitCode = 1
}

main().catch((error: unknown) => {
  console.error(`fleetmind: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
