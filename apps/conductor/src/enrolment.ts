import {
  fingerprint,
  type KeyPair,
  newId,
  randomToken,
  signDetached,
  verifyDetached,
} from '@fleetmind/core'
import {
  ENROLMENT_TTL_MS,
  EnrolRequest,
  type EnrolResponse,
  encodeEnrolmentCode,
  enrolledMessage,
  enrolmentCodeHash,
  enrolmentKey,
  enrolProofMessage,
  type IdentityResponse,
  Label,
  PROTOCOL_VERSION,
  protocolMismatch,
} from '@fleetmind/protocol'
import { HttpError } from './http.js'
import { type Policies, policyTemplate } from './policies.js'
import { r } from './replies.js'
import type { Store } from './store.js'

/** Node enrolment (PLAN 5.3): the only per-machine trust step. */
export class Enrolment {
  constructor(
    private readonly store: Store,
    private readonly identity: KeyPair,
    private readonly policies: Policies,
    private readonly publicUrl: string,
  ) {}

  identityResponse(): IdentityResponse {
    return {
      protocol: PROTOCOL_VERSION,
      signPub: this.identity.pub,
      fingerprint: fingerprint(this.identity.pub),
    }
  }

  /** `node add <label>`: returns a one-time code, valid 15 minutes. */
  createCode(label: string, actor: string): string {
    const parsed = Label.safeParse(label)
    if (!parsed.success)
      throw new Error(r('enrol.invalidLabel', { label, problem: parsed.error.issues[0]?.message }))
    if (this.store.nodeByLabel(label)) throw new Error(r('enrol.exists', { label }))
    const secret = randomToken(16)
    this.store.addEnrolment(
      enrolmentCodeHash(enrolmentKey(secret).pub),
      label,
      this.store.now() + ENROLMENT_TTL_MS,
    )
    this.store.audit(actor, 'node.enrolment_code', label)
    return encodeEnrolmentCode({
      url: this.publicUrl,
      fp: fingerprint(this.identity.pub),
      secret,
    })
  }

  /** Consumes a code: stores the node's keys, burns the code, gives the node the deny-all policy. */
  enrol(body: unknown): EnrolResponse {
    const parsed = EnrolRequest.safeParse(body)
    if (!parsed.success) throw new HttpError(400, 'malformed enrolment request')
    const request = parsed.data
    const mismatch = protocolMismatch(request.protocol)
    if (mismatch) throw new HttpError(400, mismatch)

    const codeHash = enrolmentCodeHash(request.enrolPub)
    const proof = enrolProofMessage(request.signPub, request.boxPub, fingerprint(this.identity.pub))

    const outcome = this.store.tx((): EnrolResponse | { refused: string; label?: string } => {
      const row = this.store.enrolment(codeHash)
      if (!row) return { refused: 'unknown' }
      const refused = (reason: string) => ({ refused: reason, label: row.node_label })
      if (row.used_at !== null) return refused('used')
      if (row.expires_at <= this.store.now()) return refused('expired')
      if (!verifyDetached(request.enrolPub, proof, request.proof)) return refused('bad_proof')
      if (this.store.nodeByLabel(row.node_label)) return refused('label_taken')

      const nodeId = newId('node')
      this.store.addNode({
        id: nodeId,
        label: row.node_label,
        pubkey: request.signPub,
        boxPubkey: request.boxPub,
        agentVersion: request.agentVersion,
        platform: request.platform,
      })
      this.store.burnEnrolment(codeHash)
      this.store.audit('node', 'node.enrolled', nodeId, { label: row.node_label })
      this.policies.set(nodeId, policyTemplate('deny-all', row.node_label), 'conductor')
      return {
        protocol: PROTOCOL_VERSION,
        nodeId,
        label: row.node_label,
        sig: signDetached(
          this.identity.priv,
          enrolledMessage(nodeId, request.signPub, request.boxPub),
        ),
      }
    })
    if ('refused' in outcome) {
      // Only attempts against a code that exists are audited; random probes are not.
      if (outcome.label) {
        this.store.audit('node', 'node.enrol_refused', outcome.label, { reason: outcome.refused })
      }
      throw new HttpError(403, 'the enrolment code is invalid, expired or already used')
    }
    return outcome
  }
}
