import type { Conductor } from '../conductor.js'
import type { Html, ShellState } from './html.js'
import { usageNav } from './usage.js'

/** What a page is rendered with: the conductor, the signed-in operator and the address asked for. */
export interface View {
  c: Conductor
  operatorId: string
  csrf: string
  url: URL
  /** The vault's secret names, for pickers; only the pages that pick one load them. */
  vault?: { names: string[]; writable: boolean }
}

/** A page: its path pattern and what it renders. Returns undefined for "not found". */
export interface PageRoute {
  path: RegExp
  render: (view: View, match: RegExpExecArray) => Html | undefined
}

export function shellState(view: View): ShellState {
  const { store, hub } = view.c
  const nodes = store.nodes().filter((node) => node.status === 'active')
  return {
    waiting: waitingCount(view.c),
    nodesOnline: nodes.filter((node) => hub.isOnline(node.id)).length,
    nodesTotal: nodes.length,
    csrf: view.csrf,
    theme: store.theme(view.operatorId),
    usage: usageNav(view),
  }
}

/** Access requests, policy proposals and sensitive settings that wait for the operator. */
export function waitingCount(c: Conductor): number {
  return c.store.accessRequests('pending').length + c.store.proposals().length
}
