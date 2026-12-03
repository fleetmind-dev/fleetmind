import { signDetached, verifyDetached } from '@fleetmind/core'
import { z } from 'zod'
import { Id, Key, Sig } from './enrol.js'
import { ArtifactRule, Label, NodePolicy, Scope } from './policy.js'

const Json = z.record(z.string(), z.unknown())
/** A sealed box (base64url) only the target node can open. */
const Sealed = z.string().regex(/^[A-Za-z0-9_-]{64,}$/)
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/)

export const ArtifactKind = z.enum(['file', 'directory', 'repo', 'log', 'report'])
export type ArtifactKind = z.infer<typeof ArtifactKind>

export const ArtifactMeta = z.strictObject({
  artifactId: Id,
  name: z.string().min(1).max(255),
  kind: ArtifactKind,
  size: z.number().int().nonnegative(),
  sha256: Sha256,
  classification: z.string().min(1),
})
export type ArtifactMeta = z.infer<typeof ArtifactMeta>

/** A skill folder's name: what a policy, a setting and a spawn refer to it by. */
export const SkillName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'a skill name is a lowercase slug')

/** An agent skill installed on a node (PLAN 5.16 Skills): instructions a worker can load. */
export const SkillInfo = z.strictObject({
  name: SkillName,
  version: z.string().max(40).optional(),
  description: z.string().max(300).optional(),
  source: z.string().max(200).optional(),
})
export type SkillInfo = z.infer<typeof SkillInfo>

/** What the home node shows of a file: its first lines, or a small image. */
export const ArtifactPreview = z.strictObject({
  kind: z.enum(['text', 'code', 'table', 'image', 'none']),
  lines: z.array(z.string().max(160)).max(12).optional(),
  /** `data:image/(png|jpeg|gif|webp);base64,...`, at most 128 KB of image. */
  image: z
    .string()
    .regex(/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/)
    .max(180_000)
    .optional(),
})
export type ArtifactPreview = z.infer<typeof ArtifactPreview>

export const McpTool = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  description: z.string(),
  inputSchema: Json,
})
export type McpTool = z.infer<typeof McpTool>

export const Credential = z.strictObject({
  kind: z.enum(['oauthToken', 'apiKey']),
  sealed: Sealed,
})
export type Credential = z.infer<typeof Credential>

// ---------------------------------------------------------------------------
// Signed instructions: the only thing a node executes (PLAN 5.2, 5.10).
// The set of operations is fixed; anything else is not implemented on the node.

const base = {
  nodeId: Id,
  /** Strictly increasing per node, across sessions. */
  counter: z.number().int().positive(),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
}

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
const HttpUrl = z.url({ protocol: /^https?$/ })
/** How a token is sent to an HTTP service: `<header>: <scheme> <token>`. */
const HttpAuth = {
  header: z.string().min(1).default('Authorization'),
  scheme: z.string().default('Bearer'),
}
const HeaderName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/)

/**
 * What the operator allows of each tool an MCP server offers (PLAN 5.22). With a list, a tool
 * not in it is blocked; `read` tools skip the outbound-write gate, `write` tools pass it.
 * Without a list, every tool is offered and one that does not declare itself read-only writes.
 */
export const ToolAccess = z.enum(['read', 'write', 'blocked'])
export type ToolAccess = z.infer<typeof ToolAccess>
const Tools = z.record(z.string().min(1).max(128), ToolAccess).optional()

/**
 * What a connection reaches and how (PLAN 5.15). Credentials are never here: `secret` and
 * `secretEnv` hold the names of vault secrets, whose values travel sealed to one node.
 */
export const ConnectionConfig = z.discriminatedUnion('kind', [
  /** An MCP server the node starts for the worker. */
  z.strictObject({
    kind: z.literal('mcp-stdio'),
    command: z.array(z.string().min(1)).min(1),
    env: z.record(EnvName, z.string()).default({}),
    secretEnv: z.record(EnvName, z.string().min(1)).default({}),
    tools: Tools,
  }),
  /**
   * A remote MCP server over streamable HTTP: a static token (`secret`), extra headers whose
   * values are vault secrets, or OAuth run by the conductor (`oauth`), which then sends a
   * short-lived access token as `token`.
   */
  z.strictObject({
    kind: z.literal('mcp-http'),
    url: HttpUrl,
    ...HttpAuth,
    secret: z.string().min(1).optional(),
    headers: z.record(HeaderName, z.string().min(1)).default({}),
    oauth: z.boolean().default(false),
    tools: Tools,
  }),
  /** A service's own HTTP API with the operator's token, called through the node. */
  z.strictObject({
    kind: z.literal('api'),
    baseUrl: HttpUrl,
    ...HttpAuth,
    secret: z.string().min(1),
  }),
  /**
   * A command-line tool that needs a credential, here a secrets manager: `get` is the one
   * invocation a worker may make, with `{name}` where the secret's name goes.
   */
  z.strictObject({
    kind: z.literal('cli'),
    binary: z.string().regex(/^[\w.-]+$/),
    get: z.array(z.string().min(1)).min(1),
    secretEnv: z.record(EnvName, z.string().min(1)),
  }),
])
export type ConnectionConfig = z.infer<typeof ConnectionConfig>

/** What a worker may do with one tool of a connection: the operator's list, else the server's word. */
export function toolAccess(
  config: ConnectionConfig,
  tool: { name: string; annotations?: { readOnlyHint?: boolean } },
): ToolAccess {
  const list = config.kind === 'mcp-stdio' || config.kind === 'mcp-http' ? config.tools : undefined
  if (list) return list[tool.name] ?? 'blocked'
  return tool.annotations?.readOnlyHint === true ? 'read' : 'write'
}

/** Whether what a connection writes is labelled as coming from an app (PLAN 5.17). */
export const BrandsOutput = z.enum(['no', 'yes', 'unknown'])
export type BrandsOutput = z.infer<typeof BrandsOutput>

/** A connection as one worker gets it. */
export const ConnectionSpec = z.strictObject({
  id: Label,
  /** What it reaches (an issue tracker, a mailbox); several connections may lead to one. */
  service: Label,
  classification: z.string().min(1).optional(),
  brandsOutput: BrandsOutput.default('unknown'),
  /** The connection to write through instead, when this one brands what it writes. */
  writeRoute: Label.optional(),
  config: ConnectionConfig,
  /** Values of the secrets the config names, sealed to the node. Keys: an env name, or `token`. */
  secrets: z.record(z.string(), Sealed).default({}),
})
export type ConnectionSpec = z.infer<typeof ConnectionSpec>

/** The settings a worker is started with that its node acts on (PLAN 5.16, 5.17). */
export const WorkerSettings = z.strictObject({
  omitAi: z.boolean().default(true),
  /** Services where the operator accepts a route that brands what it writes. */
  allowBranded: z.array(z.string().min(1)).default([]),
  /** Words the attribution check lets through. */
  allowTerms: z.array(z.string().min(1)).default([]),
  /** Who the worker commits as: `Name <address>`. */
  gitIdentity: z.string().min(1).optional(),
  /** Language to talk to the operator in, and of produced content (PLAN 5.20). */
  chatLanguage: z.string().min(2).max(20).default('en'),
  outputLanguage: z.string().min(2).max(20).default('en'),
})
export type WorkerSettings = z.infer<typeof WorkerSettings>

/** Where a loop reads its tasks on a node (PLAN 5.14). The master's own list lives in the store. */
export const QueueSource = z.discriminatedUnion('kind', [
  /** Unchecked items of a checklist file in one of the scope's roots. */
  z.strictObject({ kind: z.literal('checklist'), path: z.string().min(1).max(1024) }),
  /** Open issues of one repository, read with the source-hosting CLI. */
  z.strictObject({
    kind: z.literal('issues'),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    /** Only issues that carry every one of these labels. */
    labels: z
      .array(z.string().regex(/^[\w .:/-]+$/))
      .max(10)
      .default([]),
    /** Labels that put an issue first, most urgent first. */
    priority: z
      .array(z.string().regex(/^[\w .:/-]+$/))
      .max(10)
      .default([]),
  }),
])
export type QueueSource = z.infer<typeof QueueSource>

export const Instruction = z.discriminatedUnion('op', [
  z.strictObject({
    ...base,
    op: z.literal('policy.set'),
    version: z.number().int().positive(),
    policy: NodePolicy,
  }),
  z.strictObject({
    ...base,
    op: z.literal('worker.spawn'),
    workerId: Id,
    accountId: Label,
    adapter: z.string().min(1),
    /** Absent for node-login accounts: the credential already lives on the node. */
    credential: Credential.optional(),
    ttlSeconds: z.number().int().positive(),
    limits: z
      .strictObject({
        memoryMB: z.number().int().positive().optional(),
        cpuSeconds: z.number().int().positive().optional(),
      })
      .prefault({}),
    classification: z.string().min(1),
    artifactRule: ArtifactRule.prefault({}),
    /** Shared-context bridge: the token stays in the node agent, never in the worker. */
    mcp: z.strictObject({ token: z.string().min(16), tools: z.array(McpTool) }).optional(),
    /** Tools and connectors this worker may use (PLAN 5.15). */
    connections: z.array(ConnectionSpec).default([]),
    settings: WorkerSettings.prefault({}),
    /** Project context for the job, written read-only into the working directory (PLAN 5.13). */
    contextPack: z.string().optional(),
    /** Skills the worker loads; the node loads only those its own policy lists. */
    skills: z.array(SkillName).default([]),
    cwd: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('worker.task'),
    workerId: Id,
    taskId: Id,
    prompt: z.string(),
    scope: Scope,
    /** Adapter permission settings the conductor computed from the scope. */
    permissions: Json,
    secrets: z.record(z.string(), Sealed).default({}),
    resume: z.string().optional(),
    /** A correction for a worker that is busy: it reaches the running task (PLAN 5.0). */
    followUp: z.boolean().default(false),
    /** What this turn runs with; a change from the last turn restarts the session (PLAN 5.18). */
    model: z.string().optional(),
    effort: z.string().optional(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('worker.stop'),
    workerId: Id,
    mode: z.enum(['graceful', 'kill']),
    reason: z.string(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('credential.push'),
    accountId: Label,
    credential: Credential,
  }),
  z.strictObject({ ...base, op: z.literal('credential.wipe'), accountId: Label }),
  /** Runs the provider's own sign-in for a node-login account in its profile on the node. */
  z.strictObject({ ...base, op: z.literal('account.login'), accountId: Label, adapter: Label }),
  /** The code the provider showed the operator, typed into the running sign-in (PLAN 5.24). */
  z.strictObject({
    ...base,
    op: z.literal('account.loginCode'),
    accountId: Label,
    code: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[\x21-\x7e]+$/),
  }),
  z.strictObject({
    ...base,
    op: z.literal('transfer.receive'),
    transferId: Id,
    artifact: ArtifactMeta,
    rule: ArtifactRule.prefault({}),
    srcNodeId: Id,
    srcLabel: Label,
    srcSignPub: Key,
    workerId: Id.optional(),
    accountId: Label.optional(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('transfer.send'),
    transferId: Id,
    artifactId: Id,
    sha256: Sha256,
    dstNodeId: Id,
    dstLabel: Label,
    dstBoxPub: Key,
    chunkSize: z.number().int().positive(),
    /** Chunks the destination already holds (base64url bitmap); absent means none. */
    have: z.string().optional(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('transfer.cancel'),
    transferId: Id,
    reason: z.string(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('artifact.delete'),
    artifactId: Id,
    reason: z.string(),
  }),
  /** Lists the tools of a connection's MCP server from this node, for Test connection (5.22). */
  z.strictObject({ ...base, op: z.literal('connection.test'), connection: ConnectionSpec }),
  /** A short look at a held file for the artifacts screen (PLAN 5.18); never the whole file. */
  z.strictObject({ ...base, op: z.literal('artifact.preview'), artifactId: Id }),
  z.strictObject({
    ...base,
    op: z.literal('artifact.rule'),
    artifactId: Id,
    rule: ArtifactRule,
    restricted: z.boolean(),
  }),
  z.strictObject({
    ...base,
    op: z.literal('queue.poll'),
    /** Reads a loop's queue on the node, inside the scope its workers would have (PLAN 5.14). */
    accountId: Label,
    scope: Scope,
    secrets: z.record(z.string(), Sealed).default({}),
    source: QueueSource,
  }),
  z.strictObject({ ...base, op: z.literal('node.rotateKey') }),
  /** Full control off (PLAN 5.26): the node removes the sudoers drop-in and its marker. */
  z.strictObject({ ...base, op: z.literal('node.fullControlOff') }),
  /** Check the machine's readiness again, and with `fix` fix what needs no person (PLAN 5.29). */
  z.strictObject({ ...base, op: z.literal('node.readiness'), fix: z.boolean() }),
  z.strictObject({ ...base, op: z.literal('node.remove') }),
  // Moving the master to this node (PLAN 5.19): check, copy, verify, start, or throw away.
  z.strictObject({ ...base, op: z.literal('conductor.check') }),
  z.strictObject({
    ...base,
    op: z.literal('conductor.chunk'),
    moveId: Id,
    index: z.number().int().nonnegative(),
    total: z.number().int().positive().max(100_000),
    /** Sealed to this node's X25519 key, with `moveId:index` as associated data. */
    data: Sealed,
  }),
  z.strictObject({
    ...base,
    op: z.literal('conductor.receive'),
    moveId: Id,
    total: z.number().int().positive().max(100_000),
    /** Of the whole bundle, before sealing. */
    sha256: Sha256,
    url: HttpUrl,
    listen: z.string().max(300).optional(),
  }),
  z.strictObject({ ...base, op: z.literal('conductor.start'), moveId: Id }),
  z.strictObject({ ...base, op: z.literal('conductor.discard'), moveId: Id }),
  // Every node: the conductor moves to `url` with a new key (PLAN 5.19, step 5).
  z.strictObject({
    ...base,
    op: z.literal('conductor.handover'),
    url: HttpUrl,
    signPub: Key,
    /** Until then the node keeps trying the new conductor; after it, it goes back. */
    until: z.number().int().positive(),
  }),
])
export type Instruction = z.infer<typeof Instruction>
export type InstructionOf<Op extends Instruction['op']> = Extract<Instruction, { op: Op }>
/** An instruction as the conductor writes it: defaults omitted, no node, counter or expiry yet. */
export type InstructionBody =
  z.input<typeof Instruction> extends infer I
    ? I extends z.input<typeof Instruction>
      ? Omit<I, keyof typeof base>
      : never
    : never

export const InstructionFrame = z.strictObject({
  t: z.literal('instr'),
  /** The exact JSON text that was signed. */
  payload: z.string(),
  sig: Sig,
})
export type InstructionFrame = z.infer<typeof InstructionFrame>

export function signInstruction(conductorPriv: string, instruction: Instruction): InstructionFrame {
  const payload = JSON.stringify(instruction)
  return { t: 'instr', payload, sig: signDetached(conductorPriv, payload) }
}

export class InstructionError extends Error {
  constructor(
    readonly code: 'bad_signature' | 'malformed' | 'wrong_node' | 'replayed' | 'expired',
    message: string,
  ) {
    super(message)
  }
}

/**
 * How far a node's clock may run ahead of the conductor's before an instruction counts as
 * expired. Replay is stopped by the counter and the session keys; expiry only bounds delay.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000

export interface VerifyContext {
  conductorPub: string
  nodeId: string
  /** Counter of the last instruction this node accepted. */
  lastCounter: number
  now: number
}

/** Rejects unsigned, malformed, wrong-node, replayed and expired instructions. */
export function verifyInstruction(frame: InstructionFrame, context: VerifyContext): Instruction {
  if (!verifyDetached(context.conductorPub, frame.payload, frame.sig)) {
    throw new InstructionError('bad_signature', 'instruction is not signed by the conductor')
  }
  let parsed: ReturnType<typeof Instruction.safeParse>
  try {
    parsed = Instruction.safeParse(JSON.parse(frame.payload))
  } catch {
    throw new InstructionError('malformed', 'instruction is not JSON')
  }
  if (!parsed.success) {
    throw new InstructionError(
      'malformed',
      `unknown or malformed instruction: ${parsed.error.message}`,
    )
  }
  const instruction = parsed.data
  if (instruction.nodeId !== context.nodeId) {
    throw new InstructionError('wrong_node', 'instruction is addressed to another node')
  }
  if (instruction.counter <= context.lastCounter) {
    throw new InstructionError('replayed', 'instruction counter was already used')
  }
  if (instruction.expiresAt + MAX_CLOCK_SKEW_MS <= context.now) {
    // The signature holds, so `issuedAt` is the conductor's own clock: say how far apart they are.
    const seconds = Math.round((context.now - instruction.issuedAt) / 1000)
    throw new InstructionError(
      'expired',
      `instruction has expired: issued ${seconds} s ago by this machine's clock; check that its clock is set`,
    )
  }
  return instruction
}

// ---------------------------------------------------------------------------
// Frames inside the encrypted session.

const TransferRelay = z.strictObject({
  t: z.literal('relay'),
  transferId: Id,
  kind: z.enum(['header', 'chunk', 'ack', 'nack']),
  index: z.number().int().nonnegative().optional(),
  /** header only: transfer key sealed to the destination, and the source signature. */
  key: Sealed.optional(),
  sig: Sig.optional(),
})
export type TransferRelay = z.infer<typeof TransferRelay>

/** Conductor to node. Only `instr` makes the node act. */
export const ConductorFrame = z.discriminatedUnion('t', [
  InstructionFrame,
  TransferRelay,
  z.strictObject({
    t: z.literal('reply'),
    id: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.strictObject({ t: z.literal('ack'), workerId: Id, seq: z.number().int().nonnegative() }),
])
export type ConductorFrame = z.infer<typeof ConductorFrame>

/**
 * Everything a worker reports travels as numbered events the conductor acknowledges: the
 * adapter's events (text, tool_use, usage, limit_hit, error, done) and the node's own `ended`
 * (state stopped, failed or expired, with a reason). Unacknowledged events are sent again
 * after a reconnect, so none is lost with a session.
 */
export const WorkerEvent = z.looseObject({ type: z.string() })
export type WorkerEvent = z.infer<typeof WorkerEvent>

export const SandboxKind = z.enum(['none', 'bwrap', 'sandbox-exec'])
export type SandboxKind = z.infer<typeof SandboxKind>

/** One item of a machine's readiness (PLAN 5.29). `human`: only a person can fix it. */
export const ReadinessItem = z.strictObject({
  id: z.enum(['boot', 'awake', 'browser']),
  state: z.enum(['ok', 'missing', 'unknown']),
  detail: z.string().max(300),
  human: z.boolean(),
})
export type ReadinessItem = z.infer<typeof ReadinessItem>

/** Node to conductor. Authenticated by the session; never treated as an instruction. */
export const NodeFrame = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('state'),
    agentVersion: z.string(),
    platform: z.string(),
    policyVersion: z.number().int().nonnegative(),
    lastInstruction: z.strictObject({ counter: z.number().int(), hash: Sha256 }).nullable(),
    /** First session with a conductor this node moved to: its last instruction came from the old one. */
    movedFrom: Key.optional(),
    workers: z.array(
      z.strictObject({ workerId: Id, busy: z.boolean(), sessionRef: z.string().optional() }),
    ),
    transfers: z.array(
      z.strictObject({ transferId: Id, role: z.enum(['src', 'dst']), have: z.string() }),
    ),
    artifacts: z.array(Id),
  }),
  z.strictObject({
    t: z.literal('metrics'),
    freeMemMB: z.number().nonnegative(),
    totalMemMB: z.number().positive(),
    load1: z.number().nonnegative(),
    cores: z.number().int().positive(),
    runningWorkers: z.number().int().nonnegative(),
    tags: z.array(z.string()).default([]),
    sandbox: SandboxKind,
    adapters: z.array(z.string()),
    /** Skills installed on the node, whether or not its policy lets workers load them. */
    skills: z.array(SkillInfo).max(200).default([]),
    /** The installer was run with `--full-control` here (PLAN 5.26); the operator decides. */
    fullControl: z.boolean().default(false),
    /** Machine readiness (PLAN 5.29), checked at start and after a fix. */
    readiness: z.array(ReadinessItem).max(10).default([]),
  }),
  z.strictObject({
    t: z.literal('result'),
    counter: z.number().int().positive(),
    ok: z.boolean(),
    /** Machine-readable refusal reason, for example a policy rule. */
    code: z.string().optional(),
    message: z.string().optional(),
    data: z.unknown().optional(),
  }),
  z.strictObject({
    t: z.literal('worker.event'),
    workerId: Id,
    taskId: Id,
    seq: z.number().int().nonnegative(),
    ts: z.number().int(),
    event: WorkerEvent,
  }),
  z.strictObject({
    t: z.literal('artifact.report'),
    artifact: ArtifactMeta,
    workerId: Id,
    taskId: Id.optional(),
    restricted: z.boolean(),
    /** false while the job still runs and the file may change. */
    final: z.boolean(),
  }),
  z.strictObject({ t: z.literal('artifact.deleted'), artifactId: Id, reason: z.string() }),
  z.strictObject({
    t: z.literal('transfer.status'),
    transferId: Id,
    role: z.enum(['src', 'dst']),
    state: z.enum(['accepted', 'refused', 'progress', 'committed', 'failed', 'sent']),
    have: z.string().optional(),
    chunks: z.number().int().nonnegative().optional(),
    code: z.string().optional(),
    reason: z.string().optional(),
  }),
  TransferRelay,
  z.strictObject({
    t: z.literal('mcp.call'),
    id: z.string(),
    workerId: Id,
    token: z.string(),
    tool: z.string(),
    args: Json,
  }),
  /** How a sign-in started with `account.login` goes. Never carries a credential. */
  z.strictObject({
    t: z.literal('login.status'),
    accountId: Label,
    state: z.enum(['pending', 'signed_in', 'failed']),
    link: z
      .string()
      .max(2048)
      .regex(/^https:\/\/\S+$/)
      .optional(),
    code: z
      .string()
      .regex(/^[A-Za-z0-9-]{4,16}$/)
      .optional(),
    detail: z.string().max(500).optional(),
  }),
  z.strictObject({
    t: z.literal('profile.health'),
    accountId: Label,
    loggedIn: z.boolean(),
    detail: z.string().optional(),
  }),
])
export type NodeFrame = z.infer<typeof NodeFrame>
export type NodeFrameOf<T extends NodeFrame['t']> = Extract<NodeFrame, { t: T }>

// ---------------------------------------------------------------------------

/** Which chunks of a transfer one side holds. Sent as base64url. */
export class Bitmap {
  private readonly bits: Buffer

  constructor(
    readonly total: number,
    encoded?: string,
  ) {
    this.bits = Buffer.alloc(Math.ceil(total / 8))
    if (encoded) Buffer.from(encoded, 'base64url').copy(this.bits)
  }

  has(index: number): boolean {
    return index < this.total && ((this.bits[index >> 3] ?? 0) & (1 << (index & 7))) !== 0
  }

  set(index: number): void {
    if (index < 0 || index >= this.total) throw new RangeError(`chunk ${index} out of range`)
    this.bits[index >> 3] = (this.bits[index >> 3] ?? 0) | (1 << (index & 7))
  }

  missing(): number[] {
    const out: number[] = []
    for (let index = 0; index < this.total; index++) if (!this.has(index)) out.push(index)
    return out
  }

  get count(): number {
    return this.total - this.missing().length
  }

  get complete(): boolean {
    return this.missing().length === 0
  }

  toString(): string {
    return this.bits.toString('base64url')
  }
}
