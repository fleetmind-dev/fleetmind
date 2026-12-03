import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPair } from '@fleetmind/core'
import { afterEach, expect, it } from 'vitest'
import { holdAgentLock } from '../src/node.js'
import { NodeState } from '../src/state.js'

const NODE_BUNDLE = fileURLToPath(new URL('../dist/fleetmind-node.mjs', import.meta.url))
let dir = ''
let held: Server | undefined
afterEach(() => {
  held?.close()
  held = undefined
  rmSync(dir, { recursive: true, force: true })
})

function enrolledState(): string {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-lock-'))
  const state = join(dir, 'node')
  NodeState.create(
    state,
    {
      nodeId: 'nod_test',
      label: 'alpha',
      conductorUrl: 'http://127.0.0.1:9',
      conductorSignPub: generateKeyPair('ed25519').pub,
      tags: [],
    },
    { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
  )
  return state
}

it('refuses a second agent on the same state directory and leaves the running one its workers', async () => {
  const state = enrolledState()
  // The running service: it holds the lock and has a worker at work.
  held = await holdAgentLock(state)
  const worker = join(state, 'workers', 'wrk_running')
  mkdirSync(worker, { recursive: true })

  // Started by hand beside it, as an operator checking something might.
  const second = spawnSync(process.execPath, [NODE_BUNDLE, 'run', '--dir', state], {
    encoding: 'utf8',
    timeout: 10_000,
  })

  expect(second.status).toBe(1)
  expect(second.stderr).toContain('another node agent is already running')
  expect(existsSync(worker)).toBe(true)
})

it('takes the lock again once the agent that held it has stopped', async () => {
  const state = enrolledState()
  const first = await holdAgentLock(state)
  await expect(holdAgentLock(state)).rejects.toThrow('another node agent')
  await new Promise((resolve) => first?.close(resolve))
  held = await holdAgentLock(state)
  expect(held).toBeDefined()
})
