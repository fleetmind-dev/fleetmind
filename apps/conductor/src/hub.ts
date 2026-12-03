import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  generateKeyPair,
  type KeyPair,
  type Logger,
  randomToken,
  sha256Hex,
  signDetached,
  verifyDetached,
} from '@fleetmind/core'
import {
  Auth,
  type ConductorFrame,
  FrameError,
  Hello,
  Instruction,
  type InstructionBody,
  NodeFrame,
  openChannel,
  PROTOCOL_VERSION,
  protocolMismatch,
  type SecureChannel,
  signInstruction,
  transcript,
} from '@fleetmind/protocol'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import { r } from './replies.js'
import type { Store } from './store.js'

export interface HubTiming {
  handshakeTimeoutMs: number
  pingMs: number
  /** How long a signed instruction stays valid. */
  instructionTtlMs: number
  /** How long to wait for the node's answer to an instruction. */
  instructionTimeoutMs: number
}

export const defaultHubTiming: HubTiming = {
  handshakeTimeoutMs: 10_000,
  pingMs: 10_000,
  instructionTtlMs: 60_000,
  instructionTimeoutMs: 30_000,
}

export type NodeResult = { ok: true; data?: unknown } | { ok: false; code: string; message: string }

interface Session {
  nodeId: string
  socket: WebSocket
  channel: SecureChannel
  alive: boolean
}

interface HubEvents {
  online: [nodeId: string]
  offline: [nodeId: string]
  frame: [nodeId: string, frame: NodeFrame, payload: Buffer]
  /** Every signed instruction as it leaves, for tests that inspect what a node was sent. */
  instruction: [nodeId: string, instruction: Instruction]
}

const text = (data: RawData): string =>
  (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString('utf8')

/**
 * WebSocket endpoint for nodes: mutual authentication, encrypted sessions and signed
 * instructions (PLAN 5.3). It knows nothing about policy; callers check before they instruct.
 */
export class Hub extends EventEmitter<HubEvents> {
  /** Set while the conductor moves to another machine: only instruction results are read. */
  frozen = false
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
  private readonly sessions = new Map<string, Session>()
  private readonly pending = new Map<string, (result: NodeResult) => void>()
  private readonly pinger: NodeJS.Timeout
  private closed = false

  constructor(
    private readonly store: Store,
    private readonly identity: KeyPair,
    private readonly log: Logger,
    private readonly timing: HubTiming = defaultHubTiming,
  ) {
    super()
    this.server.on('connection', (socket) => this.accept(socket))
    this.pinger = setInterval(() => this.ping(), timing.pingMs)
    this.pinger.unref()
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.server.handleUpgrade(req, socket, head, (ws) => this.server.emit('connection', ws, req))
  }

  isOnline(nodeId: string): boolean {
    return this.sessions.has(nodeId)
  }

  online(): string[] {
    return [...this.sessions.keys()]
  }

  /**
   * Signs and sends one instruction, then waits for the node's answer. Resolves, never rejects:
   * an offline node, a refusal and a timeout are all `ok: false` with a reason.
   */
  instruct(nodeId: string, body: InstructionBody, timeoutMs?: number): Promise<NodeResult> {
    const session = this.sessions.get(nodeId)
    if (!session) {
      return Promise.resolve({ ok: false, code: 'node_offline', message: r('hub.offline') })
    }
    const now = this.store.now()
    // Parsed before signing: a malformed instruction is a bug here, not something to send.
    const parsed = Instruction.safeParse({
      ...body,
      nodeId,
      counter: this.store.reserveInstruction(nodeId),
      issuedAt: now,
      expiresAt: now + this.timing.instructionTtlMs,
    })
    if (!parsed.success) {
      return Promise.resolve({ ok: false, code: 'invalid', message: parsed.error.message })
    }
    const instruction = parsed.data
    const frame = signInstruction(this.identity.priv, instruction)
    const hash = sha256Hex(frame.payload)
    this.store.setInstructionHash(nodeId, hash)
    // The payload is never audited: it can hold a prompt or a sealed credential.
    this.store.audit('conductor', 'instruction.sent', nodeId, {
      op: instruction.op,
      counter: instruction.counter,
      hash,
      ...('workerId' in instruction && instruction.workerId
        ? { worker: instruction.workerId }
        : {}),
    })
    this.emit('instruction', nodeId, instruction)
    return this.await(session, instruction.counter, instruction.op, frame, timeoutMs)
  }

  /** Sends a frame as is. Tests use it to deliver instructions the conductor would never sign. */
  sendFrame(nodeId: string, frame: ConductorFrame, payload?: Uint8Array): boolean {
    const session = this.sessions.get(nodeId)
    if (!session) return false
    session.socket.send(session.channel.seal(frame, payload))
    return true
  }

  /** Like `instruct`, for a frame built elsewhere. Used by tests that forge instructions. */
  sendInstructionFrame(
    nodeId: string,
    counter: number,
    frame: Extract<ConductorFrame, { t: 'instr' }>,
  ): Promise<NodeResult> {
    const session = this.sessions.get(nodeId)
    if (!session) {
      return Promise.resolve({ ok: false, code: 'node_offline', message: r('hub.offline') })
    }
    return this.await(session, counter, 'raw', frame)
  }

  private await(
    session: Session,
    counter: number,
    op: string,
    frame: ConductorFrame,
    timeoutMs = this.timing.instructionTimeoutMs,
  ): Promise<NodeResult> {
    const key = `${session.nodeId}:${counter}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        resolve({ ok: false, code: 'timeout', message: r('hub.noAnswer', { op }) })
      }, timeoutMs)
      this.pending.set(key, (result) => {
        clearTimeout(timer)
        this.pending.delete(key)
        resolve(result)
      })
      session.socket.send(session.channel.seal(frame))
    })
  }

  /** Revocation and shutdown: closes the node's socket. */
  disconnect(nodeId: string, code = 4410, reason = 'closed by the conductor'): void {
    const session = this.sessions.get(nodeId)
    if (session) this.end(session, code, reason)
  }

  close(): void {
    this.closed = true
    clearInterval(this.pinger)
    for (const session of this.sessions.values()) session.socket.terminate()
    this.sessions.clear()
    this.server.close()
  }

  private ping(): void {
    for (const session of this.sessions.values()) {
      if (!session.alive) {
        session.socket.terminate()
        continue
      }
      session.alive = false
      session.socket.ping()
    }
  }

  // --- handshake ------------------------------------------------------------------------------

  private accept(socket: WebSocket): void {
    const refuse = (code: string, message: string) => {
      socket.send(JSON.stringify({ t: 'error', code, message }))
      socket.close(4401, code)
    }
    const timer = setTimeout(
      () => socket.close(4408, 'handshake timeout'),
      this.timing.handshakeTimeoutMs,
    )
    socket.on('error', () => socket.terminate())
    socket.once('close', () => clearTimeout(timer))

    socket.once('message', (data, isBinary) => {
      let raw: unknown
      try {
        raw = isBinary ? null : JSON.parse(text(data))
      } catch {
        raw = null
      }
      const mismatch = protocolMismatch((raw as { protocol?: unknown } | null)?.protocol)
      if (raw && mismatch) return refuse('unsupported_protocol', mismatch)
      const hello = Hello.safeParse(raw)
      if (!hello.success) return refuse('bad_hello', 'expected a hello message')

      const node = this.store.node(hello.data.nodeId)
      if (node?.status !== 'active' || !node.pubkey) {
        this.log.warn('refused a connection from an unknown node', { node: hello.data.nodeId })
        return refuse('unknown_node', 'this node is not enrolled or was removed')
      }

      const ephemeral = generateKeyPair('x25519')
      const challenge = { nonce: randomToken(32), eph: ephemeral.pub }
      socket.send(
        JSON.stringify({
          t: 'challenge',
          protocol: PROTOCOL_VERSION,
          ...challenge,
          sig: signDetached(
            this.identity.priv,
            transcript('conductor', node.id, hello.data, challenge),
          ),
        }),
      )

      socket.once('message', (reply, replyIsBinary) => {
        let auth: ReturnType<typeof Auth.safeParse>
        try {
          auth = Auth.safeParse(replyIsBinary ? null : JSON.parse(text(reply)))
        } catch {
          return refuse('bad_auth', 'expected an auth message')
        }
        if (!auth.success) return refuse('bad_auth', 'expected an auth message')
        // The nonce in the challenge is fresh, so a recorded hello and auth cannot be replayed.
        // Read again: a node removed or re-keyed while it answered must not get in with the old key.
        const current = this.store.node(node.id)
        if (current?.status !== 'active' || !current.pubkey) {
          return refuse('unknown_node', 'this node is not enrolled or was removed')
        }
        const signed = transcript('node', node.id, hello.data, challenge)
        if (!verifyDetached(current.pubkey, signed, auth.data.sig)) {
          this.store.audit('node', 'node.auth_refused', node.id, { reason: 'bad_signature' })
          return refuse('bad_signature', 'the signature does not match the enrolled key')
        }
        clearTimeout(timer)
        const channel = openChannel(
          'conductor',
          ephemeral.priv,
          hello.data.eph,
          hello.data.nonce,
          challenge.nonce,
        )
        this.open({ nodeId: node.id, socket, channel, alive: true })
      })
    })
  }

  private open(session: Session): void {
    const { nodeId, socket } = session
    const previous = this.sessions.get(nodeId)
    this.sessions.set(nodeId, session)
    // A reconnect replaces the old socket, which may be half-open.
    previous?.socket.close(4409, 'replaced by a new session')

    socket.on('pong', () => {
      session.alive = true
    })
    socket.on('message', (data, isBinary) => {
      // Frames still in flight on a session that was already ended are ignored.
      if (this.sessions.get(nodeId) !== session) return
      let frame: NodeFrame
      let payload: Buffer
      try {
        if (!isBinary) throw new FrameError('expected a sealed frame')
        const opened = session.channel.open(
          Array.isArray(data) ? Buffer.concat(data) : (data as Buffer),
        )
        frame = NodeFrame.parse(opened.header)
        payload = opened.payload
      } catch (error) {
        // Replayed, dropped, reordered or malformed: the session ends, the node reconnects.
        const reason = error instanceof FrameError ? error.message : 'malformed frame'
        this.log.warn('closing a node session', { node: nodeId, reason })
        this.store.audit('node', 'session.rejected', nodeId, { reason })
        this.end(session, 4400, 'bad frame')
        return
      }
      if (frame.t === 'result') {
        this.pending.get(`${nodeId}:${frame.counter}`)?.(
          frame.ok
            ? { ok: true, data: frame.data }
            : { ok: false, code: frame.code ?? 'refused', message: frame.message ?? 'refused' },
        )
      }
      // While the conductor moves (PLAN 5.19) node frames are not taken: unacknowledged
      // events stay buffered on the node and go to whichever conductor it talks to next.
      if (this.frozen) return
      try {
        this.emit('frame', nodeId, frame, payload)
      } catch (error) {
        // A frame the conductor cannot handle must not take it down: the node would send it
        // again on reconnect and crash it again.
        this.log.error('handling a node frame failed', { node: nodeId, frame: frame.t, err: error })
      }
    })
    socket.once('close', () => this.end(session, 1000, 'closed'))

    this.store.nodeSeen(nodeId)
    this.emit('online', nodeId)
  }

  /** Ends a session at once: the node counts as offline before the socket finishes closing. */
  private end(session: Session, code: number, reason: string): void {
    const { nodeId, socket } = session
    if (socket.readyState === socket.OPEN) socket.close(code, reason)
    // After shutdown the store is closed too; there is nothing left to record.
    if (this.closed || this.sessions.get(nodeId) !== session) return
    this.sessions.delete(nodeId)
    for (const [key, resolve] of this.pending) {
      if (key.startsWith(`${nodeId}:`)) {
        resolve({ ok: false, code: 'node_offline', message: r('hub.wentOffline') })
      }
    }
    this.store.nodeSeen(nodeId)
    this.emit('offline', nodeId)
  }
}
