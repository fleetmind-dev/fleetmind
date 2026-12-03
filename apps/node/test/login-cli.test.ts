import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '@fleetmind/core'
import { afterEach, expect, it } from 'vitest'
import { loginOnNode } from '../src/node.js'
import { NodeState } from '../src/state.js'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('signs in without touching the workers or the move of the node service that is running', async () => {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-login-'))
  const state = join(dir, 'node')
  // Stands in for the provider's CLI: `auth login` succeeds, `auth status` reports signed in.
  const cli = join(dir, 'provider')
  writeFileSync(cli, '#!/bin/sh\n[ "$2" = status ] && echo \'{"loggedIn":true}\'\nexit 0\n')
  chmodSync(cli, 0o755)
  NodeState.create(
    state,
    {
      nodeId: 'nod_test',
      label: 'alpha',
      conductorUrl: 'http://127.0.0.1:9',
      conductorSignPub: generateKeyPair('ed25519').pub,
      tags: [],
      claudeCommand: [cli],
    },
    { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
  )
  // What the running service holds: a worker's directory and the chunks of a move in progress.
  const worker = join(state, 'workers', 'wrk_running')
  const move = join(state, 'incoming', 'mov_pending')
  mkdirSync(worker, { recursive: true })
  mkdirSync(move, { recursive: true })

  const health = await loginOnNode(state, 'work-account')

  expect(health.loggedIn).toBe(true)
  expect(existsSync(join(state, 'accounts', 'work-account', 'claude-code'))).toBe(true)
  expect(existsSync(worker)).toBe(true)
  expect(existsSync(move)).toBe(true)
})

it('refuses an adapter the node does not have', async () => {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-login-'))
  NodeState.create(
    dir,
    {
      nodeId: 'nod_test',
      label: 'alpha',
      conductorUrl: 'http://127.0.0.1:9',
      conductorSignPub: generateKeyPair('ed25519').pub,
      tags: [],
    },
    { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
  )
  await expect(loginOnNode(dir, 'work-account', 'other')).rejects.toThrow('no other adapter')
})
