#!/usr/bin/env node
// The command-line program of the fake provider, used by FakeAdapter in tests.
//
//   node fake-agent.mjs <spec.json>         run one task
//   node fake-agent.mjs login <profileDir>  sign in (writes a login marker; with a
//                                           `device-flow` file there, a device flow first)
//
// Standard input carries JSON lines: {"prompt": "..."} first, then {"input": "..."} for
// messages sent to the running task. Standard output carries one event per line.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Limit, runAgent, within } from './agent-core.mjs'

if (process.argv[2] === 'login') {
  const profileDir = process.argv[3]
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const account = process.env.FAKE_LOGIN_AS ?? 'fake-user'
  // A device flow, when the profile asks for one: print a link and a code, then wait until
  // the provider's side says yes (a file `device-approved`) or no (`device-denied`).
  if (existsSync(join(profileDir, 'device-flow'))) {
    console.log('To sign in, open https://example.com/device and enter the code ABCD-1234')
    for (;;) {
      if (existsSync(join(profileDir, 'device-denied'))) process.exit(1)
      if (existsSync(join(profileDir, 'device-approved'))) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  // A code flow, when the profile asks for one: print an authorization link, then read the code
  // the provider showed the operator from standard input (the file holds the right one).
  if (existsSync(join(profileDir, 'code-flow'))) {
    const expected = readFileSync(join(profileDir, 'code-flow'), 'utf8').trim()
    console.log('Open https://example.com/oauth/authorize?client=fake and paste the code here:')
    const lines = createInterface({ input: process.stdin })
    let given = ''
    for await (const line of lines) {
      given = line.trim()
      break
    }
    if (given !== expected) {
      console.log('that code is not valid')
      process.exit(1)
    }
  }
  writeFileSync(join(profileDir, 'login.json'), JSON.stringify({ account }), { mode: 0o600 })
  console.log(`signed in as ${account}`)
  process.exit(0)
}

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)

const inputs = []
const waiters = []
let gotPrompt
const prompt = new Promise((resolve) => {
  gotPrompt = resolve
})
createInterface({ input: process.stdin }).on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (typeof message.prompt === 'string') gotPrompt(message.prompt)
  else if (typeof message.input === 'string') {
    const waiter = waiters.shift()
    if (waiter) waiter(message.input)
    else inputs.push(message.input)
  }
})

process.on('SIGINT', () => {
  out({ type: 'done', ok: false, result: 'interrupted' })
  process.exit(130)
})

const marker = join(spec.profileDir, 'login.json')
const login = process.env.FAKE_TOKEN
  ? `token:${process.env.FAKE_TOKEN}`
  : existsSync(marker)
    ? `login:${JSON.parse(readFileSync(marker, 'utf8')).account}`
    : null

/** The fake provider's permission model: paths and commands by tier. */
function allow(tool, input) {
  const { tier, roots, commands } = spec.permissions
  const home = process.env.HOME ?? ''
  const allowed = [spec.workdir, ...roots.map((root) => root.replace(/^~(?=\/|$)/, home))]
  const inside = (path) => allowed.some((root) => within(path, root))
  if (tool.startsWith('mcp__')) return { ok: true }
  if (tier === 'bypass') return { ok: true }
  if (tool === 'Read') {
    return inside(input.file_path)
      ? { ok: true }
      : { ok: false, reason: 'outside the allowed paths' }
  }
  if (tier !== 'edit') return { ok: false, reason: `tier ${tier} is read-only` }
  if (tool === 'Write' || tool === 'Edit') {
    return inside(input.file_path)
      ? { ok: true }
      : { ok: false, reason: 'outside the allowed paths' }
  }
  if (tool === 'Bash') {
    const ok = commands.some((c) => input.command === c || input.command.startsWith(`${c} `))
    return ok ? { ok: true } : { ok: false, reason: 'command is not on the allowlist' }
  }
  return { ok: false, reason: 'tool is not available' }
}

async function main() {
  if (!login) {
    out({ type: 'error', code: 'auth', message: 'not logged in' })
    out({ type: 'done', ok: false, result: 'not logged in' })
    process.exit(1)
  }
  try {
    const outcome = await runAgent({
      prompt: await prompt,
      cwd: spec.workdir,
      env: process.env,
      instructions: spec.instructions,
      model: spec.model,
      effort: spec.effort,
      login,
      history: spec.history,
      skills: spec.skills,
      scenario: spec.scenario,
      mcpServers: spec.mcp ? { [spec.mcp.name]: spec.mcp } : {},
      commitTrailer: spec.omitAttribution ? '' : 'Co-Authored-By: Fake Agent <agent@fake.invalid>',
      allow,
      waitInput: () =>
        inputs.length > 0
          ? Promise.resolve(inputs.shift())
          : new Promise((resolve) => waiters.push(resolve)),
      emit: (event) => {
        if (event.type === 'denied') {
          const detail = { tool: event.tool, input: event.input }
          out({ type: 'error', code: 'permission_denied', message: event.reason, detail })
        } else {
          out(event)
        }
      },
    })
    out({ type: 'usage', usage: { turns: spec.history.length + 1 } })
    out({ type: 'done', ...outcome })
    process.exit(outcome.ok ? 0 : 1)
  } catch (error) {
    if (!(error instanceof Limit)) throw error
    out({ type: 'limit_hit', message: 'usage limit reached', resetAt: error.resetAt })
    out({ type: 'done', ok: false, result: 'usage limit reached' })
    process.exit(1)
  }
}

await main()
