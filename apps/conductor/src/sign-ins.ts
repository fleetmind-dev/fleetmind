import { type NodeFrameOf, policyAllowsAccount } from '@fleetmind/protocol'
import type { Accounts } from './accounts.js'
import { HttpError } from './http.js'
import type { Hub } from './hub.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { SignInRow, Store } from './store.js'

/** How long a device link and code are shown; the node ends the flow at the same time. */
const SIGN_IN_TTL_MS = 15 * 60_000

export type SignInState = SignInRow['sign_in_state'] | 'not_allowed'

/**
 * Per-node sign-in of provider accounts (PLAN 5.16, Accounts). For a node-login account the
 * node runs the provider's own sign-in in the account's isolated profile; the conductor only
 * records how it went and the device link and code the operator needs. The credential never
 * leaves the node.
 */
export class SignIns {
  /** Tells the operator in the chat: the link to open, then how the sign-in ended. */
  tell: (text: string, dedupeId: string) => void = () => {}

  constructor(
    private readonly store: Store,
    private readonly hub: Hub,
    private readonly policies: Policies,
    private readonly accounts: Accounts,
  ) {
    hub.on('frame', (nodeId, frame) => {
      if (frame.t === 'login.status') this.onStatus(nodeId, frame)
    })
  }

  private allowed(nodeId: string, accountId: string): boolean {
    const account = this.accounts.get(accountId)
    if (!account?.nodeIds.includes(nodeId)) return false
    return policyAllowsAccount(this.policies.active(nodeId)?.policy ?? null, accountId).ok
  }

  /** Before a sign-in, the state the row falls back to when one fails or runs out. */
  private settled(row: SignInRow | undefined): SignInRow['sign_in_state'] {
    if (!row) return 'not_signed_in'
    if (row.logged_in) return 'signed_in'
    return row.last_login_at ? 'expired' : 'not_signed_in'
  }

  /** The Accounts screen: every account, and per node whether it may run there and is signed in. */
  matrix() {
    const nodes = this.store.nodes().filter((node) => node.status === 'active')
    const now = this.store.now()
    return {
      accounts: this.accounts.list().map((account) => ({
        account: account.id,
        provider: account.provider,
        credentialMode: account.credentialMode,
        health: account.health,
        nodes: nodes.map((node) => {
          const allowed = this.allowed(node.id, account.id)
          const row = this.store.signIn(node.id, account.id)
          const pending = row?.sign_in_state === 'pending' && (row.sign_in_until ?? 0) > now
          // A delivered credential (vault-token, apiKey) needs no sign-in on the node.
          const state: SignInState | null = !allowed
            ? 'not_allowed'
            : account.credentialMode !== 'node-login'
              ? null
              : pending
                ? 'pending'
                : this.settled(row)
          return {
            node: node.label,
            online: this.hub.isOnline(node.id),
            state,
            lastSignIn: row?.last_login_at ?? null,
            checkedAt: row?.sign_in_checked_at ?? null,
            ...(pending
              ? {
                  link: row?.sign_in_link ?? null,
                  code: row?.sign_in_code ?? null,
                  until: row?.sign_in_until,
                }
              : {}),
          }
        }),
      })),
    }
  }

  /** Starts a sign-in on a node. Returns at once; the node reports the link and the outcome. */
  start(
    label: string,
    accountId: string,
    actor: string,
  ): { state: 'pending'; node: string; account: string } {
    const node = this.store.nodeByLabel(label)
    if (!node) throw new HttpError(404, `there is no node named ${label}`)
    const account = this.accounts.get(accountId)
    if (!account) throw new HttpError(404, `there is no account named ${accountId}`)
    if (account.credentialMode !== 'node-login') {
      throw new HttpError(
        409,
        `${accountId} uses a stored credential; it is not signed in on a node`,
      )
    }
    if (!this.allowed(node.id, accountId)) {
      throw new HttpError(
        409,
        `${accountId} is not allowed on ${label}; allow it with a policy change first`,
      )
    }
    if (!this.hub.isOnline(node.id)) throw new HttpError(409, `${label} is offline`)
    const row = this.store.signIn(node.id, accountId)
    if (row?.sign_in_state === 'pending' && (row.sign_in_until ?? 0) > this.store.now()) {
      throw new HttpError(409, `a sign-in for ${accountId} on ${label} is already running`)
    }
    this.store.setSignIn(node.id, accountId, {
      state: 'pending',
      until: this.store.now() + SIGN_IN_TTL_MS,
    })
    this.store.audit(actor, 'account.sign_in', accountId, { node: label })
    void this.hub
      .instruct(node.id, { op: 'account.login', accountId, adapter: account.provider })
      .then((result) => {
        if (result.ok) return
        this.store.setSignIn(node.id, accountId, {
          state: this.settled(this.store.signIn(node.id, accountId)),
        })
        this.store.audit('conductor', 'account.sign_in_failed', accountId, {
          node: label,
          reason: result.message,
        })
      })
    return { state: 'pending', node: label, account: accountId }
  }

  /** Sign-ins that already got their code: one code per sign-in (PLAN 5.24). */
  private readonly coded = new Set<string>()

  /**
   * The code the provider showed the operator after authorizing, sent to the node whose
   * sign-in waits for it. Only that node, only while it waits, only once.
   */
  async submitCode(label: string, accountId: string, code: string, actor: string) {
    const node = this.store.nodeByLabel(label)
    if (!node) throw new HttpError(404, `there is no node named ${label}`)
    const row = this.store.signIn(node.id, accountId)
    const key = `${node.id}:${accountId}:${row?.sign_in_until ?? 0}`
    if (row?.sign_in_state !== 'pending' || (row.sign_in_until ?? 0) <= this.store.now()) {
      throw new HttpError(409, `no sign-in of ${accountId} on ${label} is waiting for a code`)
    }
    if (this.coded.has(key)) {
      this.store.audit(actor, 'account.sign_in_code_refused', accountId, { node: label })
      throw new HttpError(409, `a code was already sent for this sign-in; start a new one`)
    }
    this.coded.add(key)
    const result = await this.hub.instruct(node.id, {
      op: 'account.loginCode',
      accountId,
      code: code.trim(),
    })
    this.store.audit(actor, 'account.sign_in_code', accountId, { node: label, ok: result.ok })
    if (!result.ok) {
      // The node never took the code (offline, timed out, refused): the operator may send it again.
      // A second code the node did take is still refused there.
      this.coded.delete(key)
      throw new HttpError(409, result.message)
    }
    return { state: 'pending' as const, node: label, account: accountId }
  }

  private onStatus(nodeId: string, frame: NodeFrameOf<'login.status'>): void {
    const { accountId } = frame
    const row = this.store.signIn(nodeId, accountId)
    // Only a sign-in the conductor started is followed.
    if (row?.sign_in_state !== 'pending') return
    const node = this.store.node(nodeId)?.label ?? nodeId
    const told = `sign-in:${nodeId}:${accountId}:${row.sign_in_until ?? 0}`
    if (frame.state === 'pending') {
      if (frame.link && frame.link !== row.sign_in_link) {
        const code = frame.code ? r('signIn.code', { code: frame.code }) : ''
        this.tell(
          r('signIn.link', { account: accountId, node, link: frame.link, code }),
          `${told}:link`,
        )
      }
      this.store.setSignIn(nodeId, accountId, {
        state: 'pending',
        link: frame.link ?? null,
        code: frame.code ?? null,
        until: row.sign_in_until,
      })
      return
    }
    if (frame.state === 'signed_in') {
      this.store.setProfileHealth(nodeId, accountId, true)
      this.store.audit('conductor', 'account.signed_in', accountId, { node: nodeId })
      this.tell(r('signIn.done', { account: accountId, node }), `${told}:done`)
      return
    }
    this.store.setSignIn(nodeId, accountId, { state: this.settled(row) })
    this.store.audit('conductor', 'account.sign_in_failed', accountId, {
      node: nodeId,
      reason: frame.detail,
    })
    this.tell(
      r('signIn.failed', { account: accountId, node, reason: frame.detail ?? 'no reason given' }),
      `${told}:failed`,
    )
  }
}
