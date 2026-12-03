import type { Scope } from '@fleetmind/protocol'

export type AuthMode = 'subscription' | 'apiKey'

export interface AdapterCapabilities {
  streaming: boolean
  resume: boolean
  usageReport: boolean
  auth: AuthMode[]
  /** True when `input()` can reach a task that is already running (PLAN 5.0). */
  midTaskInput?: boolean
  /** Model names the provider takes (PLAN 5.18). */
  models?: string[]
  /** Effort levels the provider takes. */
  efforts?: string[]
}

export interface ProfileHealth {
  loggedIn: boolean
  detail?: string
}

export interface UsageWindow {
  window: string
  usedPercent?: number
  resetAt?: number
}

export interface UsageSnapshot {
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
  turns?: number
}

/** A credential the conductor delivered for this worker. Never written to disk by an adapter. */
export interface WorkerCredential {
  kind: 'oauthToken' | 'apiKey'
  value: string
}

/** Everything an adapter needs to run one worker session. The node builds it; workers never do. */
export interface StartSpec {
  workerId: string
  /** Working directory of the session. */
  workdir: string
  /** Per (node, account) directory for the provider's own state and login. */
  profileDir: string
  /**
   * A directory of this worker alone, outside the working directory and gone when the worker
   * ends: where an adapter puts files the agent CLI reads at start (its MCP configuration).
   */
  privateDir?: string
  /** The complete environment of the agent process. Nothing else is inherited. */
  env: Record<string, string>
  scope: Scope
  /** Provider settings the conductor computed from the scope with `permissions()`. */
  permissions: Record<string, unknown>
  /** Instructions every adapter must put in front of the agent (PLAN 5.17). */
  instructions: string
  /** The node's stdio bridge to the shared context and the connections. */
  mcp?: { name: string; command: string; args: string[] }
  credential?: WorkerCredential
  /** Session to continue, from an earlier `done` event. */
  resume?: string
  model?: string
  effort?: string
  /**
   * Skills this worker loads: one folder each, holding a SKILL.md. The adapter makes them
   * available to the agent CLI in its own way, inside `privateDir`, for this worker alone.
   */
  skills?: Array<{ name: string; dir: string }>
  /** When true the adapter turns off every attribution switch it declares. */
  omitAttribution?: boolean
  /** Sandbox and limit wrapper the node applies to each process the adapter starts. */
  wrap?: (argv: string[]) => string[]
}

export interface BotHandle {
  id: string
  adapter: string
  /** Set once the provider reports its session; pass it as `resume` to continue later. */
  sessionRef?: string
}

export interface TaskInput {
  taskId: string
  prompt: string
}

export type BotEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; name: string; input: unknown }
  | { type: 'usage'; usage: UsageSnapshot }
  /**
   * How much of each of the account's usage windows is used (PLAN 5.24), as the provider tells
   * it: `session`, `weekly` or a provider's own name; percent 0 to 100 when known.
   */
  | { type: 'limits'; windows: UsageWindow[] }
  /** The account hit a usage limit. `resetAt` is epoch milliseconds when the provider says so. */
  | { type: 'limit_hit'; message: string; resetAt?: number }
  | { type: 'error'; code: string; message: string; detail?: unknown }
  /** Always the last event of a task, exactly once. */
  | {
      type: 'done'
      ok: boolean
      result?: string
      sessionRef?: string
      usage?: UsageSnapshot
      /** The model the provider says it ran, by its own name, when it says (PLAN 5.18). */
      model?: string
    }

/**
 * A provider adapter (PLAN 5.8). The first seven members are the fixed interface; the rest
 * are plain data and pure functions the conductor uses without starting anything.
 */
export interface ProviderAdapter {
  id: string
  capabilities(): AdapterCapabilities
  checkProfile(profileDir: string): Promise<ProfileHealth>
  start(spec: StartSpec): Promise<BotHandle>
  send(handle: BotHandle, task: TaskInput): AsyncIterable<BotEvent>
  stop(handle: BotHandle, mode: 'graceful' | 'kill'): Promise<void>
  usage(handle: BotHandle): Promise<UsageSnapshot | null>

  /** Delivers a message to the running task. Present only with `midTaskInput`. */
  input?(handle: BotHandle, text: string): Promise<void>
  /** Free memory a node needs before this adapter starts a session there (PLAN 5.4). */
  minFreeMemMB: number
  /**
   * Maps a scope to provider permission settings. Throws when the scope asks for a tool the
   * tier does not allow. Runs on the conductor; the result travels in the signed instruction.
   */
  permissions(scope: Scope): Record<string, unknown>
  /** Attribution switches of the provider that `omitAttribution` turns off (PLAN 5.17). */
  attributionControls: string[]
  /** Command that signs in to a profile directory with the provider's own flow (node-login). */
  loginCommand(profileDir: string): { argv: string[]; env: Record<string, string> }
}
