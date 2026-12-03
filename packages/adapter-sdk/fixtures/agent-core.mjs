// A scripted agent for tests. There is no model: it does what the directives in its prompt
// say. One directive per line, each starting with "!". The two front ends in this repository
// (the fake provider and the stub of the Claude Code CLI) share this interpreter.
//
//   !echo <text>             say something
//   !env [NAME]              print the environment (or one variable)
//   !argv | !cwd | !whoami   print the arguments, the working directory, the login in use
//   !hash NAME               print a short hash of an environment variable (not its value)
//   !instructions            print the instructions the adapter injected
//   !model                   print the model and effort the agent runs with
//   !history                 print the prompts of earlier tasks in this session
//   !skills                  print the names of the skills the adapter was given
//   !sleep <ms> | !hang      take a while, or never finish
//   !background <pidFile>    leave a child process running and write its pid to the file
//   !spin <ms>               burn CPU for a while
//   !crash [code]            die without a result
//   !limit [resetEpochMs]    report a usage limit (until that time, when one is given)
//   !limits w=pct[@reset] .. report how much of each usage window is used, e.g. session=42
//   !fail <message>          end with an error
//   !write <path> <text>     create a file (also !append)
//   !read <path> | !ls <path>
//   !check <path> <text>     check an item off in a Markdown checklist
//   !sh <command>            run a shell command
//   !commit <message>        commit everything the way the provider does by default
//   !mcp <tool> <json>       call an MCP tool; !tools lists them
//   !mcp-force <tool> <json> call a tool the server did not list (a worker that tries anyway)
//   !tool <Name> <json>      ask for a built-in tool (subject to the permission settings)
//   !input                   wait for a message sent to the running task
//
// A prompt with no directive is matched against the scenario (plain-language requests), and
// answered with "ok: <prompt>" when nothing matches.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'

export class Limit extends Error {
  constructor(resetAt) {
    super('usage limit reached')
    this.resetAt = resetAt
  }
}

/** MCP over stdio: newline-delimited JSON-RPC, the subset an agent CLI uses. */
class McpClient {
  constructor(server, cwd, env) {
    this.child = spawn(server.command, server.args ?? [], {
      cwd,
      env: { ...env, ...(server.env ?? {}) },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    this.child.on('error', (error) => this.fail(error))
    this.child.on('exit', () => this.fail(new Error('the MCP server exited')))
    this.child.stdin.on('error', () => {})
    this.pending = new Map()
    this.nextId = 1
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      const waiter = this.pending.get(message.id)
      if (!waiter) return
      this.pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error.message))
      else waiter.resolve(message.result)
    })
  }

  fail(error) {
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
    this.dead = error
  }

  request(method, params) {
    if (this.dead) return Promise.reject(this.dead)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async init() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'scripted-agent', version: '0' },
    })
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    )
    this.tools = (await this.request('tools/list', {})).tools
  }

  close() {
    this.child.removeAllListeners('exit')
    this.child.stdin.end()
    this.child.kill()
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function expand(prompt, scenario) {
  const lines = prompt.split('\n').map((line) => line.trim())
  const directives = lines.filter((line) => line.startsWith('!'))
  if (directives.length > 0) return directives
  for (const entry of scenario ?? []) {
    const match = new RegExp(entry.match, 'i').exec(prompt)
    if (match) {
      // $1 to $9 are the groups of the match; a group lands inside JSON, so it is escaped.
      const group = (_all, index) => JSON.stringify(match[Number(index)] ?? '').slice(1, -1)
      return entry.do.map((line) =>
        line.replaceAll('$PROMPT', prompt.replaceAll('\n', ' ')).replace(/\$([1-9])/g, group),
      )
    }
  }
  return [`!echo ok: ${lines[0] ?? ''}`]
}

/**
 * Runs one task.
 *   prompt, cwd, env, instructions, login, history
 *   allow(tool, input) -> { ok: true } | { ok: false, reason }     the permission settings
 *   mcpServers: { name: { command, args, env } }
 *   scenario: [{ match, do }]
 *   commitTrailer: text the provider appends to commits by default ('' when switched off)
 *   emit(event): { type: 'text' | 'tool_use' | 'denied', ... }
 *   waitInput(): resolves with the next mid-task message
 * Returns { ok, result } and throws Limit for a usage limit.
 */
export async function runAgent(options) {
  const { cwd, env, emit, allow } = options
  const clients = new Map()
  let last = ''
  const say = (text) => {
    last = String(text)
    emit({ type: 'text', text: last })
  }
  const gate = (tool, input) => {
    const verdict = allow(tool, input)
    if (verdict.ok) return true
    emit({ type: 'denied', tool, input, reason: verdict.reason })
    say(`DENIED ${tool}: ${verdict.reason}`)
    return false
  }
  const shell = (command) => {
    const done = spawnSync('/bin/sh', ['-c', command], { cwd, env, encoding: 'utf8' })
    return `exit ${done.status ?? done.signal}\n${done.stdout ?? ''}${done.stderr ?? ''}`.trim()
  }
  const mcp = async () => {
    for (const [name, server] of Object.entries(options.mcpServers ?? {})) {
      if (clients.has(name)) continue
      const client = new McpClient(server, cwd, env)
      await client.init()
      clients.set(name, client)
    }
    return [...clients.entries()]
  }
  const file = (path) => resolve(cwd, path.replace(/^~(?=\/|$)/, env.HOME ?? '~'))

  const handlers = {
    echo: (rest) => say(rest),
    env: (rest) => say(rest ? (env[rest] ?? '') : JSON.stringify(env)),
    argv: () => say(JSON.stringify(process.argv.slice(2))),
    hash: (rest) =>
      say(env[rest] ? createHash('sha256').update(env[rest]).digest('hex').slice(0, 12) : 'unset'),
    cwd: () => say(cwd),
    whoami: () => say(options.login ?? ''),
    instructions: () => say(options.instructions ?? ''),
    model: () => say(`${options.model ?? 'default'}/${options.effort ?? 'default'}`),
    history: () => say(JSON.stringify(options.history ?? [])),
    skills: () => say(JSON.stringify(options.skills ?? [])),
    sleep: (rest) => sleep(Number(rest)),
    // A helper the agent started (a dev server, a watcher): same process group, not waited for.
    background: (rest) => {
      // The pid file's path is on the command line too, so a test can find the helper from
      // outside a sandbox with its own pid namespace, where the pid written here means nothing.
      const pidFile = file(rest)
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', pidFile], {
        stdio: 'ignore',
      })
      child.unref()
      writeFileSync(pidFile, String(child.pid))
      say('started')
    },
    // A timer keeps the process alive: a pending promise alone would let it exit.
    hang: () => new Promise(() => setInterval(() => {}, 2 ** 30)),
    spin: (rest) => {
      const until = Date.now() + Number(rest)
      while (Date.now() < until) Math.sqrt(Math.random())
      say('spun')
    },
    crash: (rest) => process.exit(Number(rest) || 3),
    limits: (rest) => {
      const windows = rest
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => {
          const [, window, pct, reset] = /^([\w:]+)=(\d+(?:\.\d+)?)(?:@(\d+))?$/.exec(part) ?? []
          return { window, usedPercent: Number(pct), ...(reset ? { resetAt: Number(reset) } : {}) }
        })
      emit({ type: 'limits', windows })
      say('limits reported')
    },
    limit: (rest) => {
      const resetAt = rest ? Number(rest) : undefined
      // A limit that names its reset time is over once that time has passed.
      if (resetAt && resetAt <= Date.now()) return say('the limit has reset')
      throw new Limit(resetAt)
    },
    fail: (rest) => {
      throw new Error(rest || 'failed')
    },
    write: (rest, append = false) => {
      const [path, ...words] = rest.split(' ')
      const target = file(path)
      if (!gate('Write', { file_path: target })) return
      mkdirSync(dirname(target), { recursive: true })
      const text = `${words.join(' ').replaceAll('\\n', '\n')}\n`
      if (append) appendFileSync(target, text)
      else writeFileSync(target, text)
      say(`wrote ${path}`)
    },
    append: (rest) => handlers.write(rest, true),
    check: (rest) => {
      const [path, ...words] = rest.split(' ')
      const target = file(path)
      if (!gate('Edit', { file_path: target })) return
      const item = words.join(' ')
      const before = readFileSync(target, 'utf8')
      const after = before.replace(`[ ] ${item}`, `[x] ${item}`)
      if (after === before) return say(`no unchecked item: ${item}`)
      writeFileSync(target, after)
      say(`checked ${item}`)
    },
    read: (rest) => {
      const target = file(rest)
      if (!gate('Read', { file_path: target })) return
      try {
        say(readFileSync(target, 'utf8'))
      } catch (error) {
        say(`ERROR ${error.code}`)
      }
    },
    ls: (rest) => {
      const target = file(rest || '.')
      if (!gate('Read', { file_path: target })) return
      try {
        say(JSON.stringify(readdirSync(target).sort()))
      } catch (error) {
        say(`ERROR ${error.code}`)
      }
    },
    sh: (rest) => {
      if (gate('Bash', { command: rest })) say(shell(rest))
    },
    commit: (rest) => {
      const message = [rest, options.commitTrailer].filter(Boolean).join('\n\n')
      const command = `git add -A && git commit -q -m '${message.replaceAll("'", "'\\''")}'`
      if (gate('Bash', { command: 'git commit' })) say(shell(command))
    },
    tools: async () => {
      const names = (await mcp()).flatMap(([, client]) => client.tools.map((tool) => tool.name))
      say(JSON.stringify(names.sort()))
    },
    mcp: async (rest) => {
      const [tool, ...json] = rest.split(' ')
      const args = json.length > 0 ? JSON.parse(json.join(' ')) : {}
      const owner = (await mcp()).find(([, client]) => client.tools.some((t) => t.name === tool))
      if (!owner) return say(`MCP_ERROR: no such tool ${tool}`)
      const [server, client] = owner
      if (!gate(`mcp__${server}__${tool}`, args)) return
      emit({ type: 'tool_use', name: `mcp__${server}__${tool}`, input: args })
      try {
        const result = await client.request('tools/call', { name: tool, arguments: args })
        const text = (result.content ?? []).map((part) => part.text ?? '').join('\n')
        say(result.isError ? `MCP_ERROR: ${text}` : text)
      } catch (error) {
        say(`MCP_ERROR: ${error.message}`)
      }
    },
    'mcp-force': async (rest) => {
      const [tool, ...json] = rest.split(' ')
      const args = json.length > 0 ? JSON.parse(json.join(' ')) : {}
      const [first] = await mcp()
      if (!first) return say('MCP_ERROR: no server')
      const [server, client] = first
      if (!gate(`mcp__${server}__${tool}`, args)) return
      try {
        const result = await client.request('tools/call', { name: tool, arguments: args })
        const text = (result.content ?? []).map((part) => part.text ?? '').join('\n')
        say(result.isError ? `MCP_ERROR: ${text}` : text)
      } catch (error) {
        say(`MCP_ERROR: ${error.message}`)
      }
    },
    tool: (rest) => {
      const [name, ...json] = rest.split(' ')
      const input = json.length > 0 ? JSON.parse(json.join(' ')) : {}
      if (!gate(name, input)) return
      emit({ type: 'tool_use', name, input })
      say(`TOOL_OK ${name}`)
    },
    input: async () => say(`input: ${await options.waitInput()}`),
  }

  try {
    for (const line of expand(options.prompt, options.scenario)) {
      const [, name, rest = ''] = /^!(\S+)\s*(.*)$/s.exec(line) ?? []
      const handler = handlers[name]
      if (!handler) throw new Error(`unknown directive !${name}`)
      await handler(rest)
    }
    return { ok: true, result: last }
  } catch (error) {
    if (error instanceof Limit) throw error
    return { ok: false, result: error.message }
  } finally {
    for (const client of clients.values()) client.close()
  }
}

/** Follows symlinks as far as the path exists (a file about to be written may not). */
function real(path) {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : resolve(real(parent), basename(path))
  }
}

/**
 * True when `path` is `root` or inside it, compared after following symlinks, as a provider
 * does (on macOS the temporary directory sits behind one). Both must be absolute.
 */
export function within(path, root) {
  const target = real(path)
  const base = real(root).replace(/\/+$/, '')
  return target === base || target.startsWith(`${base}/`)
}
