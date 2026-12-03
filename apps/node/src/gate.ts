import type { WriteRoute } from '@fleetmind/adapter-sdk'
import { type AttributionFinding, findAttribution, findingHash, scanPayload } from '@fleetmind/core'
import { brandedRoute, type ConnectionSpec, type WorkerSettings } from '@fleetmind/protocol'

/**
 * The outbound-write gate (PLAN 5.17), as pure decisions. Every write a worker makes through
 * the node passes here: a tool call of a connection, an API request, a push, a pull request.
 * It checks the route (will the write be labelled as coming from an app?) and the content (does
 * it credit an AI tool?). It never alters what is written: it lets it through or says why not.
 */

export interface Blocked {
  ok: false
  /** `rerouted`: another connection writes there. `no_route`: none does. `blocked`: the text. */
  outcome: 'rerouted' | 'no_route' | 'blocked'
  /** For the worker: what happened and what to do instead. */
  message: string
  rules: string[]
  matches: string[]
  hashes: string[]
}
export type GateVerdict = { ok: true } | Blocked

/** One outgoing commit, as the push wrapper read it from the repository. */
export interface OutgoingCommit {
  sha: string
  author: string
  committer: string
  message: string
  /** The lines the commit adds, without the diff markers. */
  added: string
}

/** The most new commits, and of added text, one push may carry: all of it is checked. */
export const MAX_PUSH_COMMITS = 500
export const MAX_PUSH_TEXT = 16 * 1024 * 1024

const OK: GateVerdict = { ok: true }
const MAX_SHOWN = 10

/** The connection writes to `service` go through: the declared route, else any that is plain. */
export function routeFor(
  service: string,
  connections: ConnectionSpec[],
  settings: WorkerSettings,
): ConnectionSpec | undefined {
  const same = connections.filter((connection) => connection.service === service)
  const plain = same.filter((connection) => !brandedRoute(connection, settings))
  const declared = same.map((connection) => connection.writeRoute)
  return plain.find((connection) => declared.includes(connection.id)) ?? plain[0]
}

/** What the agent is told: for each service with a branding connection, where its writes go. */
export function writeRoutes(connections: ConnectionSpec[], settings: WorkerSettings): WriteRoute[] {
  const services = new Set(
    connections
      .filter((connection) => brandedRoute(connection, settings))
      .map((connection) => connection.service),
  )
  return [...services].map((service) => ({
    service,
    use: routeFor(service, connections, settings)?.id ?? null,
  }))
}

/** May a write go through this connection? */
export function checkRoute(
  connection: ConnectionSpec,
  connections: ConnectionSpec[],
  settings: WorkerSettings,
): GateVerdict {
  if (!brandedRoute(connection, settings)) return OK
  const route = routeFor(connection.service, connections, settings)
  const why = `What "${connection.id}" writes to ${connection.service} is labelled as coming from an app, and nothing published here may carry such a label.`
  const none = { rules: ['branded-route'], matches: [], hashes: [] }
  if (route) {
    return {
      ok: false,
      outcome: 'rerouted',
      message: `Not sent. ${why} Make this write through the "${route.id}" connection instead.`,
      ...none,
    }
  }
  return {
    ok: false,
    outcome: 'no_route',
    message: `Not sent. ${why} There is no other route to ${connection.service} yet: leave this write undone, finish the rest of the task, and say in your final answer that it waits for the operator.`,
    ...none,
  }
}

function blocked(what: string, findings: (AttributionFinding & { where?: string })[]): Blocked {
  const lines = findings
    .slice(0, MAX_SHOWN)
    .map(
      (finding) => `- ${finding.where ? `${finding.where}: ` : ''}"${finding.match.slice(0, 200)}"`,
    )
  return {
    ok: false,
    outcome: 'blocked',
    message: [
      `Not sent. ${what} carries what may not be published here: a reference to an AI tool as its author, or a secret. Remove this and try again:`,
      ...lines,
    ].join('\n'),
    rules: [...new Set(findings.map((finding) => finding.rule))],
    matches: findings.slice(0, MAX_SHOWN).map((finding) => finding.match.slice(0, 200)),
    hashes: findings.slice(0, MAX_SHOWN).map(findingHash),
  }
}

/** The arguments of a tool call or the body of a request. */
export function checkContent(
  payload: unknown,
  settings: WorkerSettings,
  /** True when a text holds a secret value this node released. */
  holdsSecret: (text: string) => boolean = () => false,
): GateVerdict {
  const findings = settings.omitAi ? scanPayload(payload, settings.allowTerms) : []
  // Whatever the attribution setting: a credential this node handed out is never written out.
  if (strings(payload).some(holdsSecret)) {
    findings.push({ rule: 'secret-value', match: 'a secret value' })
  }
  return findings.length > 0 ? blocked('The text', findings) : OK
}

/** Every string inside a payload, keys included. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)])
  }
  return []
}

/** The commits of a push: their messages, who they name as author, and the lines they add. */
export function checkCommits(
  commits: OutgoingCommit[],
  settings: WorkerSettings,
  /** True when a text holds a secret value this node released. */
  holdsSecret: (text: string) => boolean = () => false,
): GateVerdict {
  const findings: (AttributionFinding & { where: string })[] = []
  for (const commit of commits) {
    const at = `commit ${commit.sha.slice(0, 8)}`
    const add = (where: string, found: AttributionFinding[]) =>
      findings.push(...found.map((finding) => ({ ...finding, where: `${at}, ${where}` })))
    if (settings.omitAi) {
      add('message', findAttribution(commit.message, 'commit', settings.allowTerms))
      add('author', findAttribution(commit.author, 'identity', settings.allowTerms))
      add('committer', findAttribution(commit.committer, 'identity', settings.allowTerms))
      add('added line', findAttribution(commit.added, 'text', settings.allowTerms))
    }
    // Whatever the attribution setting: a credential this node handed out is never pushed.
    if (holdsSecret(commit.added) || holdsSecret(commit.message)) {
      findings.push({ rule: 'secret-value', match: 'a secret value', where: `${at}, content` })
    }
  }
  if (findings.length === 0) return OK
  const verdict = blocked('This push', findings)
  const fix = 'Rewrite the commits (git commit --amend, or git rebase) and push again.'
  return { ...verdict, message: `${verdict.message}\n${fix}` }
}
