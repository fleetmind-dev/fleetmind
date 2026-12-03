import { arch, platform } from 'node:os'
import { fingerprint, generateKeyPair, signDetached, verifyDetached } from '@fleetmind/core'
import {
  decodeEnrolmentCode,
  type EnrolRequest,
  EnrolResponse,
  enrolledMessage,
  enrolmentKey,
  enrolProofMessage,
  IdentityResponse,
  PROTOCOL_VERSION,
  protocolMismatch,
} from '@fleetmind/protocol'
import { type NodeConfig, NodeState } from './state.js'

export const AGENT_VERSION = '0.1.0'

/** Joins a path onto the conductor URL, keeping any path prefix a reverse proxy adds. */
export function endpoint(base: string, path: string): URL {
  return new URL(path, base.endsWith('/') ? base : `${base}/`)
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

export interface EnrolOptions {
  tags?: string[]
  /** Allow plain http to a host that is not this machine. Off: TLS is required. */
  allowInsecure?: boolean
}

/**
 * Consumes a one-time enrolment code (PLAN 5.3): checks the conductor against the fingerprint in
 * the code, creates this node's keys, proves knowledge of the code and pins the conductor key.
 */
export async function enrol(
  code: string,
  dir: string,
  options: EnrolOptions = {},
): Promise<NodeConfig> {
  if (NodeState.exists(dir)) throw new Error(`a node is already enrolled in ${dir}`)
  const { url, fp, secret } = decodeEnrolmentCode(code)
  const target = new URL(url)
  if (target.protocol !== 'https:' && !isLoopback(target.hostname) && !options.allowInsecure) {
    throw new Error(`refusing to enrol over plain http with ${target.hostname}; use https`)
  }

  const identity = IdentityResponse.parse(await getJson(endpoint(url, 'v1/identity')))
  const mismatch = protocolMismatch(identity.protocol)
  if (mismatch) throw new Error(mismatch)
  if (fingerprint(identity.signPub) !== fp) {
    throw new Error('the conductor key does not match the fingerprint in the enrolment code')
  }

  const sign = generateKeyPair('ed25519')
  const box = generateKeyPair('x25519')
  const proofKey = enrolmentKey(secret)
  const request: EnrolRequest = {
    protocol: PROTOCOL_VERSION,
    enrolPub: proofKey.pub,
    signPub: sign.pub,
    boxPub: box.pub,
    proof: signDetached(proofKey.priv, enrolProofMessage(sign.pub, box.pub, fp)),
    agentVersion: AGENT_VERSION,
    platform: `${platform()}-${arch()}`,
  }
  const response = EnrolResponse.parse(await getJson(endpoint(url, 'v1/enrol'), request))
  // The answer must come from the key holder, not from whoever answered the HTTP request.
  if (
    !verifyDetached(
      identity.signPub,
      enrolledMessage(response.nodeId, sign.pub, box.pub),
      response.sig,
    )
  ) {
    throw new Error('the enrolment answer is not signed by the conductor key')
  }

  const config: NodeConfig = {
    nodeId: response.nodeId,
    label: response.label,
    conductorUrl: url,
    conductorSignPub: identity.signPub,
    tags: options.tags ?? [],
  }
  NodeState.create(dir, config, { sign, box })
  return config
}

async function getJson(url: URL, body?: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const parsed = (await response.json().catch(() => null)) as { error?: string } | null
  if (!response.ok) {
    throw new Error(`the conductor refused: ${parsed?.error ?? `HTTP ${response.status}`}`)
  }
  return parsed
}
