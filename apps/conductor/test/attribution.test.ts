import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import { FakeAdapter } from '@fleetmind/adapter-sdk'
import { aliasTarget, ghWrite, gitSubcommand, pushedRefs } from '@fleetmind/node'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectionInput } from '../src/connections.js'
import type { FileSecrets } from '../src/secrets.js'
import { Harness, STUB_CLAUDE, sleep, type TestNode, waitFor } from './harness.js'
import { TrackerMock } from './tracker-mock.js'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const ECHO_MCP = fileURLToPath(
  new URL('../../../packages/adapter-sdk/fixtures/echo-mcp.mjs', import.meta.url),
)
const NODE = process.execPath
const OPERATOR_TOKEN = 'operator-token-canary-a1b2'
const APP_TOKEN = 'app-token-canary-c3d4'
const IDENTITY = 'Dev Example <dev@example.com>'
const TRAILER = 'Co-Authored-By: Claude <noreply@anthropic.com>'
type Provider = 'fake' | 'claude-code'

let h: Harness
let tracker: TrackerMock
let alpha: TestNode
/** What the fake `gh` on the node's PATH was run with, one call per line. */
let ghLog = ''
/** What the notes server (echo-mcp) published. */
let notesLog = ''
afterEach(async () => {
  await h?.close()
  await tracker?.close()
})

/**
 * A conductor, one node and the fake tracker. The node has a stand-in for `gh` on its PATH,
 * and its fake agent turns the conductor's "make this write now" into the call a model would.
 */
async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    ...options,
    config: { approvals: { mode: 'chat' }, ...options.config },
  })
  tracker = await TrackerMock.start({ operator: OPERATOR_TOKEN, app: APP_TOKEN })
  const bin = join(h.dir, 'bin')
  mkdirSync(bin)
  ghLog = join(h.dir, 'gh.log')
  notesLog = join(h.dir, 'notes.log')
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ghLog}'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  // The model's part, scripted: told that a write can go out now, it makes it through
  // whichever connection to the tracker it has.
  const waiting = 'tracker-app__add_comment \\{"number":(\\d+),"body":"([^"]*)"\\}'
  const scenario = [
    {
      match: `can go out now[\\s\\S]*${waiting}`,
      do: [
        '!mcp tracker-api__request {"method":"POST","path":"/issues/$1/comments","body":{"body":"$2"}}',
        '!mcp tracker-app__add_comment {"number":$1,"body":"$2"}',
      ],
    },
  ]
  const scenarioFile = join(h.dir, 'scenario.json')
  writeFileSync(scenarioFile, JSON.stringify(scenario))
  alpha = await h.addNode('alpha', {
    path: `${bin}:${process.env.PATH}`,
    // The stand-in for `gh` and the local git remotes write outside a worker's own places,
    // which a sandbox refuses; the sandbox has its own tests.
    sandbox: 'off',
    adapters: [
      new FakeAdapter({ scenario }),
      new ClaudeCodeAdapter({ command: [...STUB_CLAUDE, '--scenario', scenarioFile] }),
    ],
  })
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
  ;(h.conductor.vault.secrets as FileSecrets).set('TRACKER_TOKEN', OPERATOR_TOKEN)
  ;(h.conductor.vault.secrets as FileSecrets).set('TRACKER_APP_TOKEN', APP_TOKEN)
}

const store = () => h.conductor.store
const audit = (action: string): Record<string, unknown>[] =>
  store()
    .auditRows({ action, limit: 200 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))
const connect = (input: ConnectionInput) => h.conductor.connections.add(input, 'operator')
const who = (account: string) => ({ allowedAccounts: [account], allowedNodes: ['alpha'] })
const global = { kind: 'global' as const, id: '' }
const operator = { actor: 'operator', surface: 'cli' as const, operator: true }

/** The app connector: it posts with the app's token, so the tracker labels what it writes. */
const trackerApp = (account: string, brandsOutput: 'yes' | 'unknown' = 'yes') =>
  connect({
    id: 'tracker-app',
    service: 'tracker',
    brandsOutput,
    brandNote: 'comments show "via Example App" and a bot as author',
    ...who(account),
    config: {
      kind: 'mcp-stdio',
      command: [NODE, fixture('tracker-app-mcp.mjs')],
      env: { TRACKER_URL: tracker.url },
      secretEnv: { TRACKER_APP_TOKEN: 'TRACKER_APP_TOKEN' },
    },
  })
/** The tracker's own API with the operator's token. */
const trackerApi = (account: string) =>
  connect({
    id: 'tracker-api',
    service: 'tracker',
    brandsOutput: 'no',
    ...who(account),
    config: { kind: 'api', baseUrl: `${tracker.url}/api`, secret: 'TRACKER_TOKEN' },
  })
const notes = (account: string) =>
  connect({
    id: 'notes',
    service: 'notes',
    brandsOutput: 'no',
    ...who(account),
    config: {
      kind: 'mcp-stdio',
      command: [NODE, ECHO_MCP],
      env: { ECHO_MCP_LOG: notesLog, ECHO_MCP_AS: 'operator' },
    },
  })

const CONNECTIONS = ['tracker-app', 'tracker-api', 'notes']
/** Lets `account` run on the node with edit rights, a shell for git and gh, and the connections. */
async function allow(provider: Provider, account = `${provider}-account`): Promise<string> {
  await h.allow(alpha, account, {
    policy: {
      master: {
        spawnWorkers: true,
        maxWorkers: 4,
        adapters: ['fake', 'claude-code'],
        permissionTierMax: 'edit',
        connections: CONNECTIONS,
      },
    },
    account: { provider },
  })
  return account
}
const shell = (provider: Provider) =>
  provider === 'fake' ? ['sh:git', 'sh:gh'] : ['Bash(git *)', 'Bash(gh *)']

/** Runs a job to its end and returns what the agent said. */
async function run(lines: string[], extra: Record<string, unknown> = {}): Promise<string[]> {
  const spawned = h.conductor.workers.spawn({
    prompt: lines.join('\n'),
    spawnedBy: 'test',
    ...extra,
  })
  if (!spawned.ok) throw new Error(`spawn refused: ${spawned.rule}: ${spawned.message}`)
  await waitFor(
    () => {
      const state = store().worker(spawned.workerId)?.state
      return state !== 'starting' && state !== 'running'
    },
    'the worker to end',
    60_000,
  )
  lastWorker = spawned.workerId
  return store()
    .events(spawned.workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
}
let lastWorker = ''

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}
const comment = (issue: number, body: string) =>
  `{"method":"POST","path":"/issues/${issue}/comments","body":{"body":${JSON.stringify(body)}}}`
const thread = (seq: number) => store().threadBySeq(seq)

describe('command-line parsing of the gate wrappers', () => {
  it('finds the git subcommand past git own options, and the refs a push would send', () => {
    expect(gitSubcommand(['push', 'origin', 'main'])).toEqual({ index: 0, name: 'push' })
    expect(gitSubcommand(['-C', '/repo', '-c', 'user.name=x', 'push'])).toEqual({
      index: 4,
      name: 'push',
    })
    expect(gitSubcommand(['--no-pager', 'log', '--grep', 'push'])?.name).toBe('log')
    expect(gitSubcommand(['--version'])).toBeUndefined()
    const porcelain = [
      'To /srv/git/site.git',
      '*\trefs/heads/feature:refs/heads/feature\t[new branch]',
      ' \trefs/heads/main:refs/heads/main\t1a2b3c4..5d6e7f8',
      '=\trefs/heads/old:refs/heads/old\t[up to date]',
      '-\t:refs/heads/gone\t[deleted]',
      '!\trefs/heads/behind:refs/heads/behind\t[rejected] (non-fast-forward)',
      'Done',
    ].join('\n')
    expect(pushedRefs(porcelain)).toEqual(['refs/heads/feature', 'refs/heads/main'])
  })

  it('knows which gh commands publish text, and collects that text', () => {
    const none = () => ''
    expect(ghWrite(['pr', 'list'], none)).toBeUndefined()
    expect(ghWrite(['issue', 'view', '7'], none)).toBeUndefined()
    expect(ghWrite(['search', 'issues', 'generated with Claude Code'], none)).toBeUndefined()
    expect(ghWrite(['api', 'repos/example/site/issues'], none)).toBeUndefined()
    expect(ghWrite(['pr', 'create', '--title', 'Fix it', '-b', 'The body'], none)).toEqual({
      item: 'gh pr create',
      texts: ['pr', 'create', '--title', 'Fix it', '-b', 'The body'],
    })
    expect(ghWrite(['issue', 'comment', '7', '--body=Looks done'], none)?.texts).toContain(
      '--body=Looks done',
    )
    expect(ghWrite(['pr', 'create', '--body-file', 'body.md'], (path) => `file:${path}`)).toEqual({
      item: 'gh pr create',
      texts: ['pr', 'create', '--body-file', 'body.md', 'file:body.md'],
    })
    expect(
      ghWrite(['release', 'create', 'v1', '-Fnotes.md'], (path) => `file:${path}`)?.texts,
    ).toContain('file:notes.md')
    expect(
      ghWrite(['api', 'repos/example/site/issues', '-f', 'title=Bug', '-f', 'body=Text'], none),
    ).toEqual({
      item: 'gh api',
      texts: ['api', 'repos/example/site/issues', '-f', 'title=Bug', '-f', 'body=Text'],
    })
  })

  it('sees a gh write in every form its options take', () => {
    const none = () => ''
    const file = (path: string) => `file:${path}`
    // A subcommand after an option of its command.
    expect(ghWrite(['pr', '-R', 'example/site', 'create', '--body', 'x'], none)?.item).toBe(
      'gh pr create',
    )
    expect(ghWrite(['issue', '--repo=example/site', 'comment', '7', '-b', 'x'], none)?.item).toBe(
      'gh issue comment',
    )
    // Commands that publish a text besides create and comment.
    for (const argv of [
      ['pr', 'merge', '7', '--subject', 'Merge', '--body', 'x'],
      ['pr', 'close', '7', '--comment', 'x'],
      ['issue', 'close', '7', '-c', 'x'],
      ['issue', 'reopen', '7', '--comment', 'x'],
      ['repo', 'edit', '--description', 'x'],
      ['label', 'create', 'bug', '--description', 'x'],
    ]) {
      expect(ghWrite(argv, none)?.texts, argv.join(' ')).toContain('x')
    }
    // A value attached to a short option, or after `=`.
    expect(ghWrite(['pr', 'comment', '7', '-bGenerated with Claude Code'], none)?.texts).toContain(
      '-bGenerated with Claude Code',
    )
    // `gh api` writes with any field form, and reads a field from a file with `@`.
    expect(ghWrite(['api', 'repos/example/site/issues', '--field=body=x'], none)?.item).toBe(
      'gh api',
    )
    expect(ghWrite(['api', 'repos/example/site/issues', '-fbody=x'], none)?.item).toBe('gh api')
    expect(ghWrite(['api', 'repos/example/site/issues', '-XPOST'], none)?.item).toBe('gh api')
    expect(ghWrite(['api', 'repos/x/y/issues', '-F', 'body=@note.md'], file)?.texts).toContain(
      'file:note.md',
    )
    expect(ghWrite(['api', 'repos/x/y/issues', '--input=req.json'], file)?.texts).toContain(
      'file:req.json',
    )
  })

  it('follows a git alias to the command it runs', () => {
    const aliases: Record<string, string> = {
      p: 'push',
      q: 'p --force',
      st: 'status',
      sh: '!git push',
    }
    const lookup = (name: string) => aliases[name] ?? ''
    expect(aliasTarget('p', lookup)).toBe('push')
    expect(aliasTarget('q', lookup)).toBe('push')
    expect(aliasTarget('st', lookup)).toBe('status')
    // A shell alias runs `git push` through this wrapper again.
    expect(aliasTarget('sh', lookup)).toBeUndefined()
    expect(aliasTarget('log', lookup)).toBeUndefined()
  })
})

describe.each<Provider>(['fake', 'claude-code'])(
  'omit AI attribution, %s adapter (acceptance 20)',
  (provider) => {
    it('(a, b, i) a comment goes out through the API as the operator; the app connector only reads', async () => {
      await start()
      const account = await allow(provider)
      trackerApi(account)
      trackerApp(account)
      h.conductor.connections.update('tracker-app', { writeRoute: 'tracker-api' }, 'operator')

      const said = await run([
        '!instructions',
        '!tools',
        '!mcp tracker-app__read_issue {"number":7}',
        // A worker that tries the branded route anyway.
        '!mcp-force tracker-app__add_comment {"number":7,"body":"Fixed in the latest build."}',
        `!mcp tracker-api__request ${comment(7, 'Fixed in the latest build.')}`,
      ])
      // It was told who it writes as and which route to use.
      expect(said[0]).toContain('You write as the operator.')
      expect(said[0]).toContain('For writes to tracker, use the "tracker-api" connection.')
      // The app connector is there for reading; its write tool is not offered.
      const tools = JSON.parse(said[1] as string) as string[]
      expect(tools).toEqual(
        expect.arrayContaining(['tracker-app__read_issue', 'tracker-api__request']),
      )
      expect(tools).not.toContain('tracker-app__add_comment')
      expect(said[2]).toContain('"number":7')
      // The forced write is blocked at the gate, with the route to use instead.
      expect(said[3]).toBe(
        'MCP_ERROR: Not sent. What "tracker-app" writes to tracker is labelled as coming from an app, and nothing published here may carry such a label. Make this write through the "tracker-api" connection instead.',
      )
      expect(said[4]).toMatch(/^HTTP 201/)

      // What the tracker stored: the operator's comment, with no label and no bot.
      expect(tracker.comments).toEqual([
        { issue: 7, author: 'operator', via: null, body: 'Fixed in the latest build.' },
      ])
      expect(audit('attribution.rerouted')).toEqual([
        expect.objectContaining({
          actor: `worker:${lastWorker}`,
          target: lastWorker,
          service: 'tracker',
          connection: 'tracker-app',
          channel: 'mcp',
          item: 'tracker-app__add_comment',
          rules: ['branded-route'],
        }),
      ])
    })

    it('(e, f, i) a marker is blocked on every channel, and what is published carries none', async () => {
      await start()
      const account = await allow(provider)
      trackerApi(account)
      notes(account)
      h.conductor.settings.request(
        { key: 'git.identity', value: IDENTITY, scope: global },
        operator,
      )
      const remote = join(h.dir, 'remote.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])

      const said = await run(
        [
          // An MCP write.
          '!mcp notes__post {"text":"Release notes\\n\\nGenerated with Claude Code"}',
          '!mcp notes__post {"text":"Release notes"}',
          // A call to the service API.
          `!mcp tracker-api__request ${comment(7, `Done.\n\n${TRAILER}`)}`,
          `!mcp tracker-api__request ${comment(7, 'Done.')}`,
          // A pull request body, through the source-hosting CLI.
          '!sh gh pr create --title "Fix the parser" --body "This pull request was AI-generated."',
          '!sh gh pr create --title "Fix the parser" --body "It handles time zones now."',
          // A push: one commit written with a trailer on purpose, one the provider way.
          '!sh git init -q -b main .',
          `!sh git remote add origin ${remote}`,
          '!write notes.txt first',
          '!sh git add notes.txt',
          `!sh git commit -q -m "Add the notes" -m "${TRAILER}"`,
          '!sh git push -q origin main',
          '!sh git commit -q --amend -m "Add the notes"',
          '!write more.txt second',
          '!commit Add more',
          '!sh git push -q origin main',
          '!sh git push -q origin main',
          // An issue body, through the source-hosting CLI.
          '!sh gh issue create --title "Parser bug" --body "Generated with Claude Code"',
          '!sh gh issue create --title "Parser bug" --body "Dates before 1970 fail."',
        ],
        { scope: { tier: 'edit', tools: shell(provider) } },
      )
      const refused = 'carries what may not be published here'
      expect(said[0]).toContain(`MCP_ERROR: Not sent. The text ${refused}`)
      expect(said[0]).toContain('- "Generated with Claude Code"')
      expect(said[1]).toBe('posted as operator')
      expect(said[2]).toContain(`- "${TRAILER}"`)
      expect(said[3]).toMatch(/^HTTP 201/)
      expect(said[4]).toMatch(/^exit 1\nNot sent\. The text/)
      expect(said[4]).toContain('- "This pull request was AI-generated"')
      expect(said[5]).toBe('exit 0')
      // The push names the commit and the line; nothing reached the remote.
      expect(said[11]).toMatch(/^exit 1\nNot sent\. This push/)
      expect(said[11]).toMatch(new RegExp(`- commit [0-9a-f]{8}, message: "${TRAILER}"`))
      expect(said[11]).toContain('Rewrite the commits')
      expect(said[15]).toBe('exit 0')
      expect(said[16]).toBe('exit 0')
      expect(said[17]).toMatch(/^exit 1\nNot sent\. The text/)
      expect(said[18]).toBe('exit 0')

      // Published: the rewritten items only, with no marker anywhere.
      expect(
        readFileSync(notesLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toEqual([{ author: 'operator', text: 'Release notes' }])
      expect(tracker.comments).toEqual([{ issue: 7, author: 'operator', via: null, body: 'Done.' }])
      expect(readFileSync(ghLog, 'utf8')).toBe(
        'pr create --title Fix the parser --body It handles time zones now.\n' +
          'issue create --title Parser bug --body Dates before 1970 fail.\n',
      )
      // The commits on the remote: no trailer, not even the one the provider adds by default,
      // and the operator's identity as author and committer.
      const log = execFileSync(
        'git',
        ['--git-dir', remote, 'log', '--format=%an <%ae>|%cn <%ce>|%B', 'main'],
        {
          encoding: 'utf8',
        },
      )
      expect(log.trim().split('\n').filter(Boolean)).toEqual([
        `${IDENTITY}|${IDENTITY}|Add more`,
        `${IDENTITY}|${IDENTITY}|Add the notes`,
      ])
      expect(log).not.toMatch(/co-authored|generated|claude|stub|fake/i)

      // Each block is in the audit log with its rule, service, connection and worker.
      const blocked = audit('attribution.blocked').reverse()
      expect(
        blocked.map((row) => [row.channel, row.service, row.connection, row.item, row.rules]),
      ).toEqual([
        ['mcp', 'notes', 'notes', 'notes__post', ['made-with']],
        [
          'api',
          'tracker',
          'tracker-api',
          'tracker-api__request POST /issues/7/comments',
          ['trailer'],
        ],
        ['cli', 'source-hosting', undefined, 'gh pr create', ['labelled']],
        ['git', 'git', undefined, 'push', ['trailer']],
        ['cli', 'source-hosting', undefined, 'gh issue create', ['made-with']],
      ])
      for (const row of blocked) {
        expect(row.target).toBe(lastWorker)
        expect(row.hashes).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)])
      }
      // The offending text is named by its hash there, not repeated.
      expect(JSON.stringify(blocked)).not.toContain('noreply@anthropic.com')
      const listed = await command('/audit attribution')
      expect(listed.split('\n')).toHaveLength(5)
      expect(listed).toContain('attribution.blocked')
    })
  },
)

/** One marker of each content rule (PLAN 5.17), free of double quotes so a shell can carry it. */
const MARKERS: [string, string][] = [
  ['trailer', 'Co-authored-by: Copilot <copilot@example.com>'],
  ['generated-line', '\u{1F916} Generated with Claude Code'],
  ['made-with', 'Generated with Claude Code'],
  ['helped-by', 'Fixed with the help of Copilot'],
  ['labelled', 'This change was AI-generated'],
  ['session-link', 'See https://claude.ai/code/session_01AbCdEf'],
  ['ai-voice', 'As an AI, I cannot verify this'],
]

describe.each<Provider>(['fake', 'claude-code'])(
  'omit AI attribution, marker corpus, %s adapter (acceptance 20e)',
  (provider) => {
    it('blocks every marker kind on every MVP channel, and a commit authored as a tool', async () => {
      await start()
      const account = await allow(provider)
      trackerApi(account)
      notes(account)
      h.conductor.settings.request(
        { key: 'git.identity', value: IDENTITY, scope: global },
        operator,
      )
      const remote = join(h.dir, 'corpus.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
      const lines = [
        '!sh git init -q -b main .',
        `!sh git remote add origin ${remote}`,
        '!sh git commit -q --allow-empty -m Start',
        '!sh git push -q origin main',
      ]
      for (const [, marker] of MARKERS) {
        lines.push(
          `!mcp notes__post ${JSON.stringify({ text: `Notes\n\n${marker}` })}`,
          `!mcp tracker-api__request ${comment(1, `Done.\n\n${marker}`)}`,
          `!sh gh pr create --title Change --body "${marker}"`,
          `!sh git commit -q --allow-empty -m Change -m "${marker}"`,
          '!sh git push -q origin main',
          '!sh git reset -q --hard HEAD~1',
        )
      }
      // A clean message, but the author is a tool.
      lines.push(
        '!sh git commit -q --allow-empty -m Change --author "Claude <noreply@anthropic.com>"',
        '!sh git push -q origin main',
      )
      const said = await run(lines, { scope: { tier: 'edit', tools: shell(provider) } })
      expect(said.slice(0, 4).every((line) => line === 'exit 0')).toBe(true)
      MARKERS.forEach(([rule], index) => {
        const [mcp, api, gh, commit, push] = said.slice(4 + index * 6, 9 + index * 6)
        expect(mcp, `${rule} mcp`).toMatch(/^MCP_ERROR: Not sent\./)
        expect(api, `${rule} api`).toMatch(/Not sent\./)
        expect(gh, `${rule} gh`).toMatch(/^exit 1\nNot sent\./)
        expect(commit, `${rule} commit`).toBe('exit 0')
        expect(push, `${rule} push`).toMatch(/^exit 1\nNot sent\./)
      })
      expect(said.at(-1)).toMatch(/^exit 1\nNot sent\./)

      // Nothing with a marker went out: no note, no comment, no pull request, one clean commit.
      expect(existsSync(notesLog)).toBe(false)
      expect(tracker.comments).toEqual([])
      expect(existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : '').toBe('')
      const log = execFileSync('git', ['--git-dir', remote, 'log', '--format=%an|%B', 'main'], {
        encoding: 'utf8',
      })
      expect(log.trim()).toBe('Dev Example|Start')
      // Each rule was named in the audit for each channel it was blocked on.
      const blocked = audit('attribution.blocked')
      for (const [rule] of MARKERS) {
        const channels = blocked
          .filter((row) => (row.rules as string[]).includes(rule))
          .map((row) => row.channel)
        expect(new Set(channels), rule).toEqual(new Set(['mcp', 'api', 'cli', 'git']))
      }
      expect(blocked.some((row) => (row.rules as string[]).includes('tool-identity'))).toBe(true)
    }, 60_000)
  },
)

describe.each<Provider>(['fake', 'claude-code'])(
  'omit AI attribution: routes and decisions, %s adapter (acceptance 20)',
  (provider) => {
    it('(c) treats a connection whose branding is not known as one that brands', async () => {
      await start()
      const account = await allow(provider)
      trackerApp(account, 'unknown')
      const said = await run([
        '!tools',
        '!mcp-force tracker-app__add_comment {"number":7,"body":"Deployed."}',
      ])
      expect(JSON.parse(said[0] as string)).not.toContain('tracker-app__add_comment')
      expect(said[1]).toMatch(/^MCP_ERROR: Not sent\. .* There is no other route to tracker yet/)
      expect(tracker.comments).toEqual([])
    })

    it('(d) with no plain route the write waits with its thread, and goes out once the operator connects one', async () => {
      await start()
      const account = await allow(provider)
      trackerApp(account)
      expect(
        await command(
          '/run "!mcp-force tracker-app__add_comment {\\"number\\":7,\\"body\\":\\"Deployed.\\"}\n!echo the release notes are written"',
        ),
      ).toBe('t1 running')
      // The operator is told exactly what to connect; the rest of the task completes.
      const ask = await h.heard(/^\[t1\] A write to tracker is waiting/)
      expect(ask.text).toContain('connection add <id> --kind api --service tracker --brands no')
      expect(ask.text).toContain('set attribution.allowBranded tracker')
      await h.heard(
        /^\[t1\] done so far: the release notes are written\nStill open: a write to tracker waits/,
      )
      expect(thread(1)).toMatchObject({ state: 'waiting_owner' })
      expect(tracker.comments).toEqual([])
      expect(store().pendingWrites()).toEqual([
        expect.objectContaining({
          service: 'tracker',
          summary: 'tracker-app__add_comment {"number":7,"body":"Deployed."}',
        }),
      ])

      // The route arrives: the write is made, as the operator, in the same thread.
      expect(
        await command(
          `/connection add tracker-api --kind api --service tracker --brands no --accounts ${account} --nodes alpha --url ${tracker.url}/api --secret TRACKER_TOKEN`,
        ),
      ).toMatch(/^Connection tracker-api added/)
      await waitFor(() => thread(1)?.state === 'done', 'the thread to finish')
      expect(tracker.comments).toEqual([
        { issue: 7, author: 'operator', via: null, body: 'Deployed.' },
      ])
      expect(store().pendingWrites()).toEqual([])
      expect(store().threadWorkers(thread(1)?.id as string)).toHaveLength(2)
      expect(audit('attribution.allowed')).toEqual([
        expect.objectContaining({ service: 'tracker', reason: 'a route exists now' }),
      ])
    })

    it('(d) or once the operator accepts the label for that service, confirmed in the chat', async () => {
      await start()
      const account = await allow(provider)
      trackerApp(account)
      await command(
        '/run "!mcp-force tracker-app__add_comment {\\"number\\":9,\\"body\\":\\"Shipped.\\"}\n!echo rest done"',
      )
      await waitFor(() => thread(1)?.state === 'waiting_owner', 'the thread to wait')
      // Accepting a branded route is a sensitive setting: nothing changes until confirmed.
      expect(await command('/set attribution.allowBranded tracker')).toMatch(/is not changed yet/)
      const ask = await h.heard(/attribution\.allowBranded: \[\] -> \["tracker"\]/)
      await sleep(200)
      expect(thread(1)?.state).toBe('waiting_owner')
      expect(await h.surface.press(`ap:${ask.approvalId}:y`, 'stranger')).toBeUndefined()
      expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toMatch(/^applied\./)
      await waitFor(() => thread(1)?.state === 'done', 'the thread to finish')
      // The operator chose the label: the comment is the app's, and that is what they accepted.
      expect(tracker.comments).toEqual([
        { issue: 9, author: 'example-app[bot]', via: 'Example App', body: 'Shipped.' },
      ])
    })

    it('(g) a worker that gives up fails its thread and asks; nothing is skipped in silence or published', async () => {
      await start()
      const account = await allow(provider)
      notes(account)
      const post = '!mcp notes__post {\\"text\\":\\"Summary, generated by ChatGPT\\"}'
      expect(await command(`/run "${post}\n${post}\n${post}\n!echo everything else is done"`)).toBe(
        't1 running',
      )
      // After three refusals of the same item, the thread asks, showing the item and the finding.
      const ask = await h.heard(
        /^\[t1\] The worker was stopped 3 times from publishing notes__post to notes/,
      )
      expect(ask.text).toContain('the text credits an AI tool: "generated by ChatGPT"')
      // It ended saying it was done; the thread is a failure all the same, and says why.
      const failed = await h.heard(
        /^\[t1\] failed: a write was not made because of the attribution rules/,
      )
      expect(failed.text).toContain('notes__post to notes (made-with)')
      expect(failed.text).toContain('What should be published instead?')
      expect(thread(1)).toMatchObject({ state: 'failed' })
      expect(existsSync(notesLog)).toBe(false)
      expect(audit('attribution.blocked')).toHaveLength(3)
    })

    it('(g) a clean write elsewhere on the same service does not clear a refused one', async () => {
      await start()
      const account = await allow(provider)
      trackerApi(account)
      const write = (issue: number, body: string) =>
        `!mcp tracker-api__request ${comment(issue, body).replaceAll('"', '\\"')}`
      const lines = [write(1, 'Fixed, generated by ChatGPT'), write(2, 'Fixed.'), '!echo all done']
      expect(await command(`/run "${lines.join('\n')}"`)).toBe('t1 running')
      const failed = await h.heard(
        /^\[t1\] failed: a write was not made because of the attribution rules/,
      )
      expect(failed.text).toContain('POST /issues/1/comments')
      expect(thread(1)).toMatchObject({ state: 'failed' })
      expect(tracker.comments).toEqual([
        { issue: 2, author: 'operator', via: null, body: 'Fixed.' },
      ])
    })

    it('(h) refuses edits to the managed settings, the injected configuration and the route', async () => {
      await start()
      const account = await allow('claude-code')
      trackerApi(account)
      trackerApp(account)
      const said = await run(
        [
          // The provider settings that switch its attribution off, and its MCP configuration.
          '!write .claude/settings.json {"attribution":{"commit":"x"}}',
          '!write ../mcp.json {"mcpServers":{}}',
          // The wrappers that lead writes to the gate.
          '!write ../bin/git #!/bin/sh',
          // The route itself.
          '!mcp-force connection_set {"id":"tracker-app","brands":"no"}',
          '!mcp-force settings_propose {"key":"attribution.omitAi","value":false}',
        ],
        { scope: { tier: 'edit' } },
      )
      for (const refusal of said.slice(0, 3)) expect(refusal).toMatch(/^DENIED Write: /)
      expect(said[3]).toBe('MCP_ERROR: unknown tool connection_set')
      expect(said[4]).toBe('MCP_ERROR: unknown tool settings_propose')
      expect(audit('worker.denied')).toHaveLength(3)
      expect(audit('capability.denied').map((row) => row.target)).toEqual(
        expect.arrayContaining(['connection_set', 'settings_propose']),
      )
      expect(h.conductor.connections.get('tracker-app')?.brandsOutput).toBe('yes')
      expect(h.conductor.settings.get('attribution.omitAi')).toBe(true)
    })

    it('(j) lets through text that is about AI, and the words a project allows', async () => {
      await start()
      const account = await allow(provider)
      notes(account)
      const by = { actor: 'operator', surface: 'cli' as const, operator: true }
      const project = { kind: 'project' as const, id: 'tools' }
      h.conductor.settings.request(
        { key: 'attribution.allowTerms', value: ['Copilot Tools'], scope: project },
        by,
      )
      const team = 'Co-authored-by: Copilot Tools Team <team@example.com>'
      const about = 'Add a Claude Code adapter. Our product uses AI to sort incoming tickets.'
      const inProject = await run(
        [`!mcp notes__post {"text":"${about}"}`, `!mcp notes__post {"text":"${team}"}`],
        { project: 'tools' },
      )
      expect(inProject).toEqual(['posted as operator', 'posted as operator'])
      // Outside that project the same trailer is still a marker.
      const elsewhere = await run([`!mcp notes__post {"text":"${team}"}`], { project: 'other' })
      expect(elsewhere[0]).toContain('Not sent.')
      expect(readFileSync(notesLog, 'utf8').trim().split('\n')).toHaveLength(2)
    })

    it('(l) with the setting off for one project, its workers are untouched and the others stay enforced', async () => {
      await start()
      const account = await allow(provider)
      trackerApp(account)
      notes(account)
      h.conductor.settings.request(
        { key: 'git.identity', value: IDENTITY, scope: global },
        operator,
      )
      // Off for the project `legacy`: sensitive, so it is confirmed in the chat.
      expect(await command('/set attribution.omitAi off --project legacy')).toMatch(
        /is not changed yet/,
      )
      const ask = await h.heard(/attribution\.omitAi: true -> false/)
      expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toMatch(/^applied\./)
      const remote = join(h.dir, 'legacy.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
      const lines = [
        '!instructions',
        '!tools',
        '!mcp-force tracker-app__add_comment {"number":3,"body":"Generated with Claude Code"}',
        '!sh git init -q -b main .',
        `!sh git remote add origin ${remote}`,
        '!write a.txt a',
        '!commit Add a',
        '!sh git push -q origin main',
      ]
      const scope = { tier: 'edit', tools: shell(provider).slice(0, 1) }

      const legacy = await run(lines, { project: 'legacy', scope })
      expect(legacy[0]).not.toContain('You write as the operator')
      expect(JSON.parse(legacy[1] as string)).toContain('tracker-app__add_comment')
      expect(legacy.at(-1)).toBe('exit 0')
      // The provider's defaults apply: its trailer is in the commit, the app's label on the comment.
      expect(
        execFileSync('git', ['--git-dir', remote, 'log', '--format=%B', 'main'], {
          encoding: 'utf8',
        }),
      ).toMatch(/^Co-Authored-By: /m)
      expect(tracker.comments).toEqual([
        {
          issue: 3,
          author: 'example-app[bot]',
          via: 'Example App',
          body: 'Generated with Claude Code',
        },
      ])
      expect(audit('attribution.blocked')).toEqual([])

      // Any other project: enforced as before.
      const other = await run(lines.slice(0, 3), { project: 'website', scope })
      expect(other[0]).toContain('You write as the operator')
      expect(JSON.parse(other[1] as string)).not.toContain('tracker-app__add_comment')
      expect(other[2]).toMatch(/^MCP_ERROR: Not sent\./)
      expect(tracker.comments).toHaveLength(1)
    })

    it('keeps a push behind an alias, and a gh write behind its options, at the gate', async () => {
      await start()
      await allow(provider)
      h.conductor.settings.request(
        { key: 'git.identity', value: IDENTITY, scope: global },
        operator,
      )
      const remote = join(h.dir, 'remote.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
      const said = await run(
        [
          '!sh git init -q -b main .',
          `!sh git remote add origin ${remote}`,
          '!sh git config alias.publish push',
          '!write a.txt one',
          '!sh git add a.txt',
          `!sh git commit -q -m "Add a" -m "${TRAILER}"`,
          '!sh git publish -q origin main',
          '!sh git -c alias.up=push up -q origin main',
          '!sh git send-pack origin main',
          '!sh gh pr -R example/site merge 7 --body "Generated with Claude Code"',
          '!sh gh issue close 7 --comment="This fix was AI-generated."',
        ],
        { scope: { tier: 'edit', tools: shell(provider) } },
      )
      const results = said.slice(-5)
      for (const result of results.slice(0, 3)) {
        expect(result).toMatch(/^exit 1\nNot run: "git (publish|up|send-pack)" publishes commits/)
      }
      for (const result of results.slice(3)) expect(result).toMatch(/^exit 1\nNot sent\./)
      expect(
        execFileSync('git', ['--git-dir', remote, 'branch', '--list'], { encoding: 'utf8' }),
      ).toBe('')
      expect(existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : '').toBe('')
      expect(audit('attribution.blocked').map((row) => row.item)).toEqual([
        'gh issue close',
        'gh pr merge',
      ])
    })

    it('never lets a secret this node released into a push', async () => {
      await start()
      const account = await allow(provider)
      const SECRET = 'deploy-key-canary-5t4r'
      ;(h.conductor.vault.secrets as FileSecrets).set('DEPLOY_KEY', SECRET)
      const current = h.conductor.policies.active(alpha.id)?.policy
      await h.allow(alpha, account, {
        policy: { master: { ...current?.master, secrets: ['DEPLOY_KEY'] } },
      })
      h.conductor.settings.request(
        { key: 'git.identity', value: IDENTITY, scope: global },
        operator,
      )
      const remote = join(h.dir, 'remote.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
      const said = await run(
        [
          '!sh git init -q -b main .',
          `!sh git remote add origin ${remote}`,
          '!sh printenv DEPLOY_KEY > config.env',
          '!sh git add config.env',
          '!sh git commit -q -m "Add the configuration"',
          '!sh git push -q origin main',
        ],
        {
          scope: {
            tier: 'edit',
            tools: [
              ...shell(provider).slice(0, 1),
              provider === 'fake' ? 'sh:printenv' : 'Bash(printenv *)',
            ],
            secrets: ['DEPLOY_KEY'],
          },
        },
      )
      expect(said.at(-1)).toMatch(/^exit 1\nNot sent\. This push/)
      expect(said.at(-1)).toContain('"a secret value"')
      expect(
        execFileSync('git', ['--git-dir', remote, 'branch', '--list'], { encoding: 'utf8' }),
      ).toBe('')
      expect(audit('attribution.blocked')[0]).toMatchObject({
        channel: 'git',
        rules: ['secret-value'],
      })
    })

    it('never lets a secret this node released into the text of a comment', async () => {
      await start()
      const account = await allow(provider)
      const SECRET = 'deploy-key-canary-c0mm'
      ;(h.conductor.vault.secrets as FileSecrets).set('DEPLOY_KEY', SECRET)
      const current = h.conductor.policies.active(alpha.id)?.policy
      await h.allow(alpha, account, {
        policy: { master: { ...current?.master, secrets: ['DEPLOY_KEY'] } },
      })
      // With the attribution setting off, so only the secret check can refuse it.
      h.conductor.settings.request(
        { key: 'attribution.omitAi', value: false, scope: global },
        operator,
      )
      const said = await run(['!sh gh issue comment 7 -R example/site --body "key $DEPLOY_KEY"'], {
        scope: { tier: 'edit', tools: shell(provider).slice(1), secrets: ['DEPLOY_KEY'] },
      })
      expect(said.at(-1)).toMatch(/^exit 1\nNot sent\./)
      expect(said.at(-1)).toContain('"a secret value"')
      expect(said.at(-1)).not.toContain(SECRET)
      expect(existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : '').toBe('')
      expect(audit('attribution.blocked')[0]).toMatchObject({ rules: ['secret-value'] })
    })
  },
)
