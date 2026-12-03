import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import type { ProfileHealth, ProviderAdapter } from '@fleetmind/adapter-sdk'
import { socketAnswers } from '@fleetmind/core'
import { NodeAgent, type NodeAgentOptions } from './agent.js'
import { type ArtifactOptions, NodeArtifacts } from './artifacts.js'
import { handleMoves, type MoveOptions } from './move.js'
import type { SandboxMode } from './sandbox.js'
import { type NodeConfig, NodeState } from './state.js'
import { accountProfileDir, Supervisor } from './workers.js'

export interface NodeOptions extends NodeAgentOptions {
  /** Provider adapters on this node. Defaults to Claude Code. */
  adapters?: ProviderAdapter[]
  /** PATH of worker processes. Defaults to the node agent's own. */
  path?: string
  /** How an agent starts the MCP bridge. Defaults to this program. */
  bridgeCommand?: string[]
  /** The source-hosting CLI that lists issues for loops. Defaults to the node's configuration. */
  ghCommand?: string[]
  /** Artifact scanning and transfer limits (tests use short intervals). */
  artifacts?: Partial<ArtifactOptions>
  /** The MCP server that drives the operator's browser (PLAN 5.29). Tests pass a stand-in. */
  browserCommand?: string[]
  /** Overrides the sandbox mode of the node's configuration. */
  sandbox?: SandboxMode
  /** Whether passwordless root works here (full control on a node without a sandbox). */
  elevated?: () => boolean
  /** Receiving the master when it moves to this machine (PLAN 5.19). */
  move?: MoveOptions
}

export interface Node {
  agent: NodeAgent
  supervisor: Supervisor
  artifacts: NodeArtifacts
}

/** The provider adapters a node's configuration names. */
export function nodeAdapters(config: NodeConfig): ProviderAdapter[] {
  const command = config.claudeCommand
  return [new ClaudeCodeAdapter(command ? { command } : {})]
}

/** Builds a node agent with its worker supervisor. Call `agent.start()` to connect. */
export function createNode(options: NodeOptions): Node {
  const agent = new NodeAgent(options)
  const command = agent.state.config.claudeCommand
  const adapters = options.adapters ?? nodeAdapters(agent.state.config)
  const supervisor = new Supervisor(agent, {
    adapters,
    path: options.path,
    bridgeCommand: options.bridgeCommand,
    ghCommand: options.ghCommand ?? agent.state.config.ghCommand,
    browserCommand: options.browserCommand,
    sandbox: options.sandbox ?? agent.state.config.sandbox,
    elevated: options.elevated,
    sandboxKeep: [...(command ?? []), ...(agent.state.config.sandboxKeep ?? [])],
  })
  // Workers end before the connection closes, so their last events still go out.
  agent.stopHooks.push(() => supervisor.stopAll('the node agent is stopping'))
  const artifacts = new NodeArtifacts(agent, supervisor.redactor, options.artifacts)
  supervisor.artifactHooks = {
    started: (worker) => artifacts.started(worker),
    ending: (workerId) => artifacts.ending(workerId),
  }
  const { inventory, onConnected } = agent
  agent.inventory = () => ({ ...inventory(), ...artifacts.inventory() })
  agent.onConnected = () => {
    onConnected()
    artifacts.onConnected()
  }
  agent.stopHooks.push(async () => artifacts.stop())
  handleMoves(agent, { conductorCommand: agent.state.config.conductorCommand, ...options.move })
  return { agent, supervisor, artifacts }
}

/**
 * `fleetmind-node login`: the provider's own sign-in, in the directory only this account uses on
 * this node. It reads the node's state and nothing more, because the node service is usually
 * running: building a node here would reap that service's running workers as leftovers.
 */
export async function loginOnNode(
  dir: string,
  account: string,
  adapterId = 'claude-code',
): Promise<ProfileHealth> {
  const state = new NodeState(dir)
  const adapter = nodeAdapters(state.config).find((candidate) => candidate.id === adapterId)
  if (!adapter) throw new Error(`no ${adapterId} adapter on this node`)
  const profileDir = accountProfileDir(state.dir, account, adapter.id)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const { argv, env } = adapter.loginCommand(profileDir)
  const done = spawnSync(argv[0] as string, argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  if (done.status !== 0) throw new Error(`the login command exited with ${done.status}`)
  return adapter.checkProfile(profileDir)
}

/** Unix socket paths are short on every platform (104 bytes on macOS). */
const MAX_SOCKET_PATH = 100

/**
 * One node agent per state directory. A second `fleetmind-node run` beside the service would
 * take the running agent's workers for leftovers of a dead agent and end them, so the running
 * agent holds `agent.sock` and a second one refuses to start. Call it before `createNode`.
 */
export async function holdAgentLock(dir: string): Promise<Server | undefined> {
  const path = join(dir, 'agent.sock')
  // shortcut: a state directory too deep for a socket path runs unguarded, as before; move the socket to a short runtime directory if one is ever reported.
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH) return undefined
  // Not enrolled: the node itself says so, in its own words.
  if (!existsSync(dir)) return undefined
  if (await socketAnswers(path)) {
    throw new Error(
      `another node agent is already running with ${dir}; stop it (or its service) before starting one by hand`,
    )
  }
  rmSync(path, { force: true })
  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => resolve())
  })
  // The agent keeps the process alive; the lock alone must not.
  server.unref()
  return server
}
