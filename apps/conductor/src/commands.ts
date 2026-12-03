import { readFileSync } from 'node:fs'
import { newId } from '@fleetmind/core'
import { Label, NodePolicy, Scope, Tier } from '@fleetmind/protocol'
import { z } from 'zod'
import { artifactCommands } from './artifacts.js'
import type { Conductor } from './conductor.js'
import { contextCommands } from './context.js'
import { policyRisks } from './engine.js'
import { type PolicyTemplate, policyTemplate } from './policies.js'
import { r } from './replies.js'
import { FileSecrets } from './secrets.js'
import { SETTINGS, type SettingScope, show } from './settings.js'

export interface CommandContext {
  /** `chat`: an operator in a chat. `cli`: the conductor CLI on its own host. */
  via: 'chat' | 'cli'
  /** Operator id, or `cli`. This is what the audit log shows. */
  actor: string
  surface?: string
  chatRef?: string
  /** The stored chat message that carried the command. */
  messageId?: string
}

type Handler = (
  args: string[],
  flags: Record<string, string>,
  ctx: CommandContext,
) => string | Promise<string>

const HELP = r('command.help')

/** Splits a command line into words; single and double quotes keep spaces together. */
export function words(line: string): string[] {
  const out: string[] = []
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  for (const match of line.matchAll(pattern)) {
    out.push(match[1]?.replace(/\\(.)/g, '$1') ?? match[2] ?? match[3] ?? '')
  }
  return out
}

/** `node_full_control` is `node full-control`: a chat command holds no space and no hyphen. */
const commandWords = (first: string): [string, string | undefined] => {
  const at = first.indexOf('_')
  return at < 0 ? [first, undefined] : [first.slice(0, at), first.slice(at + 1).replace(/_/g, '-')]
}

/** `KEY=value` split at the first `=` only: a value may hold one (a URL query, base64). */
const keyValue = (pair: string) => pair.split(/=(.*)/s, 2) as [string, string]

const time = (ms: number | null | undefined): string =>
  ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '-'

/**
 * The deterministic command layer (PLAN 5.1): exact control for the operator, in chat or on
 * the conductor host, and the way to run the fleet when the master is down. It never goes
 * through the master. A policy change typed in chat still becomes a proposal with its risks
 * and an approval; on the host it applies at once, because the host is the operator.
 */
export class Commands {
  private readonly handlers: Record<string, Handler>

  constructor(private readonly c: Conductor) {
    this.handlers = this.build()
  }

  /** True for a command whose text must not be stored as written (it carries a credential). */
  isSensitive(line: string): boolean {
    // Parsed as `run` parses it, so every spelling that runs is caught (`/account@Bot token`).
    const tokens = words(line.trim().replace(/^\//, ''))
    const first = (tokens.shift() ?? '').replace(/@\S+$/, '').toLowerCase()
    const [head, sub = tokens[0]] = commandWords(first)
    const command = `${head} ${(sub ?? '').toLowerCase()}`
    return ['account token', 'account rotate', 'account code', 'secret set'].includes(command)
  }

  /**
   * The line with its credential removed, for the stored copy of a chat message: the command,
   * the name it applies to, and nothing after that.
   */
  redacted(line: string): string {
    const tokens = words(line.trim().replace(/^\//, ''))
    const first = (tokens.shift() ?? '').replace(/@\S+$/, '')
    const [head, sub] = commandWords(first)
    const command = [head, sub ?? tokens.shift() ?? '']
    return `/${command.join(' ')} ${tokens[0] ?? ''} [removed]`
  }

  async run(line: string, ctx: CommandContext): Promise<string> {
    const tokens = words(line.trim().replace(/^\//, ''))
    // Chat commands cannot hold a space: `/node_add x` is `node add x`. A bot suffix is dropped.
    const first = (tokens.shift() ?? '').replace(/@\S+$/, '').toLowerCase()
    const [head, sub] = commandWords(first)
    if (sub) tokens.unshift(sub)
    const two = `${head} ${(tokens[0] ?? '').toLowerCase()}`
    const name = this.handlers[two] ? two : (head ?? '')
    const handler = this.handlers[name]
    // Telegram's Start button (or a pairing link opened again) from a paired chat.
    if (head === 'start' && ctx.via === 'chat') return HELP
    if (!handler) return r('command.unknown', { head })
    // While the master moves, a change made here would stay behind in a store about to go.
    if (this.c.moves.frozen && name !== 'transfer') return r('move.frozen')
    const rest = name === two ? tokens.slice(1) : tokens
    const flags: Record<string, string> = {}
    const args: string[] = []
    for (let index = 0; index < rest.length; index++) {
      const word = rest[index] as string
      // `run` and `loop add` take free text: once it has started, nothing in it is a flag.
      if (word.startsWith('--') && !(FREE_TEXT.has(name) && args.length > 0)) {
        const next = rest[index + 1]
        const value = next !== undefined && !next.startsWith('--') && !BOOLEAN_FLAGS.has(word)
        flags[word.slice(2)] = value ? (rest[++index] as string) : 'true'
      } else {
        args.push(word)
      }
    }
    // `--help` never runs the command: `backup init --help` would replace the recovery key.
    if (flags.help !== undefined) {
      const lines = HELP.split('\n').filter((line) => line.startsWith(head ?? ''))
      return lines.length > 0 ? lines.join('\n') : HELP
    }
    try {
      return await handler(args, flags, ctx)
    } catch (error) {
      // A schema refusal reads as a short list of fields, not as raw JSON.
      const message =
        error instanceof z.ZodError
          ? z.prettifyError(error)
          : error instanceof Error
            ? error.message
            : String(error)
      return r('command.error', { message })
    }
  }

  private node(label: string | undefined) {
    const node = label ? this.c.store.nodeByLabel(label) : undefined
    if (!node) throw new Error(r('command.noSuchNode', { label: label ?? '(missing)' }))
    return node
  }

  /** Applies on the host; in chat it becomes a proposal the operator approves. */
  private changePolicy(label: string, after: unknown, ctx: CommandContext): string {
    const node = this.node(label)
    const next = NodePolicy.parse(after)
    if (ctx.via === 'cli') {
      const before = this.c.policies.active(node.id)?.policy ?? NodePolicy.parse({ node: label })
      const risks = policyRisks(before, next, this.c.accounts.list())
      this.c.engine.setPolicy(node.id, next, ctx.actor)
      const allows =
        risks.length > 0
          ? r('command.policyAllows', { list: risks.map((risk) => `- ${risk}`).join('\n') })
          : ''
      return r('command.policyUpdated', { label, allows }).trim()
    }
    const proposal = this.c.engine.proposePolicy(
      label,
      next,
      r('command.askedByOperator'),
      ctx.actor,
    )
    return this.waiting(proposal.id)
  }

  private arg(args: string[]): string {
    if (!args[0]) throw new Error(r('command.nameProject'))
    return args[0]
  }

  /** A pin only narrows what the node policies allow, so it applies at once, in chat too. */
  private pin(args: string[], flags: Record<string, string>, ctx: CommandContext, on: boolean) {
    const name = this.arg(args)
    const kind = flags.node ? 'node' : flags.account ? 'account' : undefined
    if (!kind || (flags.node && flags.account)) {
      throw new Error(r('command.usagePin', { verb: on ? 'pin' : 'unpin' }))
    }
    return this.c.projects.pin(name, kind, flags[kind] as string, on, ctx.actor)
  }

  private waiting(id: string): string {
    return this.c.settings.get('approvals.mode') === 'chat'
      ? r('command.proposalCreatedChat', { id })
      : r('command.proposalCreatedHost', { id })
  }

  private build(): Record<string, Handler> {
    const { c } = this
    const { store } = c
    const threadOrWorker = (ref: string | undefined) => {
      if (!ref) throw new Error(r('command.nameThreadOrWorker'))
      const thread = c.threads.find(ref)
      const worker = thread ? undefined : store.worker(ref)
      if (!thread && !worker) throw new Error(r('command.noThreadOrWorker', { ref }))
      return { thread, worker }
    }

    return {
      help: () => HELP,

      status: () => {
        const master = store.master()
        const account = c.master.account || r('command.notConfigured')
        // The master process may be up while its account cannot power it (pinned, revoked).
        let unusable: string | undefined
        try {
          if (c.master.account) c.vault.masterCredential(c.master.account)
        } catch (error) {
          unusable = (error as Error).message
        }
        return [
          unusable
            ? r('command.statusMasterUnusable', { reason: unusable })
            : r('command.statusMaster', {
                state: master.state,
                account,
                restarts: master.restarts,
              }),
          r('command.statusNodes', { online: c.hub.online().length, total: store.nodes().length }),
          r('command.statusWorkers', { n: store.activeWorkers().length }),
          r('command.statusThreads', {
            n: store.threads(['open', 'running', 'waiting_owner']).length,
          }),
          r('command.statusLoops', { n: store.loops(['running', 'backoff', 'idle']).length }),
          r('command.statusApprovals', { mode: c.settings.get('approvals.mode') }),
        ].join('\n')
      },

      pair: (_args, _flags, ctx) => {
        if (ctx.via !== 'cli') throw new Error(r('command.pairHostOnly'))
        return r('command.pairCode', { code: c.chat.createPairingCode() })
      },

      web: (_args, _flags, ctx) => {
        // On the host the link signs in as the operator, created now on a web-only install.
        const operator =
          ctx.via === 'cli'
            ? c.chat.hostOperator(() => c.webChats.open({ kind: 'master' }, ctx.actor).id)
            : ctx.actor
        const link = c.web.loginLink(operator)
        return r('command.webLink', { link, minutes: c.web.linkMinutes })
      },

      projects: () =>
        c.projects
          .list()
          .map((p) => {
            const pins = [
              p.nodes.length
                ? r('command.pinsNodes', { list: p.nodes.join(',') })
                : r('command.pinsAnyNode'),
              p.accounts.length
                ? r('command.pinsAccounts', { list: p.accounts.join(',') })
                : r('command.pinsAnyAccount'),
            ]
            return r('command.projectRow', {
              project: p.project,
              archived: p.archived ? r('command.archivedTag') : '',
              pins: pins.join(', '),
              repo: p.repoUrl ? r('command.repoSuffix', { url: p.repoUrl }) : '',
            })
          })
          .join('\n') || r('command.noProjects'),

      'project new': (args, flags, ctx) => {
        const [name] = args
        if (!name) throw new Error(r('command.usageProjectNew'))
        c.projects.create(name, { repoUrl: flags.repo, classification: flags.class }, ctx.actor)
        return r('command.projectCreated', { name })
      },

      'project pin': (args, flags, ctx) => this.pin(args, flags, ctx, true),
      'project unpin': (args, flags, ctx) => this.pin(args, flags, ctx, false),
      'project archive': (args, _flags, ctx) => c.projects.archive(this.arg(args), true, ctx.actor),
      'project restore': (args, _flags, ctx) =>
        c.projects.archive(this.arg(args), false, ctx.actor),

      'web logout': (_args, _flags, ctx) =>
        r('command.webLoggedOut', { n: c.web.logout(ctx.actor) }),

      nodes: () => {
        const lines = store.nodes().map((node) => {
          const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
          const policy = c.policies.active(node.id)?.policy
          const online = c.hub.isOnline(node.id)
            ? r('command.nodeOnline')
            : r('command.nodeOffline', { since: time(node.last_seen) })
          const state =
            node.paused_at === null ? online : r('command.nodePaused', { state: online })
          const memory = metrics.freeMemMB
            ? r('command.memoryFree', { mb: Math.round(metrics.freeMemMB) })
            : r('command.noMetrics')
          const accounts = policy?.allowedAccounts.join(', ') || r('command.noAccountsAllowed')
          const max = policy ? c.settings.get('limits.maxWorkers', { nodeId: node.id }) : 0
          return r('command.nodeRow', {
            label: node.label,
            state,
            memory,
            load: metrics.load1 ?? '-',
            workers: store.activeWorkers({ nodeId: node.id }).length,
            max,
            sandbox: metrics.sandbox ?? '-',
            accounts,
          })
        })
        return lines.join('\n') || r('command.noNodes')
      },

      'node add': ([label], _flags, ctx) => {
        if (!label) throw new Error(r('command.giveNodeLabel'))
        const code = c.enrolment.createCode(label, ctx.actor)
        return [
          r('command.nodeEnrol', { label }),
          r('command.nodeInstall', { url: c.url, code }),
          r('command.nodeStartsDenyAll'),
        ].join('\n')
      },

      'node remove': ([label], _flags, ctx) => {
        c.removeNode(this.node(label).id, ctx.actor)
        return r('command.nodeRemoved', { label })
      },

      'node rotate': async ([label], _flags, ctx) => {
        await c.rotateNodeKey(this.node(label).id, ctx.actor)
        return r('command.nodeRotated', { label })
      },

      'node pause': ([label, how, to, ...extra], _flags, ctx) => {
        const valid = how === undefined || how === 'now' || how === 'move'
        if (!valid || extra.length > 0 || (to !== undefined && how !== 'move'))
          throw new Error(r('command.nodePauseUsage'))
        return c.workers.pauseNode(
          this.node(label).label,
          how ?? 'finish',
          ctx.actor,
          undefined,
          to,
        )
      },

      'node full-control': ([label, what], _flags, ctx) => {
        if (what !== 'off') throw new Error(r('command.fullControlUsage'))
        return c.fullControl.off(this.node(label).label, ctx.actor)
      },

      'node ready': ([label, what, ...extra], _flags, ctx) => {
        if ((what !== undefined && what !== 'fix') || extra.length > 0) {
          throw new Error(r('command.nodeReadyUsage'))
        }
        return c.readiness.check(this.node(label).label, what === 'fix', ctx.actor)
      },

      'node resume': ([label], _flags, ctx) =>
        c.workers.resumeNode(this.node(label).label, ctx.actor),

      transfer: async ([label], flags, ctx) => {
        if (ctx.via !== 'cli') throw new Error(r('command.transferHostOnly'))
        if (label === 'status') return c.moves.status()
        if (label === 'cancel') return c.moves.cancel(ctx.actor)
        if (!label || !flags.url) {
          throw new Error(r('command.transferUsage'))
        }
        return c.moves.start(this.node(label).label, flags.url, flags.listen, ctx.actor)
      },

      backup: async ([what], flags, ctx) => {
        const { backups } = c
        if (what === 'init') {
          // The key is shown once, where only the host's user sees it, and kept nowhere.
          if (ctx.via !== 'cli') throw new Error(r('command.backupHostOnly'))
          return r('command.backupKey', { key: backups.initRecoveryKey(ctx.actor) })
        }
        if (what === 'now') {
          const done = await backups.run(ctx.actor)
          return r('command.backupDone', {
            archive: done.archive,
            kb: Math.ceil(done.bytes / 1024),
          })
        }
        if (what === 'test') {
          if (ctx.via !== 'cli') throw new Error(r('command.backupHostOnly'))
          if (!flags['key-file']) throw new Error(r('command.backupTestUsage'))
          const key = readFileSync(flags['key-file'], 'utf8')
          const tested = await backups.test(ctx.actor, key)
          return r('command.backupTested', { archive: tested.archive })
        }
        if (what && what !== 'status') throw new Error(r('command.backupUsage'))
        const status = backups.status()
        return r('command.backupStatus', {
          target: status.target ?? 'none',
          key: status.recoveryKey ? 'set' : 'not set (run: fleetmind backup init)',
          schedule: status.schedule,
          last: status.lastSuccess ? time(status.lastSuccess.started_at) : 'never',
          state: status.lastRun?.state ?? 'none',
        })
      },

      'node prefer': ([label, value]) => {
        const preference = Number(value)
        if (!(preference >= 0 && preference <= 1)) throw new Error(r('command.preferenceRange'))
        store.setNodePlacement(this.node(label).id, preference)
        return r('command.nodePreference', { label, preference })
      },

      accounts: () =>
        c.accounts
          .list()
          .map((account) => {
            const nodes = account.nodeIds.map((id) => store.node(id)?.label).join(', ') || 'none'
            const credential =
              account.credentialMode === 'node-login'
                ? r('command.accountLogsInOnNode')
                : c.vault.hasCredential(account.id)
                  ? r('command.accountTokenStored', { expires: time(account.expiresAt) })
                  : r('command.accountNoToken')
            return r('command.accountRow', {
              id: account.id,
              provider: account.provider,
              mode: account.credentialMode,
              pinned: account.pinned ? r('command.accountPinned') : '',
              health: account.health,
              nodes,
              credential,
            })
          })
          .join('\n') || r('command.noAccounts'),

      'account add': ([id], flags, ctx) => {
        const account = c.accounts.add(
          {
            id: id ?? '',
            provider: flags.provider,
            kind: flags.mode === 'apiKey' ? 'apiKey' : 'subscription',
            credentialMode: flags.mode as 'node-login' | undefined,
            pinned: flags.pinned === 'true',
            maxConcurrent: flags.max ? Number(flags.max) : undefined,
            allowedNodes: flags.nodes ? flags.nodes.split(',') : [],
            caps: {
              ...(flags.class ? { classification: flags.class } : {}),
              ...(flags.home || flags.stay
                ? { artifacts: { home: flags.home, leaveHome: flags.stay !== 'true' } }
                : {}),
            },
          },
          ctx.actor,
        )
        const next =
          account.credentialMode === 'node-login'
            ? r('command.accountNextNodeLogin', { id: account.id })
            : r('command.accountNextToken', { id: account.id })
        return r('command.accountAdded', { id: account.id, next })
      },

      'account token': async ([id, token], _flags, ctx) => {
        if (!id || !token) throw new Error(r('command.usageAccountToken'))
        await c.rotateCredential(id, token, ctx.actor)
        return r('command.tokenStored', { id })
      },
      'account rotate': async ([id, token], _flags, ctx) => {
        if (!id || !token) throw new Error(r('command.usageAccountRotate'))
        await c.rotateCredential(id, token, ctx.actor)
        return r('command.tokenRotated', { id })
      },

      'account usage': ([id]) => {
        const rows = c.accounts.list().filter((account) => !id || account.id === id)
        return (
          rows
            .map((account) => {
              const windows = c.accounts.usage(account.id)
              const parts = windows.map((w) =>
                r('command.usageWindow', {
                  window: w.window,
                  used: w.usedPercent === null ? 'unknown' : `${w.usedPercent}%`,
                  reset: w.resetAt ? time(w.resetAt) : 'unknown',
                }),
              )
              return `${account.id}: ${parts.join(', ') || r('command.usageUnknown')}`
            })
            .join('\n') || r('command.usageUnknown')
        )
      },

      'account login': ([id], flags, ctx) => {
        if (!flags.node) throw new Error(r('command.accountLoginUsage'))
        c.signIns.start(flags.node, id ?? '', ctx.actor)
        return r('command.accountLoginStarted', { id, node: flags.node })
      },

      'account code': async ([id, code], flags, ctx) => {
        if (!flags.node || !code) throw new Error(r('command.accountLoginUsage'))
        await c.signIns.submitCode(flags.node, id ?? '', code, ctx.actor)
        return r('command.accountCodeSent', { id, node: flags.node })
      },

      'account revoke': async ([id], _flags, ctx) => {
        await c.revokeCredential(id ?? '', ctx.actor)
        return r('command.credentialRevoked', { id })
      },

      'account nodes': ([id, list], flags, ctx) => {
        const account = c.accounts.get(id ?? '')
        if (!account) throw new Error(r('command.noAccountNamed', { id }))
        const allowedNodes = (list ?? '').split(',').filter(Boolean)
        const pinned = flags.pin === 'true' ? true : flags.unpin === 'true' ? false : account.pinned
        if (ctx.via === 'cli') {
          c.engine.setBinding(account.id, allowedNodes, pinned, ctx.actor)
          return r('command.accountNodesSet', { id, nodes: allowedNodes.join(', ') || 'no node' })
        }
        const change = { allowedNodes, pinned }
        return this.waiting(
          c.engine.proposeAccount(account.id, change, r('command.askedByOperator'), ctx.actor).id,
        )
      },

      policy: ([label, action, ...rest], _flags, ctx) => {
        const node = this.node(label)
        const current = c.policies.active(node.id)?.policy ?? NodePolicy.parse({ node: node.label })
        if (!action) {
          const version = c.policies.active(node.id)?.version ?? 0
          return r('command.policyShow', {
            node: node.label,
            version,
            policy: JSON.stringify(current, null, 2),
          })
        }
        if (action === 'template') {
          const [name, ...accounts] = rest
          if (!['deny-all', 'personal', 'single-account', 'full-control'].includes(name ?? '')) {
            throw new Error(r('command.templates'))
          }
          return this.changePolicy(
            node.label,
            policyTemplate(name as PolicyTemplate, node.label, accounts),
            ctx,
          )
        }
        if (action === 'allow' || action === 'disallow') {
          const account = Label.parse(rest[0])
          const kept = current.allowedAccounts.filter((id) => id !== account)
          const allowedAccounts = action === 'allow' ? [...kept, account] : kept
          return this.changePolicy(node.label, { ...current, allowedAccounts }, ctx)
        }
        if (action === 'set') {
          const [path, ...json] = rest
          if (!path || json.length === 0) throw new Error(r('command.usagePolicySet'))
          let value: unknown
          try {
            value = JSON.parse(json.join(' '))
          } catch {
            value = json.join(' ')
          }
          const next = structuredClone(current) as Record<string, unknown>
          const keys = path.split('.')
          let target = next
          for (const key of keys.slice(0, -1)) target = target[key] as Record<string, unknown>
          if (typeof target !== 'object' || target === null)
            throw new Error(r('command.noSuchSetting', { path }))
          target[keys.at(-1) as string] = value
          return this.changePolicy(node.label, next, ctx)
        }
        throw new Error(r('command.usagePolicy'))
      },

      proposals: () =>
        store
          .proposals()
          .map((p) => {
            const diff = JSON.parse(p.diff_json) as { risks: string[] }
            const target =
              p.target_kind === 'node_policy' ? store.node(p.target_id)?.label : p.target_id
            return r('command.proposalRow', {
              id: p.id,
              kind: p.target_kind,
              target,
              by: p.proposed_by,
              at: time(p.created_at),
              reason: p.reason,
              risks: diff.risks.map((risk) => `  - ${risk}`).join('\n'),
            })
          })
          .join('\n') || r('command.noProposals'),

      requests: () =>
        store
          .accessRequests('pending')
          .map((req) =>
            r('command.requestRow', {
              id: req.id,
              kind: req.kind,
              name: req.name,
              worker: req.worker_id,
              by: req.requested_by,
              reason: req.reason,
            }),
          )
          .join('\n') || r('command.noRequests'),

      grants: () =>
        store
          .activeGrants()
          .map((g) =>
            r('command.grantRow', {
              id: g.id,
              kind: g.kind,
              name: g.name,
              worker: g.worker_id,
              until: time(g.expires_at),
            }),
          )
          .join('\n') || r('command.noGrants'),

      approve: ([id], _flags, ctx) => this.decide(id, true, ctx),
      deny: ([id], _flags, ctx) => this.decide(id, false, ctx),

      revoke: ([id], _flags, ctx) =>
        c.engine.revokeGrant(id ?? '', ctx.actor)
          ? r('command.grantRevoked', { id })
          : r('command.noActiveGrant', { id }),

      threads: () =>
        store
          .threads()
          .slice(0, 20)
          .map((t) => {
            const detail = t.note ?? t.result_summary ?? ''
            return r('command.threadRow', {
              tag: c.threads.tag(t),
              state: t.state,
              title: t.title,
              detail: detail ? ` (${detail.slice(0, 80)})` : '',
            })
          })
          .join('\n') || r('command.noThreads'),

      tasks: ([ref]) => {
        if (ref) {
          const task = c.scheduled.find(ref)
          if (!task) return r('scheduled.none', { ref })
          const view = c.scheduled.describe(task, true)
          const head = r('scheduled.row', {
            tag: view.task,
            state: view.state,
            title: view.title,
            detail: view.nextAttemptAt
              ? r('scheduled.next', { at: time(task.next_attempt_at) })
              : (view.thread ?? ''),
          })
          const lines = store.scheduledAttempts(task.id).map((attempt) =>
            r('scheduled.attemptRow', {
              n: attempt.n,
              at: time(attempt.at),
              node: attempt.node ?? '',
              outcome: attempt.outcome,
              reason: attempt.reason ? ` (${attempt.reason.slice(0, 200)})` : '',
            }),
          )
          const solved = task.solution ? [r('scheduled.solution', { solution: task.solution })] : []
          return [head, ...lines, ...solved].join('\n')
        }
        return (
          store
            .scheduledTasks()
            .slice(0, 20)
            .map((task) =>
              r('scheduled.row', {
                tag: c.scheduled.tag(task),
                state: task.state,
                title: task.title,
                detail: r('scheduled.rowDetail', {
                  attempts: task.attempts,
                  node: task.node ?? JSON.parse(task.capable_json).join('|'),
                  note: task.note ? `; ${task.note.slice(0, 120)}` : '',
                }),
              }),
            )
            .join('\n') || r('scheduled.noTasks')
        )
      },

      task: ([verb, ref], _flags, ctx) =>
        verb === 'cancel' && ref ? c.scheduled.cancel(ref, ctx.actor) : r('scheduled.usage'),

      workers: () =>
        store
          .activeWorkers()
          .map((w) => {
            const thread = store.threadOfWorker(w.id)
            const tag = thread ? r('command.threadWorkerTag', { tag: c.threads.tag(thread) }) : ''
            return r('command.workerRow', {
              id: w.id,
              tag,
              node: store.node(w.node_id)?.label,
              account: w.account_id,
              state: w.state,
              since: time(w.created_at),
              purpose: w.purpose,
            })
          })
          .join('\n') || r('command.noWorkers'),

      logs: ([ref, count]) => {
        const { thread, worker } = threadOrWorker(ref)
        const workers = thread ? store.threadWorkers(thread.id) : worker ? [worker] : []
        const lines = workers
          .flatMap((w) => store.events(w.id, { last: Number(count) || 20 }))
          .map((event) => {
            const payload = JSON.parse(event.payload_json) as Record<string, unknown>
            const body =
              payload.text ??
              payload.message ??
              payload.name ??
              payload.result ??
              payload.reason ??
              ''
            return r('command.logLine', {
              at: time(event.ts),
              type: event.type,
              body: String(body).slice(0, 300),
            })
          })
        return lines.join('\n') || r('command.nothingLogged')
      },

      stop: ([ref, how], _flags, ctx) => {
        const mode = how === 'now' ? 'kill' : 'graceful'
        if (ref && c.loops.find(ref)) return c.loops.stop(ref, mode, ctx.actor)
        const { thread, worker } = threadOrWorker(ref)
        if (thread) {
          return c.threads.stop(thread, mode, ctx.actor)
            ? r('command.threadStopped', { tag: c.threads.tag(thread) })
            : r('command.threadAlready', { tag: c.threads.tag(thread), state: thread.state })
        }
        return c.workers.stop(worker?.id ?? '', mode, ctx.actor)
          ? r('command.workerStopped')
          : r('command.workerNotRunning')
      },

      loops: () =>
        c.loops
          .status()
          .map((loop) => {
            const note = loop.note ? r('command.loopNote', { note: loop.note }) : ''
            const now = loop.running ? r('command.loopWorkingOn', { task: loop.running }) : ''
            const waiting = loop.waiting ? r('command.loopWaiting', { n: loop.waiting.length }) : ''
            return r('command.loopRow', {
              loop: loop.loop,
              state: loop.state,
              note,
              project: loop.project,
              queue: loop.queue,
              node: loop.node,
              account: loop.account,
              done: loop.done,
              failed: loop.failed,
              waiting,
              working: now,
            })
          })
          .join('\n') || r('command.noLoops'),

      'loops report': ([ref]) => {
        const loop = ref ? c.loops.find(ref) : undefined
        if (ref && !loop) throw new Error(r('command.noLoopNamed', { ref }))
        const reports = (loop ? [loop] : store.loops()).map((row) => c.loops.report(row, true))
        return reports.join('\n\n') || r('command.noLoopsShort')
      },

      'loop start': ([name], flags, ctx) => {
        const list = (value: string | undefined) =>
          (value ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        const [kind, ...rest] = (flags.queue ?? 'list').split(':')
        const source = rest.join(':')
        const queue =
          kind === 'issues'
            ? { kind, repo: source, labels: list(flags.label), priority: list(flags.priority) }
            : kind === 'checklist'
              ? { kind, path: source }
              : { kind }
        const [from, to] = (flags.hours ?? '').split('-')
        const loop = c.loops.start(
          {
            name: name ?? '',
            project: flags.project ?? name ?? '',
            queue,
            node: flags.node,
            account: flags.account,
            scope: {
              tier: flags.tier,
              fsRoots: list(flags.fs),
              network: list(flags.network),
              secrets: list(flags.secrets),
              tools: list(flags.tools),
            },
            budget: {
              ...(flags['per-day'] ? { tasksPerDay: Number(flags['per-day']) } : {}),
              ...(flags.hours ? { hours: { from, to } } : {}),
            },
            reportAt: flags.report,
          },
          // The operator's own command is the approval a loop may need.
          { actor: ctx.actor, operator: true },
        )
        const next = queue.kind === 'list' ? r('command.loopGiveWork', { name: loop.name }) : ''
        return r('command.loopStarted', {
          name: loop.name,
          queue: c.loops.status(loop.name)[0]?.queue,
          next,
        })
      },

      'loop add': ([ref, ...task], _flags, ctx) => {
        if (!ref || task.length === 0) throw new Error(r('command.usageLoopAdd'))
        return c.loops.add(ref, task.join(' '), ctx.actor)
      },

      pause: ([ref], _flags, ctx) => {
        if (!ref) throw new Error(r('command.usagePause'))
        return c.loops.pause(ref, ctx.actor)
      },

      resume: ([ref], _flags, ctx) => {
        if (!ref) throw new Error(r('command.usageResume'))
        return c.loops.resume(ref, { actor: ctx.actor, operator: true })
      },

      connections: () =>
        c.connections
          .list()
          .map((connection) => {
            const nodes = connection.nodeIds
              .map((id) => store.node(id)?.label)
              .sort()
              .join(', ')
            const route = connection.writeRoute
              ? r('command.connectionRoute', { route: connection.writeRoute })
              : ''
            const label = connection.classification
              ? r('command.connectionClass', { classification: connection.classification })
              : ''
            return r('command.connectionRow', {
              id: connection.id,
              kind: connection.config.kind,
              service: connection.service,
              label,
              brands: connection.brandsOutput,
              route,
              accounts: connection.accountIds.join(', ') || 'none',
              nodes: nodes || 'none',
            })
          })
          .join('\n') || r('command.noConnections'),

      'connection add': ([id], flags, ctx) => {
        const list = (value: string | undefined) =>
          (value ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        const pairs = (value: string | undefined) => Object.fromEntries(list(value).map(keyValue))
        const { kind } = flags
        if (!flags.service) throw new Error(r('command.connectionNeedsService'))
        const auth = { header: flags.header, scheme: flags.scheme }
        const tools = flags.tools === undefined ? {} : { tools: pairs(flags.tools) }
        const config =
          kind === 'mcp-stdio'
            ? {
                kind,
                command: words(flags.command ?? ''),
                env: pairs(flags.env),
                secretEnv: pairs(flags['secret-env']),
                ...tools,
              }
            : kind === 'mcp-http'
              ? {
                  kind,
                  url: flags.url,
                  secret: flags.secret,
                  ...auth,
                  headers: pairs(flags.headers),
                  oauth: flags.oauth === 'true',
                }
              : kind === 'api'
                ? { kind, baseUrl: flags.url, secret: flags.secret, ...auth }
                : {
                    kind,
                    binary: flags.binary,
                    get: words(flags.get ?? ''),
                    secretEnv: pairs(flags['secret-env']),
                  }
        const connection = c.connections.add(
          {
            id: id ?? '',
            service: flags.service ?? '',
            classification: flags.class,
            brandsOutput: flags.brands as 'no' | undefined,
            brandNote: flags['brand-note'],
            writeRoute: flags['write-route'],
            allowedAccounts: list(flags.accounts),
            allowedNodes: list(flags.nodes),
            allowedProjects: list(flags.projects),
            config: (kind === 'mcp-http' ? { ...config, ...tools } : config) as never,
          },
          ctx.actor,
        )
        c.attribution.routeChanged(connection.service)
        const brand =
          connection.brandsOutput === 'no'
            ? ''
            : connection.brandsOutput === 'unknown'
              ? r('command.connectionBrandUnknown')
              : connection.writeRoute
                ? r('command.connectionBrandRoute', { route: connection.writeRoute })
                : r('command.connectionBrandYes')
        const reach = c.connections.reachHint(connection)
        return r('command.connectionAdded', { id: connection.id, reach, brand })
      },

      'connection show': ([id]) => {
        const connection = c.connections.get(id ?? '')
        if (!connection) throw new Error(r('command.noConnectionNamed', { id }))
        // The configuration names secrets; it never holds their values.
        return JSON.stringify(connection, null, 2)
      },

      'connection set': ([id], flags, ctx) => {
        const list = (value: string) =>
          value
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        const route = flags['write-route']
        const connection = c.connections.update(
          id ?? '',
          {
            brandsOutput: flags.brands as 'no' | undefined,
            brandNote: flags['brand-note'],
            writeRoute: route === undefined ? undefined : route === 'none' ? null : route,
            classification: flags.class,
            allowedAccounts: flags.accounts === undefined ? undefined : list(flags.accounts),
            allowedNodes: flags.nodes === undefined ? undefined : list(flags.nodes),
            allowedProjects: flags.projects === undefined ? undefined : list(flags.projects),
            tools:
              flags.tools === undefined
                ? undefined
                : flags.tools === 'all'
                  ? null
                  : (Object.fromEntries(list(flags.tools).map(keyValue)) as never),
          },
          ctx.actor,
        )
        c.attribution.routeChanged(connection.service)
        return r('command.connectionUpdated', { id: connection.id })
      },

      'connection test': async ([id], flags, ctx) => {
        const tools = await c.connections.test(id ?? '', ctx.actor, flags.node)
        if (tools.length === 0) return r('command.connectionNoTools', { id })
        return tools.map((tool) => `${tool.name}: ${tool.access}`).join('\n')
      },

      'connection sign-in': async ([id], _flags, ctx) =>
        r('command.connectionSignIn', { url: await c.connections.signIn(id ?? '', ctx.actor) }),

      'connection rm': ([id], _flags, ctx) =>
        c.connections.remove(id ?? '', ctx.actor)
          ? r('command.connectionRemoved', { id })
          : r('command.noConnectionNamedShort', { id }),

      settings: (_args, flags) => {
        const scope = this.settingScope(flags)
        const where = {
          nodeId: scope.kind === 'node' ? scope.id : undefined,
          project: scope.kind === 'project' ? scope.id : undefined,
        }
        return c.settings
          .all(where)
          .map((item) => {
            const cap = item.capped
              ? r('command.settingCapped', {
                  wanted: show(item.capped.wanted),
                  by: item.capped.by,
                  allows: show(item.value),
                })
              : ''
            return r('command.settingRow', {
              key: item.key,
              value: show(item.value),
              source: item.source,
              cap,
            })
          })
          .join('\n')
      },

      set: ([key, ...value], flags, ctx) => {
        if (!key) throw new Error(r('command.usageSet'))
        // `set <key>` in a chat offers the setting's choices as buttons (PLAN 5.16).
        if (value.length === 0) {
          if (ctx.via !== 'chat' || !ctx.surface || !ctx.chatRef || !SETTINGS[key]) {
            throw new Error(r('command.usageSet'))
          }
          this.settingScope(flags)
          const scope = {
            ...(flags.node ? { node: flags.node } : {}),
            ...(flags.project ? { project: flags.project } : {}),
          }
          const destination = { surface: ctx.surface, chatRef: ctx.chatRef, operatorId: ctx.actor }
          c.cards.create('set-setting', { key, ...scope }, destination, ctx.actor)
          return r('command.settingPick', { key })
        }
        const change = { key, value: value.join(' '), scope: this.settingScope(flags) }
        return c.settings.request(change, this.settingActor(ctx)).message
      },

      // The master's model, or a default of an account, node or project (PLAN 5.18).
      model: ([model, effort, ...rest], flags, ctx) => {
        if (rest.length > 0 || (flags.account && (flags.node || flags.project))) {
          throw new Error(r('command.usageModel'))
        }
        const empty = (value: string | undefined) =>
          value === undefined ? undefined : value === 'default' ? null : value
        if (flags.account) {
          const account = c.accounts.get(flags.account)
          if (!account) throw new Error(r('account.unknownAccount', { id: flags.account }))
          if (model !== undefined) {
            c.accounts.setDefaults(
              account.id,
              { model: empty(model), ...(effort !== undefined ? { effort: empty(effort) } : {}) },
              ctx.actor,
            )
          }
          const caps = c.accounts.get(account.id)?.caps
          return r('command.modelAccount', {
            id: account.id,
            model: caps?.defaultModel ?? r('command.modelProvider'),
            effort: caps?.defaultEffort ?? r('command.modelProvider'),
          })
        }
        const kinds = flags.node || flags.project ? 'workers' : 'master'
        if (model === undefined) {
          if (kinds === 'master') {
            const pair = c.workers.masterPair()
            const name = (value: string | null, from: string | null) =>
              value
                ? `${value} (${from === 'master' ? 'master.model' : r('command.modelAccountDefault')})`
                : (c.master.observedModel ?? r('command.modelProvider'))
            return r('command.modelMaster', {
              model: name(pair.model, pair.modelFrom),
              effort: pair.effort ?? r('command.modelProvider'),
            })
          }
          throw new Error(r('command.usageModel'))
        }
        const scope = this.settingScope(flags)
        const by = this.settingActor(ctx)
        const set = (key: string, value: string | undefined) => {
          const v = empty(value)
          return c.settings.request(v ? { key, value: v, scope } : { key, scope }, by).message
        }
        return [
          set(`${kinds}.model`, model),
          ...(effort !== undefined ? [set(`${kinds}.effort`, effort)] : []),
        ].join('\n')
      },

      unset: ([key], flags, ctx) => {
        if (!key) throw new Error(r('command.usageUnset'))
        const change = { key, scope: this.settingScope(flags) }
        return c.settings.request(change, this.settingActor(ctx)).message
      },

      run: (args, flags, ctx) => {
        const prompt = args.join(' ')
        if (!prompt) throw new Error(r('command.usageRun'))
        const profile = flags.profile ? this.profile(flags.profile) : undefined
        const thread = c.threads.open(
          {
            title: prompt,
            prompt,
            node: flags.node,
            account: flags.account ?? profile?.account,
            nodes: profile?.nodes,
            scope: { ...profile?.scope, ...(flags.tier ? { tier: Tier.parse(flags.tier) } : {}) },
          },
          {
            messageId: ctx.messageId,
            surface: ctx.surface,
            chatRef: ctx.chatRef,
            actor: ctx.actor,
          },
        )
        const note = thread.note ? r('command.runNote', { note: thread.note }) : ''
        return r('command.runReceipt', { tag: c.threads.tag(thread), state: thread.state, note })
      },

      'profile add': ([name], flags) => {
        if (!name || !flags.account) throw new Error(r('command.usageProfileAdd'))
        if (!c.accounts.get(flags.account))
          throw new Error(r('command.noAccountNamed', { id: flags.account }))
        const list = (value: string | undefined) =>
          (value ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        const nodes = list(flags.nodes)
        const unknown = nodes.find((label) => !store.nodeByLabel(label))
        if (unknown) throw new Error(r('placement.noNode', { node: unknown }))
        const capabilities = Object.fromEntries(
          (['fs', 'network', 'secrets', 'tools'] as const)
            .map((flag) => [flag === 'fs' ? 'fsRoots' : flag, list(flags[flag])] as const)
            .filter(([, values]) => values.length > 0),
        )
        // Checked now, so a bad rule fails here and not at every run that uses the profile.
        Scope.parse(capabilities)
        store.addProfile({
          id: newId('prof'),
          name: Label.parse(name),
          accountId: flags.account,
          tier: Tier.parse(flags.tier ?? 'strict'),
          capabilities,
          nodes,
        })
        return r('command.profileSaved', { name })
      },
      'profile list': () =>
        store
          .profiles()
          .map((p) =>
            r('command.profileRow', {
              name: p.name,
              account: p.account_id,
              tier: p.tier,
              nodes: JSON.parse(p.allowed_nodes_json).join(', ') || r('command.anyAllowed'),
            }),
          )
          .join('\n') || r('command.noProfiles'),
      'profile rm': ([name]) =>
        store.deleteProfile(name ?? '')
          ? r('command.profileDeleted', { name })
          : r('command.noProfile', { name }),

      'secret set': ([name, ...value], _flags, ctx) => {
        const secrets = c.vault.secrets
        if (!(secrets instanceof FileSecrets)) throw new Error(r('command.secretsElsewhereSet'))
        if (!name || value.length === 0) throw new Error(r('command.usageSecretSet'))
        secrets.set(name, value.join(' '))
        c.redactor.add(value.join(' '))
        store.audit(ctx.actor, 'secret.set', name)
        return r('command.secretStored', { name })
      },
      'secret list': async () =>
        (await c.vault.secrets.list()).join('\n') || r('command.noSecrets'),
      'secret rm': ([name], _flags, ctx) => {
        const secrets = c.vault.secrets
        if (!(secrets instanceof FileSecrets)) throw new Error(r('command.secretsElsewhere'))
        if (!secrets.delete(name ?? '')) return r('command.noSecret', { name })
        store.audit(ctx.actor, 'secret.removed', name ?? null)
        return r('command.secretDeleted', { name })
      },

      audit: ([first, second]) => {
        if (first === 'verify') {
          const result = store.verifyAudit()
          return result.ok
            ? r('command.auditIntact', { rows: result.rows })
            : r('command.auditAltered', { entry: result.brokenAt })
        }
        const numeric = /^\d+$/.test(first ?? '')
        const action = numeric || !first ? undefined : `${first}%`
        const limit = Number(numeric ? first : second) || 20
        return (
          store
            .auditRows({ action, limit })
            .map((row) =>
              r('command.auditRow', {
                at: time(row.ts),
                actor: row.actor,
                action: row.action,
                target: row.target ?? '',
                detail: row.detail_json === '{}' ? '' : row.detail_json,
              }).trim(),
            )
            .join('\n') || r('command.auditEmpty')
        )
      },

      ...artifactCommands(c.artifacts, (ref) => {
        const thread = c.threads.find(ref)
        return thread ? store.threadWorkers(thread.id).map((worker) => worker.id) : [ref]
      }),
      ...contextCommands(c.context),
    }
  }

  /** Resolves a profile into what `run` and `threads.open` need. It grants nothing by itself. */
  profile(name: string): { account: string; nodes: string[]; scope: Record<string, unknown> } {
    const profile = this.c.store.profileRequest(name)
    if (!profile) throw new Error(r('command.noProfileNamed', { name }))
    return profile
  }

  /** Where a `set`, `unset` or `settings` applies: one node, one project, or everywhere. */
  private settingScope(flags: Record<string, string>): SettingScope {
    if (flags.node && flags.project) throw new Error(r('command.nodeOrProject'))
    if (flags.node) return { kind: 'node', id: this.node(flags.node).id }
    if (flags.project) return { kind: 'project', id: flags.project }
    return { kind: 'global', id: '' }
  }

  private settingActor(ctx: CommandContext) {
    return { actor: ctx.actor, surface: ctx.via, operator: true }
  }

  private decide(id: string | undefined, approve: boolean, ctx: CommandContext): string {
    if (!id) throw new Error(r('command.usageDecide', { verb: approve ? 'approve' : 'deny' }))
    const proposal = this.c.store.proposal(id)
    if (proposal?.target_kind === 'setting') {
      // A sensitive setting is confirmed where the operator is known by their chat identity.
      if (ctx.via !== 'chat' || !this.c.approvals.settingConfirmableOn(ctx.surface)) {
        return r('command.settingConfirmInChat')
      }
      return this.c.approvals.decide('setting', id, approve, ctx.actor)
    }
    if (ctx.via === 'chat' && this.c.settings.get('approvals.mode') !== 'chat') {
      return r('command.approvalsOff')
    }
    const loop = this.c.loops.find(id)
    const kind = proposal
      ? 'proposal'
      : this.c.store.accessRequest(id)
        ? 'access'
        : loop
          ? 'loop'
          : undefined
    if (!kind) throw new Error(r('command.noDecidable', { id }))
    return this.c.approvals.decide(kind, loop?.id ?? id, approve, ctx.actor)
  }
}

const BOOLEAN_FLAGS = new Set(['--pinned', '--stay', '--pin', '--unpin', '--oauth', '--help'])
/** Commands whose arguments are free text after the first one (a secret may start with `--`). */
const FREE_TEXT = new Set(['run', 'loop add', 'secret set'])
