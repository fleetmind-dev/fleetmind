import type { BotEvent, UsageSnapshot } from '@fleetmind/adapter-sdk'

/** What the adapter remembers while it reads one `claude -p --output-format stream-json` run. */
export interface StreamState {
  sessionRef?: string
  /** The model the CLI names in its init message. */
  model?: string
  usage?: UsageSnapshot
  /** A result message arrived: the run ended on its own terms. */
  finished: boolean
  limitReported: boolean
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null

const LIMIT_TEXT = /usage limit|rate limit|limit reached|hit your limit/i

function limit(state: StreamState, message: string, resetAt?: number): BotEvent[] {
  if (state.limitReported) return []
  state.limitReported = true
  return [{ type: 'limit_hit', message, ...(resetAt ? { resetAt } : {}) }]
}

/** Turns one stream-json message into events. Unknown message types are ignored. */
export function interpret(message: unknown, state: StreamState): BotEvent[] {
  if (!isObject(message)) return []
  if (typeof message.session_id === 'string') state.sessionRef = message.session_id

  if (message.type === 'system' && message.subtype === 'init') {
    if (typeof message.model === 'string' && message.model) state.model = message.model
    const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : []
    return servers
      .filter((server): server is Json => isObject(server) && server.status === 'failed')
      .map((server) => ({
        type: 'error' as const,
        code: 'mcp_failed',
        message: `the MCP server ${String(server.name)} did not start`,
      }))
  }

  if (message.type === 'rate_limit_event' && isObject(message.rate_limit_info)) {
    const info = message.rate_limit_info
    const resetAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
    // How full a window is, where the CLI says so (PLAN 5.24).
    const name = String(info.rateLimitType ?? '')
    // A per-model weekly window (`seven_day_opus`) is its own window, `weekly:opus`: it
    // limits that model only, not the whole account.
    const window =
      name === 'five_hour'
        ? 'session'
        : name === 'seven_day'
          ? 'weekly'
          : name.startsWith('seven_day_')
            ? `weekly:${name.slice('seven_day_'.length)}`
            : name
    // A full model window does not pause the account (decision 367): it shows as full, and a
    // run that fails on it still reports the limit from its error or result.
    const modelOnly = window.includes(':')
    if (info.status !== 'rejected' || modelOnly) {
      if (!window) return []
      const used =
        info.status === 'rejected'
          ? 1
          : typeof info.utilization === 'number'
            ? info.utilization
            : undefined
      return [
        {
          type: 'limits',
          windows: [
            {
              window,
              ...(used === undefined
                ? {}
                : { usedPercent: Math.round((used <= 1 ? used * 100 : used) * 10) / 10 }),
              ...(resetAt ? { resetAt } : {}),
            },
          ],
        },
      ]
    }
    return limit(state, 'the account reached its usage limit', resetAt)
  }

  if (message.type === 'assistant' && isObject(message.message)) {
    const blocks = Array.isArray(message.message.content) ? message.message.content : []
    const events: BotEvent[] = []
    for (const block of blocks) {
      if (!isObject(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        events.push({ type: 'text', text: block.text })
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        events.push({ type: 'tool_use', name: block.name, input: block.input })
      }
    }
    if (message.error === 'rate_limit') {
      events.push(...limit(state, 'the account reached its usage limit'))
    } else if (message.error === 'authentication_failed') {
      events.push({ type: 'error', code: 'auth', message: 'the account is not logged in' })
    } else if (typeof message.error === 'string') {
      events.push({
        type: 'error',
        code: message.error,
        message: `provider error: ${message.error}`,
      })
    }
    return events
  }

  if (message.type === 'result') {
    state.finished = true
    const usage = isObject(message.usage) ? message.usage : {}
    state.usage = {
      inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
      outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
      costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : undefined,
      turns: typeof message.num_turns === 'number' ? message.num_turns : undefined,
    }
    const result = typeof message.result === 'string' ? message.result : undefined
    const failed = message.is_error === true
    const events: BotEvent[] = []
    // A tool the permission settings refused. The conductor audits these.
    for (const denial of Array.isArray(message.permission_denials)
      ? message.permission_denials
      : []) {
      if (!isObject(denial)) continue
      events.push({
        type: 'error',
        code: 'permission_denied',
        message: `the tool ${String(denial.tool_name)} was denied`,
        detail: { tool: denial.tool_name, input: denial.tool_input },
      })
    }
    if (failed && result && LIMIT_TEXT.test(result)) {
      // Older CLI versions end the text with "|<unix seconds>" of the reset.
      const seconds = /\|(\d{9,11})\b/.exec(result)?.[1]
      events.push(...limit(state, result, seconds ? Number(seconds) * 1000 : undefined))
    }
    events.push({ type: 'usage', usage: state.usage })
    events.push({
      type: 'done',
      ok: !failed,
      result,
      sessionRef: state.sessionRef,
      usage: state.usage,
      ...(state.model ? { model: state.model } : {}),
    })
    return events
  }
  return []
}
