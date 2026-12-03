import { randomToken } from '@fleetmind/core'
import type { Config } from './config.js'
import { r } from './replies.js'
import type { ApprovalRow, OperatorRow, Store } from './store.js'

const APPROVAL_TTL_MS = 24 * 3_600_000

export type ApprovalKind = ApprovalRow['kind']
/** Applies a decision and returns one line for the operator. */
export type Decide = (refId: string, approve: boolean, operatorId: string) => string

/**
 * The one place where the operator's decisions enter (PLAN 5.6, 5.10). A chat button carries a
 * one-time id; a press counts only when it comes from an operator identity, once, before it
 * expires, and only while `approvals.mode` is `chat`. The conductor CLI decides by reference.
 */
export class Approvals {
  private readonly handlers = new Map<ApprovalKind, Decide>()
  /** Sends the question with Approve and Deny buttons to the operator's chats. */
  ask: (text: string, approvalId: string, kind: ApprovalKind, refId: string) => void = () => {}

  /** `approvals.mode`, read each time: it is a setting the operator can change. */
  mode: () => Config['approvals']['mode']

  constructor(
    private readonly store: Store,
    config: Config,
  ) {
    this.mode = () => config.approvals.mode
  }

  /**
   * Whether a sensitive setting may be confirmed from this chat surface. It is confirmed on a
   * chat service; the web chat counts only on an install where no chat service is paired, since
   * it is then the operator's only chat (decision 258).
   */
  settingConfirmableOn(surface: string | undefined): boolean {
    if (surface !== 'web') return true
    return this.store.operators().every((operator) => operator.chat_surface === 'web')
  }

  on(kind: ApprovalKind, decide: Decide): void {
    this.handlers.set(kind, decide)
  }

  /**
   * Something needs the operator. In chat mode they get buttons; otherwise it waits for the CLI.
   * A setting change is the exception: it is confirmed in the chat whatever the mode, since the
   * mode is itself a setting.
   */
  request(kind: ApprovalKind, refId: string, text: string): void {
    if (kind !== 'setting' && this.mode() !== 'chat') return
    const id = randomToken(12)
    this.store.addApproval({ id, kind, refId, expiresAt: this.store.now() + APPROVAL_TTL_MS })
    this.ask(text, id, kind, refId)
  }

  /**
   * A button was pressed. `data` is `ap:<id>:y` or `ap:<id>:n`. Returns what to tell whoever
   * pressed it, or undefined to stay silent (a stranger gets no reply at all).
   */
  press(operator: OperatorRow | undefined, data: string): string | undefined {
    const [, id, answer] = /^ap:([A-Za-z0-9_-]+):([yn])$/.exec(data) ?? []
    if (!id || !answer) return undefined
    const approval = this.store.approval(id)
    const reject = (reason: string, reply?: string) => {
      this.store.audit(operator?.id ?? 'stranger', 'approval.rejected', approval?.ref_id ?? null, {
        reason,
        kind: approval?.kind,
      })
      return reply
    }
    // Not an operator identity: no effect and no answer. A press of a real button by someone
    // else is recorded; made-up data from a stranger leaves no trace at all.
    if (!operator) return approval ? reject('not_an_operator') : undefined
    if (approval?.kind !== 'setting' && this.mode() !== 'chat') {
      return reject('chat_approvals_off', r('approval.chatOff'))
    }
    if (!approval) return reject('unknown_approval', r('approval.unknown'))
    // One-time: a second press, or a replayed one, changes nothing.
    if (!this.store.useApproval(id, operator.id)) {
      return reject('used_or_expired', r('approval.used'))
    }
    return this.decide(approval.kind, approval.ref_id, answer === 'y', operator.id)
  }

  /** Decides by reference: the CLI on the conductor host, or a chat command by an operator. */
  decide(kind: ApprovalKind, refId: string, approve: boolean, operatorId: string): string {
    const handler = this.handlers.get(kind)
    if (!handler) throw new Error(r('approval.noHandler', { kind }))
    const answer = handler(refId, approve, operatorId)
    // Answered by its id rather than a button: its card stops waiting on the operator.
    this.store.closeApprovals(kind, refId, operatorId)
    return answer
  }
}
