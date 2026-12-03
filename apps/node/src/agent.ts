import { arch, platform } from 'node:os'
import {
  createLogger,
  generateKeyPair,
  type Logger,
  randomToken,
  sha256Hex,
  signDetached,
  verifyDetached,
} from '@fleetmind/core'
import {
  Challenge,
  ConductorFrame,
  FrameError,
  HandshakeError,
  type Instruction,
  InstructionError,
  type InstructionFrame,
  type InstructionOf,
  MAX_CLOCK_SKEW_MS,
  type NodeFrame,
  openChannel,
  PROTOCOL_VERSION,
  type ReadinessItem,
  rotateMessage,
  type SandboxKind,
  type SecureChannel,
  transcript,
  verifyInstruction,
} from '@fleetmind/protocol'
import WebSocket from 'ws'
import { AGENT_VERSION, endpoint } from './enrol.js'
import { disableFullControl, readFullControl } from './full-control.js'
import { type HostMetrics, hostMetrics } from './metrics.js'
import { checkReadiness, fixReadiness, hostProbe, type Probe } from './readiness.js'
import { writeStatus } from './service.js'
import { scanSkills } from './skills.js'
import { type KeySet, NodeState } from './state.js'

export interface NodeTiming {
  reconnectBaseMs: number
  reconnectMaxMs: number
  metricsMs: number
}

export const defaultNodeTiming: NodeTiming = {
  reconnectBaseMs: 1000,
  reconnectMaxMs: 60_000,
  metricsMs: 10_000,
}

export interface NodeAgentOptions {
  dir: string
  log?: Logger
  timing?: Partial<NodeTiming>
  /** Overrides the WebSocket URL derived from the enrolment (tests route through a proxy). */
  wsUrl?: string
  /** Reads the host's memory and load. Tests pass fixed numbers so placement does not depend on the machine. */
  metrics?: () => HostMetrics
  /** Reads the machine's readiness (PLAN 5.29). Tests pass a fake system. */
  probe?: Probe
}

/** Thrown by an instruction handler to refuse it. The conductor gets the code and audits it. */
export class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Handler<Op extends Instruction['op']> = (instruction: InstructionOf<Op>) => unknown
type FrameHandler<T extends ConductorFrame['t']> = (
  frame: Extract<ConductorFrame, { t: T }>,
  payload: Buffer,
) => void

/**
 * The node agent (PLAN 5.2): dials the conductor, never listens, and executes only instructions
 * signed by the conductor key it pinned at enrolment.
 */
/** The WebSocket address of a conductor's public URL. */
function wsEndpoint(base: string): string {
  const url = endpoint(base, 'v1/ws')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export class NodeAgent {
  readonly state: NodeState
  readonly log: Logger
  private readonly timing: NodeTiming
  private wsUrl: string
  private readonly handlers = new Map<string, (instruction: Instruction) => unknown>()
  private readonly frameHandlers = new Map<
    string,
    (frame: ConductorFrame, payload: Buffer) => void
  >()
  private socket?: WebSocket
  private channel?: SecureChannel
  private stopped = true
  private attempt = 0
  private wake?: () => void
  private metricsTimer?: NodeJS.Timeout
  private readonly metrics: () => HostMetrics
  readonly probe: Probe
  /** Checked on each connection and again on `node.readiness`: the commands take a moment. */
  private readiness?: ReadinessItem[]
  private queue: Promise<void> = Promise.resolve()
  /** Extra facts for the metrics frame, filled in by the worker supervisor. */
  describe: () => { runningWorkers: number; sandbox: SandboxKind; adapters: string[] } = () => ({
    runningWorkers: 0,
    sandbox: 'none',
    adapters: [],
  })
  /** What the node is doing right now, sent on every (re)connect so the conductor can reconcile. */
  inventory: () => Pick<Extract<NodeFrame, { t: 'state' }>, 'workers' | 'transfers' | 'artifacts'> =
    () => ({ workers: [], transfers: [], artifacts: [] })
  onConnected: () => void = () => {}
  /** Run before the connection closes on `stop`, for example to end every worker. */
  readonly stopHooks: (() => Promise<void>)[] = []

  constructor(options: NodeAgentOptions) {
    this.state = new NodeState(options.dir)
    this.log = options.log ?? createLogger({ fields: { node: this.state.config.label } })
    this.timing = { ...defaultNodeTiming, ...options.timing }
    this.wsUrl = options.wsUrl ?? wsEndpoint(this.state.config.conductorUrl)
    this.metrics = options.metrics ?? hostMetrics
    this.probe = options.probe ?? hostProbe(this.state.dir)

    this.handle('policy.set', (instruction) => {
      if (instruction.policy.node !== this.state.config.label) {
        throw new Refusal('wrong_node', 'this policy is for another node')
      }
      this.state.setPolicy(instruction.version, instruction.policy)
    })
    this.handle('node.fullControlOff', () => {
      const removed = disableFullControl(this.state.dir)
      this.sendMetrics()
      return removed
    })
    this.handle('node.readiness', async (instruction) => {
      const result = instruction.fix
        ? await fixReadiness(this.probe, 'never')
        : { items: await checkReadiness(this.probe) }
      this.readiness = result.items
      this.sendMetrics()
      return { ...result, items: this.forPolicy(result.items) }
    })
    this.handle('node.rotateKey', () => {
      const next: KeySet = { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') }
      this.state.saveKeys({ ...this.state.keys, next })
      const { nodeId } = this.state.config
      return {
        signPub: next.sign.pub,
        boxPub: next.box.pub,
        sig: signDetached(next.sign.priv, rotateMessage(nodeId, next.sign.pub, next.box.pub)),
      }
    })
    this.handle('conductor.handover', (instruction) => {
      // Signed by the key this node pins, so the conductor it trusts names its successor.
      if (instruction.until + MAX_CLOCK_SKEW_MS <= Date.now())
        throw new Refusal('expired', 'the handover expired')
      this.state.startHandover({
        url: instruction.url,
        signPub: instruction.signPub,
        until: instruction.until,
      })
      this.state.audit('conductor.handover', { url: instruction.url })
      // After the answer is on its way: reconnect, to the new conductor.
      setTimeout(() => {
        if (this.socket) this.socket.close(1000)
        else this.wake?.()
      }, 100).unref()
    })
    this.handle('node.remove', () => {
      this.state.markRemoved()
      this.log.warn('this node was removed by the conductor; it will not reconnect')
      setImmediate(() => void this.stop())
    })
  }

  /** Registers the handler for one instruction. Operations with no handler are refused. */
  handle<Op extends Instruction['op']>(op: Op, handler: Handler<Op>): void {
    this.handlers.set(op, handler as (instruction: Instruction) => unknown)
  }

  onFrame<T extends ConductorFrame['t']>(type: T, handler: FrameHandler<T>): void {
    this.frameHandlers.set(type, handler as (frame: ConductorFrame, payload: Buffer) => void)
  }

  get connected(): boolean {
    return this.channel !== undefined
  }

  /** Sends a frame if connected. Returns false when it could not be sent. */
  send(frame: NodeFrame, payload?: Uint8Array): boolean {
    if (!this.channel || this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(this.channel.seal(frame, payload))
    return true
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.loop()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    for (const hook of this.stopHooks) await hook().catch(() => {})
    this.wake?.()
    clearInterval(this.metricsTimer)
    const socket = this.socket
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve())
        socket.close(1000)
        setTimeout(() => socket.terminate(), 500).unref()
      })
    }
    await this.queue
  }

  /** Cuts the connection without a goodbye, as a crash or a network failure would. */
  dropConnection(): void {
    this.socket?.terminate()
  }

  private async loop(): Promise<void> {
    while (!this.stopped && !this.state.removed) {
      const started = Date.now()
      const established = await this.session()
      if (this.stopped || this.state.removed) return
      // Only a session that lasted starts the backoff over: one dropped right after the
      // handshake (a flapping link, two agents with one identity) keeps backing off.
      const lasted = established && Date.now() - started >= this.timing.reconnectMaxMs
      this.attempt = lasted ? 0 : this.attempt + 1
      // Exponential backoff with full jitter, so a fleet does not reconnect in step.
      const ceiling = Math.min(
        this.timing.reconnectMaxMs,
        this.timing.reconnectBaseMs * 2 ** this.attempt,
      )
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.random() * ceiling)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  /** One connection, from dial to close. Resolves true when the handshake completed. */
  private session(): Promise<boolean> {
    return new Promise((resolve) => {
      const { nodeId } = this.state.config
      const handover = this.state.handover
      const previousPub = this.state.config.conductorSignPub
      const conductorSignPub = handover?.signPub ?? previousPub
      const socket = new WebSocket(handover ? wsEndpoint(handover.url) : this.wsUrl, {
        maxPayload: 16 * 1024 * 1024,
        handshakeTimeout: 10_000,
      })
      this.socket = socket
      const ephemeral = generateKeyPair('x25519')
      const hello = { nonce: randomToken(32), eph: ephemeral.pub }
      // A rotation in flight: the conductor may already hold the new key.
      const usingNext = this.state.keys.next !== undefined
      const keys = this.state.keys.next ?? this.state.keys
      let established = false
      let confirm: NodeJS.Timeout | undefined

      socket.on('open', () => {
        socket.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, nodeId, ...hello }))
      })
      socket.on('error', (error) => this.log.debug('connection error', { err: error }))
      socket.on('close', () => {
        clearTimeout(confirm)
        if (!established && handover && Date.now() > handover.until) {
          // The new conductor never answered with its key in time: back to the one pinned.
          this.state.dropHandover()
          this.state.audit('conductor.handover_expired', { url: handover.url })
          this.log.warn('the conductor move did not complete; going back', { url: handover.url })
        }
        if (established) writeStatus(this.state.dir, false)
        clearInterval(this.metricsTimer)
        this.channel = undefined
        this.socket = undefined
        resolve(established)
      })

      socket.on('message', (data, isBinary) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
        if (isBinary) return this.onSealed(socket, bytes, usingNext)
        // Text frames belong to the handshake: the signed challenge, or a refusal. A refusal
        // of the auth message arrives after this side already opened its channel.
        let message: unknown
        try {
          message = JSON.parse(bytes.toString('utf8'))
        } catch {
          return socket.close(4400, 'bad handshake')
        }
        const refused = HandshakeError.safeParse(message)
        if (refused.success) {
          this.log.error('the conductor refused this node', refused.data)
          established = false
          this.channel = undefined
          if (refused.data.code === 'bad_signature' && usingNext) {
            // The conductor never stored the rotated key: go back to the current one.
            const { next: _dropped, ...current } = this.state.keys
            this.state.saveKeys(current)
          }
          return socket.close(1000)
        }
        if (this.channel) return socket.close(4400, 'unexpected handshake message')
        const challenge = Challenge.safeParse(message)
        if (
          !challenge.success ||
          !verifyDetached(
            conductorSignPub,
            transcript('conductor', nodeId, hello, challenge.data),
            challenge.data.sig,
          )
        ) {
          // Wrong pin: whoever answered is not the conductor this node enrolled with.
          this.log.error('refusing to connect: the conductor did not prove the pinned key')
          this.state.audit('conductor.rejected', { reason: 'pinned_key_mismatch' })
          return socket.close(4401, 'conductor key mismatch')
        }
        socket.send(
          JSON.stringify({
            t: 'auth',
            sig: signDetached(keys.sign.priv, transcript('node', nodeId, hello, challenge.data)),
          }),
        )
        this.channel = openChannel(
          'node',
          ephemeral.priv,
          challenge.data.eph,
          hello.nonce,
          challenge.data.nonce,
        )
        established = true
        if (handover) {
          this.state.finishHandover()
          // Later reconnects go to the new conductor, not the address this process started with.
          this.wsUrl = wsEndpoint(handover.url)
          this.state.audit('conductor.moved', { url: handover.url, signPub: handover.signPub })
          this.log.info('connected to the conductor this node moved to', { url: handover.url })
        }
        this.send({
          t: 'state',
          agentVersion: AGENT_VERSION,
          platform: `${platform()}-${arch()}`,
          policyVersion: this.state.policyVersion,
          lastInstruction: this.state.lastInstruction,
          ...(handover ? { movedFrom: previousPub } : {}),
          ...this.inventory(),
        })
        this.sendMetrics()
        // Checked again on every connection: someone may have changed the machine meanwhile.
        void checkReadiness(this.probe).then(
          (items) => {
            this.readiness = items
            if (this.socket === socket) this.sendMetrics()
          },
          (err: unknown) => this.log.warn('readiness check failed', { err: String(err) }),
        )
        this.metricsTimer = setInterval(() => this.sendMetrics(), this.timing.metricsMs)
        this.metricsTimer.unref()
        this.onConnected()
        // A refusal of the auth message comes back within milliseconds; still open a second
        // later means the conductor accepted this node.
        confirm = setTimeout(() => {
          if (this.socket === socket && this.channel) writeStatus(this.state.dir, true)
        }, 1000)
        confirm.unref()
      })
    })
  }

  sendMetrics(): void {
    this.send({
      t: 'metrics',
      ...this.metrics(),
      tags: this.state.config.tags,
      ...this.describe(),
      skills: scanSkills(this.state.dir),
      fullControl: readFullControl(this.state.dir)?.enabled === true,
      readiness: this.forPolicy(this.readiness ?? []),
    })
  }

  /** The browser is only needed where the node policy lets workers use it (PLAN 5.29). */
  private forPolicy(items: ReadinessItem[]): ReadinessItem[] {
    if (this.state.policy?.master.connections.includes('browser')) return items
    return items.map((item) =>
      item.id === 'browser' && item.state !== 'ok'
        ? {
            ...item,
            state: 'ok',
            detail: 'not needed: the node policy does not allow the browser',
            human: false,
          }
        : item,
    )
  }

  private onSealed(socket: WebSocket, bytes: Buffer, usingNext: boolean): void {
    let frame: ConductorFrame
    let payload: Buffer
    try {
      if (!this.channel) throw new FrameError('no session is open')
      const opened = this.channel.open(bytes)
      frame = ConductorFrame.parse(opened.header)
      payload = opened.payload
    } catch (error) {
      // Replayed, dropped, reordered or malformed: end the session and reconnect with new keys.
      const reason = error instanceof FrameError ? error.message : 'malformed frame'
      this.log.warn('closing the session', { reason })
      this.state.audit('session.rejected', { reason })
      // Nothing more is sent on this session, even before the socket finishes closing.
      this.channel = undefined
      socket.close(4400, 'bad frame')
      return
    }
    if (usingNext && this.state.keys.next) {
      // The conductor accepted the rotated key: it is the key from now on.
      this.state.saveKeys(this.state.keys.next)
    }
    if (frame.t === 'instr') {
      const instruction = frame
      this.queue = this.queue.then(() => this.onInstruction(instruction))
      return
    }
    this.frameHandlers.get(frame.t)?.(frame, payload)
  }

  /** Verifies, records and runs one instruction, in arrival order. */
  private async onInstruction(frame: InstructionFrame): Promise<void> {
    const hash = sha256Hex(frame.payload)
    let instruction: Instruction
    try {
      instruction = verifyInstruction(frame, {
        conductorPub: this.state.config.conductorSignPub,
        nodeId: this.state.config.nodeId,
        lastCounter: this.state.lastCounter,
        now: Date.now(),
      })
    } catch (error) {
      const code = error instanceof InstructionError ? error.code : 'malformed'
      this.state.audit('instruction.rejected', { code, hash })
      this.log.warn('rejected an instruction', { code })
      // Tell the conductor when the frame at least names a counter; nothing in it is trusted.
      const counter = looseCounter(frame.payload)
      if (counter)
        this.send({
          t: 'result',
          counter,
          ok: false,
          code,
          message: String((error as Error).message),
        })
      return
    }
    const { op, counter } = instruction
    this.state.acceptInstruction(counter, hash)
    const worker = 'workerId' in instruction ? instruction.workerId : undefined
    try {
      const handler = this.handlers.get(op)
      if (!handler) throw new Refusal('unsupported', `this node does not implement ${op}`)
      const data = await handler(instruction)
      this.state.audit('instruction.executed', { op, counter, hash, worker })
      this.send({ t: 'result', counter, ok: true, data })
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 'failed'
      const message = error instanceof Error ? error.message : String(error)
      this.state.audit('instruction.refused', { op, counter, hash, worker, code })
      if (!(error instanceof Refusal)) this.log.error('instruction failed', { op, err: error })
      this.send({ t: 'result', counter, ok: false, code, message })
    }
  }
}

function looseCounter(payload: string): number | null {
  try {
    const counter = (JSON.parse(payload) as { counter?: unknown }).counter
    return typeof counter === 'number' && Number.isInteger(counter) && counter > 0 ? counter : null
  } catch {
    return null
  }
}
