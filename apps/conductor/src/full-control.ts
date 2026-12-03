import { NodePolicy, tierWithin } from '@fleetmind/protocol'
import { type PolicyEngine, policyRisks } from './engine.js'
import type { Hub, NodeResult } from './hub.js'
import { type Policies, policyTemplate } from './policies.js'
import type { Store } from './store.js'

/**
 * Full control (PLAN 5.26). A node installed with `--full-control` says so in its metrics; the
 * conductor then proposes the `full-control` policy once, and only the operator's approval in
 * the chat applies it. Turning it off is the operator narrowing a policy: it applies at once,
 * and the node removes its sudoers drop-in.
 */
export class FullControl {
  constructor(
    private readonly store: Store,
    private readonly hub: Hub,
    private readonly engine: PolicyEngine,
    private readonly policies: Policies,
  ) {
    hub.on('frame', (nodeId, frame) => {
      if (frame.t === 'metrics') this.seen(nodeId, frame.fullControl === true, frame.adapters)
    })
  }

  private key = (nodeId: string) => `full-control:${nodeId}`
  /** Nodes with a removal instruction in flight, so each metrics frame does not send another. */
  private readonly removing = new Set<string>()

  /**
   * The kv entry per node: empty (nothing asked), `proposed:<proposal id>` (waiting on the
   * operator) or `off` (refused or turned off: the node must drop its elevation, and is told
   * again on every report until it has).
   */
  private seen(nodeId: string, wanted: boolean, adapters: string[]): void {
    const asked = this.store.kvGet(this.key(nodeId)) ?? ''
    if (!wanted) {
      if (asked) this.store.kvSet(this.key(nodeId), '')
      return
    }
    if (asked.startsWith('proposed:')) {
      const state = this.store.proposal(asked.slice('proposed:'.length))?.state
      const node = this.store.node(nodeId)
      if (state === 'denied') {
        // The operator said no: the drop-in the installer wrote must not outlive the answer.
        this.store.kvSet(this.key(nodeId), 'off')
        this.store.audit('conductor', 'node.full_control_refused', nodeId, {
          node: node?.label ?? nodeId,
        })
      } else if (
        state === 'approved' &&
        this.policies.active(nodeId)?.policy.master.permissionTierMax !== 'bypass'
      ) {
        // Narrowed by another route (a template, a policy edit): root without a password
        // must not outlive the policy that granted it (PLAN 5.26).
        this.store.kvSet(this.key(nodeId), 'off')
        this.store.audit('conductor', 'node.full_control_disabled', nodeId, {
          node: node?.label ?? nodeId,
          reason: 'policy narrowed',
        })
      } else return
    }
    if (this.store.kvGet(this.key(nodeId)) === 'off') {
      void this.removeOn(nodeId)
      return
    }
    if (asked) return
    const node = this.store.node(nodeId)
    if (!node) return
    const current = this.policies.active(nodeId)?.policy
    const template = policyTemplate('full-control', node.label, current?.allowedAccounts ?? [])
    // Every adapter the node has (PLAN 5.26), with the ones the policy already allowed.
    template.master.adapters = [
      ...new Set([...template.master.adapters, ...(current?.master.adapters ?? []), ...adapters]),
    ]
    // Ask once per time the installer turns it on; the operator answers in the chat.
    const proposal = this.engine.proposePolicy(
      node.label,
      template,
      'this machine was installed with --full-control',
      `node:${node.label}`,
    )
    this.store.kvSet(this.key(nodeId), `proposed:${proposal.id}`)
    this.store.audit(`node:${node.label}`, 'node.full_control_requested', nodeId, {
      proposal: proposal.id,
    })
  }

  private async removeOn(nodeId: string): Promise<NodeResult> {
    if (this.removing.has(nodeId)) {
      return { ok: false, code: 'busy', message: 'a removal is running' }
    }
    this.removing.add(nodeId)
    try {
      return await this.hub.instruct(nodeId, { op: 'node.fullControlOff' })
    } finally {
      this.removing.delete(nodeId)
    }
  }

  /** Back to a normal policy, and the drop-in removed on the node. */
  async off(label: string, actor: string): Promise<string> {
    const node = this.store.nodeByLabel(label)
    if (!node) throw new Error(`there is no node named ${label}`)
    const current = this.policies.active(node.id)?.policy ?? NodePolicy.parse({ node: label })
    const normal = policyTemplate('personal', label, current.allowedAccounts)
    normal.master.adapters = current.master.adapters
    // Off only ever narrows: where the normal policy would allow something the current one does
    // not (full control was never approved, or was narrowed since), only its elevation goes.
    const next =
      policyRisks(current, normal, []).length === 0
        ? normal
        : NodePolicy.parse({
            ...current,
            master: {
              ...current.master,
              permissionTierMax: tierWithin(current.master.permissionTierMax, 'edit')
                ? current.master.permissionTierMax
                : 'edit',
              fsRoots: current.master.fsRoots.filter((root) => root !== '/'),
            },
          })
    this.engine.setPolicy(node.id, next, actor)
    // Kept until the node reports full control gone, so an offline node is told when it is back.
    this.store.kvSet(this.key(node.id), 'off')
    const result = await this.removeOn(node.id)
    this.store.audit(actor, 'node.full_control_disabled', node.id, {
      removed: result.ok ? ((result.data as { sudoers?: string })?.sudoers ?? null) : null,
      nodeAnswered: result.ok,
    })
    return result.ok
      ? `Full control is off on ${label}: a normal policy applies and the node removed its elevation.`
      : `${label} now has a normal policy; the node removes its elevation as soon as it is back (${result.message}).`
  }
}
