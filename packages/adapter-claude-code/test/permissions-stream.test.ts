import type { BotEvent } from '@fleetmind/adapter-sdk'
import { Scope } from '@fleetmind/protocol'
import { describe, expect, it } from 'vitest'
import { claudePermissions, interpret, type StreamState } from '../src/index.js'

const scope = (input: Record<string, unknown> = {}) => Scope.parse(input)

describe('claudePermissions', () => {
  it('strict (the default): read-only tools, nothing to ask, no way up', () => {
    expect(claudePermissions(scope())).toEqual({
      mode: 'dontAsk',
      restricted: true,
      tools: ['Read', 'Glob', 'Grep'],
      settings: {
        permissions: {
          allow: ['Read(./**)', 'mcp__fleetmind'],
          deny: ['Bash', 'Edit', 'Write', 'NotebookEdit'],
          defaultMode: 'dontAsk',
          disableBypassPermissionsMode: 'disable',
        },
      },
    })
  })

  it('edit: file edits in the working directory and roots, plus allowlisted commands', () => {
    const permissions = claudePermissions(
      scope({
        tier: 'edit',
        fsRoots: ['/srv/projects/app', '~/work'],
        network: ['git.example.com'],
        tools: ['Bash(git status *)', 'mcp__fleetmind__search'],
      }),
    )
    expect(permissions.mode).toBe('acceptEdits')
    expect(permissions.restricted).toBe(true)
    expect(permissions.tools).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch'])
    expect(permissions.settings.permissions.allow).toEqual([
      'Read(./**)',
      'Read(//srv/projects/app/**)',
      'Read(~/work/**)',
      'Edit(./**)',
      'Write(./**)',
      'Edit(//srv/projects/app/**)',
      'Write(//srv/projects/app/**)',
      'Edit(~/work/**)',
      'Write(~/work/**)',
      'Bash(git status *)',
      'mcp__fleetmind__search',
      'WebFetch(domain:git.example.com)',
      'mcp__fleetmind',
    ])
    expect(permissions.settings.permissions.deny).toContain('Edit(./.claude/**)')
    // No hooks or git config from a worker: git would run them for an allowlisted command.
    expect(permissions.settings.permissions.deny).toEqual(
      expect.arrayContaining([
        'Write(./**/.git)',
        'Edit(./**/.git/**)',
        'Write(./**/.git/**)',
        'Edit(//srv/projects/app/**/.git/**)',
        'Write(//srv/projects/app/**/.git/**)',
        'Edit(~/work/**/.git/**)',
        'Write(~/work/**/.git/**)',
      ]),
    )
    expect(permissions.settings.permissions.disableBypassPermissionsMode).toBe('disable')
  })

  it('bypass: asks nothing and leaves the boundary to the sandbox', () => {
    const permissions = claudePermissions(scope({ tier: 'bypass' }))
    expect(permissions).toMatchObject({ mode: 'bypassPermissions', restricted: false })
    expect(permissions.settings.permissions.disableBypassPermissionsMode).toBeUndefined()
  })

  it('allows any host only when the scope says so', () => {
    expect(claudePermissions(scope({ network: ['*'] })).settings.permissions.allow).toContain(
      'WebFetch',
    )
    expect(claudePermissions(scope()).tools).not.toContain('WebFetch')
  })

  it.each([
    ['strict', 'Bash(git status *)'],
    ['strict', 'Edit'],
    ['edit', 'Bash'],
    ['edit', 'Bash(*)'],
    ['edit', 'Bash(:*)'],
    ['edit', 'Task'],
  ])('refuses %s with the tool %s', (tier, tool) => {
    expect(() => claudePermissions(scope({ tier, tools: [tool] }))).toThrow(/does not allow/)
  })
})

describe('stream-json interpretation', () => {
  const read = (messages: unknown[]) => {
    const state: StreamState = { finished: false, limitReported: false }
    const events: BotEvent[] = messages.flatMap((message) => interpret(message, state))
    return { state, events }
  }
  const result = (extra: Record<string, unknown> = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    session_id: 's-1',
    num_turns: 2,
    total_cost_usd: 0.25,
    usage: { input_tokens: 100, output_tokens: 20 },
    permission_denials: [],
    ...extra,
  })

  it('maps a normal run to text, tool use, usage and done', () => {
    const { state, events } = read([
      {
        type: 'system',
        subtype: 'init',
        session_id: 's-1',
        model: 'claude-sonnet-5-5',
        mcp_servers: [{ name: 'fleetmind', status: 'connected' }],
      },
      {
        type: 'assistant',
        session_id: 's-1',
        message: {
          content: [
            { type: 'text', text: 'Looking.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a' } },
          ],
        },
      },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
      result(),
    ])
    const usage = { inputTokens: 100, outputTokens: 20, costUsd: 0.25, turns: 2 }
    expect(events).toEqual([
      { type: 'text', text: 'Looking.' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'a' } },
      { type: 'usage', usage },
      {
        type: 'done',
        ok: true,
        result: 'done',
        sessionRef: 's-1',
        usage,
        model: 'claude-sonnet-5-5',
      },
    ])
    expect(state).toMatchObject({ finished: true, sessionRef: 's-1' })
  })

  it('reports a bridge that failed to start and a missing login', () => {
    const { events } = read([
      {
        type: 'system',
        subtype: 'init',
        session_id: 's',
        mcp_servers: [{ name: 'fleetmind', status: 'failed' }],
      },
      {
        type: 'assistant',
        error: 'authentication_failed',
        message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
      },
      result({ is_error: true, result: 'Not logged in · Please run /login' }),
    ])
    expect(events.map((event) => (event.type === 'error' ? event.code : event.type))).toEqual([
      'mcp_failed',
      'text',
      'auth',
      'usage',
      'done',
    ])
    expect(events.at(-1)).toMatchObject({ ok: false })
  })

  it('reports a usage limit once, with the reset time when the CLI gives one', () => {
    const viaEvent = read([
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1 } },
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 },
      },
      { type: 'assistant', error: 'rate_limit', message: { content: [] } },
      result({ is_error: true, result: 'Usage limit reached' }),
    ]).events
    expect(viaEvent.filter((event) => event.type === 'limit_hit')).toEqual([
      {
        type: 'limit_hit',
        message: 'the account reached its usage limit',
        resetAt: 1_900_000_000_000,
      },
    ])

    const viaText = read([
      result({ is_error: true, result: 'Claude AI usage limit reached|1900000000' }),
    ])
    expect(viaText.events[0]).toEqual({
      type: 'limit_hit',
      message: 'Claude AI usage limit reached|1900000000',
      resetAt: 1_900_000_000_000,
    })
    expect(read([result({ is_error: true, result: 'some other failure' })]).events).toHaveLength(2)
  })

  it('names usage windows: session, weekly, and a model weekly window apart', () => {
    const info = (rateLimitType: string, utilization: number) => ({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType, utilization, resetsAt: 1_900_000_000 },
    })
    const windows = read([
      info('five_hour', 0.42),
      info('seven_day', 0.35),
      info('seven_day_opus', 1),
    ])
      .events.filter((event) => event.type === 'limits')
      .flatMap(
        (event) => (event as { windows: { window: string; usedPercent?: number }[] }).windows,
      )
    expect(windows.map((w) => [w.window, w.usedPercent])).toEqual([
      ['session', 42],
      ['weekly', 35],
      ['weekly:opus', 100],
    ])
  })

  it('marks a refused model window full without pausing the whole account', () => {
    const { events } = read([
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'seven_day_opus',
          resetsAt: 1_900_000_000,
        },
      },
      result({ result: 'answered on another model' }),
    ])
    expect(events.some((event) => event.type === 'limit_hit')).toBe(false)
    expect(events[0]).toEqual({
      type: 'limits',
      windows: [{ window: 'weekly:opus', usedPercent: 100, resetAt: 1_900_000_000_000 }],
    })
    // The account-wide weekly window still pauses the account.
    const weekly = read([
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1 },
      },
    ]).events
    expect(weekly).toEqual([
      { type: 'limit_hit', message: 'the account reached its usage limit', resetAt: 1000 },
    ])
  })

  it('turns permission denials into errors the conductor can audit', () => {
    const { events } = read([
      result({
        permission_denials: [
          { tool_name: 'Bash', tool_use_id: 'x', tool_input: { command: 'id' } },
        ],
      }),
    ])
    expect(events[0]).toEqual({
      type: 'error',
      code: 'permission_denied',
      message: 'the tool Bash was denied',
      detail: { tool: 'Bash', input: { command: 'id' } },
    })
  })

  it('ignores what it does not know', () => {
    expect(
      read([null, 'text', { type: 'stream_event' }, { type: 'system', subtype: 'other' }]).events,
    ).toEqual([])
  })
})
