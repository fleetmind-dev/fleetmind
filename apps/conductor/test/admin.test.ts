import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { callAdmin, refuseLiveAdmin, serveAdmin } from '../src/admin.js'
import { words } from '../src/commands.js'
import { Harness } from './harness.js'

describe('admin socket', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fm-admin-'))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('hands each host argument to the command layer as one word, as it was typed', async () => {
    const seen: string[][] = []
    const server = serveAdmin(join(dir, 'admin.sock'), async (line) => {
      seen.push(words(line))
      return 'ok'
    })
    await new Promise((resolve) => server.once('listening', resolve))
    const task = 'first line\nsecond\tline with "quotes", a back\\slash and ação'
    await callAdmin(join(dir, 'admin.sock'), ['run', '--node', 'beta', task, ''])
    server.close()
    expect(seen).toEqual([['run', '--node', 'beta', task, '']])
  })

  it('answers a request whose argv is not a list of words as malformed, and keeps serving', async () => {
    const own = mkdtempSync(join(tmpdir(), 'fm-admin-'))
    const path = join(own, 'admin.sock')
    const server = serveAdmin(path, async () => 'ok')
    await new Promise((resolve) => server.once('listening', resolve))
    const send = (line: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(path, () => socket.write(`${line}\n`))
        let out = ''
        socket.on('data', (chunk) => (out += chunk))
        socket.on('end', () => resolve(JSON.parse(out).text))
        socket.on('error', reject)
      })
    for (const bad of ['{"argv":1}', '{"argv":[1]}', '{}', 'null']) {
      expect(await send(bad)).toBe('malformed request')
    }
    expect(await callAdmin(path, ['status'])).toBe('ok')
    server.close()
    rmSync(own, { recursive: true, force: true })
  })

  it('fails instead of waiting forever when the conductor closes without an answer', async () => {
    const own = mkdtempSync(join(tmpdir(), 'fm-admin-'))
    const path = join(own, 'admin.sock')
    const server = createServer((socket) => socket.once('data', () => socket.destroy()))
    await new Promise<void>((resolve) => server.listen(path, resolve))
    await expect(callAdmin(path, ['status'])).rejects.toThrow('without an answer')
    server.close()
    rmSync(own, { recursive: true, force: true })
  })

  it('refuses a second conductor on the same data directory and leaves the first one serving', async () => {
    const h = await Harness.start()
    try {
      // Another node port, the same data directory: it would have taken the first one's socket.
      await expect(h.startConductor('127.0.0.1:0')).rejects.toThrow('another conductor')
      const socket = join(h.dir, 'conductor', 'admin.sock')
      expect(await callAdmin(socket, ['status'])).not.toMatch(/^Error|not running/)
    } finally {
      await h.close()
    }
  })

  it('starts over a socket left by a conductor that died', async () => {
    const own = mkdtempSync(join(tmpdir(), 'fm-admin-'))
    const path = join(own, 'admin.sock')
    const child = spawn(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`,
    ])
    await new Promise((resolve) => child.stdout.once('data', resolve))
    child.kill('SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    expect(existsSync(path)).toBe(true)
    await expect(refuseLiveAdmin(path)).resolves.toBeUndefined()
    rmSync(own, { recursive: true, force: true })
  })
})
