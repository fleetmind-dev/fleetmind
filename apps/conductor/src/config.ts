import { loadConfig } from '@fleetmind/core'
import { z } from 'zod'

const HostPort = z
  .string()
  .regex(/^[^\s:]+:\d{1,5}$|^\[[0-9a-fA-F:]+\]:\d{1,5}$/, 'expected host:port')

/** Conductor configuration. It holds no secrets: those come from env, the vault or a file path. */
/** A git remote and branch go on a git command line: a leading dash would read as an option. */
const GitRemote = z.string().min(1).regex(/^[^-]/, 'a remote cannot start with -')
const GitBranch = z.string().regex(/^[\w.][\w./-]*$/, 'a branch name: letters, digits, . / - _')
export const HourMinute = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM')
const HOUR_RANGE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/

/**
 * A length of time written as a number and a unit: `90s`, `15m`, `1h`, `7d`, `2w`, `6mo`, `1y`.
 * At most four digits, so a time computed from it stays a valid date.
 */
const DURATION_TEXT = '([1-9]\\d{0,3})(s|m|h|d|w|mo|y)'
export const DURATION = new RegExp(`^${DURATION_TEXT}$`)
export const Duration = z.string().regex(DURATION, 'use a duration such as 30m, 1h or 7d')
/** A month is 30 days and a year 365: a retention or a grant needs no calendar. */
export const UNIT_MS = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
  mo: 30 * 86_400_000,
  y: 365 * 86_400_000,
}
export type DurationUnit = keyof typeof UNIT_MS
export const durationMs = (text: string): number => {
  const [, amount, unit] = DURATION.exec(text) ?? []
  if (!amount) throw new Error(`not a duration: ${text}`)
  return Number(amount) * UNIT_MS[unit as DurationUnit]
}

/** Today's `HH:MM` in the conductor's local time, as epoch milliseconds. */
export function todayAt(now: number, hourMinute: string): number {
  const [hours, minutes] = hourMinute.split(':').map(Number) as [number, number]
  const date = new Date(now)
  date.setHours(hours, minutes, 0, 0)
  return date.getTime()
}

/**
 * A daily window from `from` to `to`, which may cross midnight: whether `now` is inside it,
 * when it closes if so, and when it next opens if not.
 */
export function dailyWindow(
  now: number,
  from: string,
  to: string,
): { inside: boolean; opens: number; closes: number } {
  const start = todayAt(now, from)
  const end = todayAt(now, to)
  const tomorrow = now + 24 * 3_600_000
  if (start <= end) {
    const inside = now >= start && now < end
    return { inside, opens: now < start ? start : todayAt(tomorrow, from), closes: end }
  }
  // Across midnight: the evening part closes tomorrow, the morning part today.
  const inside = now >= start || now < end
  return { inside, opens: start, closes: now >= start ? todayAt(tomorrow, to) : end }
}

/** What caps a loop besides the usage guard (PLAN 5.14). */
export const LoopBudget = z.strictObject({
  /** Tasks a loop may start in 24 hours. */
  tasksPerDay: z.number().int().positive().optional(),
  /** Hours of the day it may start tasks in, local time of the conductor. May cross midnight. */
  hours: z
    .strictObject({ from: HourMinute, to: HourMinute })
    // An empty window never opens: the loop would back off for good.
    .refine((hours) => hours.from !== hours.to, 'the hours must start and end at different times')
    .optional(),
})

/** A language tag such as `en`, `pt-BR` or `es`. */
const Language = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, 'a language tag such as en or pt-BR')
export type LoopBudget = z.infer<typeof LoopBudget>

export const Config = z.strictObject({
  conductor: z
    .strictObject({
      /** Public HTTPS endpoint nodes dial out to. */
      publicUrl: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:8787'),
      listen: HostPort.default('127.0.0.1:8787'),
      dataDir: z.string().min(1).default('./data'),
    })
    .prefault({}),
  chat: z
    .strictObject({
      telegram: z
        .strictObject({
          enabled: z.boolean().default(false),
          /** Name of the env var holding the bot token; the token may also live in the vault. */
          botTokenEnv: z.string().default('FLEETMIND_TELEGRAM_BOT_TOKEN'),
          apiRoot: z.url().default('https://api.telegram.org'),
          /** Long-poll timeout of getUpdates. */
          pollSeconds: z.number().int().nonnegative().default(30),
        })
        .prefault({}),
      /** Language the master and workers reply to the operator in (PLAN 5.20). */
      language: Language.default('en'),
      /** PLAN 5.0: the operator hears back within this many seconds, with or without the master. */
      ackSeconds: z.number().positive().default(5),
      /** Hard limit of one triage step; past it the message is handled in a thread. */
      triageTimeoutSeconds: z.number().positive().default(20),
      triageConcurrency: z.number().int().positive().default(2),
      /** A master silent for this long is replaced. */
      masterHeartbeatSeconds: z.number().positive().default(30),
      /** At most one progress message per thread in this many seconds. */
      progressSeconds: z.number().nonnegative().default(60),
      /** What a new web chat talks to: the master, or an agent on one node (PLAN 5.18). */
      defaultTarget: z
        .string()
        .regex(/^(master|node:[A-Za-z0-9][A-Za-z0-9._-]{0,62})$/, 'master or node:<label>')
        .default('master'),
    })
    .prefault({}),
  /** Agent skills (PLAN 5.16): unset loads every skill the node's policy has on. */
  skills: z
    .strictObject({
      enabled: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).optional(),
    })
    .prefault({}),
  /** Chat surfaces' own preferences (PLAN 5.16 Chat surfaces). */
  surfaces: z
    .strictObject({
      telegram: z
        .strictObject({
          /** In a group with topics, each thread opens its own topic. */
          topics: z.boolean().default(true),
          /** Spoken replies (PLAN 5.23): never, to a voice message, or to every message. */
          voiceReplies: z.enum(['off', 'on-voice', 'always']).default('off'),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Voice messages (PLAN 5.23): which providers turn speech into text and back. */
  voice: z
    .strictObject({
      stt: z.enum(['none', 'whisper-local', 'http']).default('none'),
      tts: z.enum(['none', 'piper-local', 'http']).default('none'),
      /**
       * A local speech-to-text command. `{file}` is the audio file; it prints the transcript,
       * as plain text or as JSON `{text, words: [{word, probability}]}`.
       */
      whisperCommand: z.array(z.string().min(1)).default([]),
      /** A local text-to-speech command: the text on its input, `{file}` the audio it writes. */
      piperCommand: z.array(z.string().min(1)).default([]),
      /** The format the local text-to-speech command writes. */
      piperFormat: z.enum(['ogg', 'wav', 'mp3']).default('wav'),
      /** An OpenAI-compatible speech API: `<url>/audio/transcriptions` and `<url>/audio/speech`. */
      http: z
        .strictObject({
          url: z.url({ protocol: /^https?$/ }).optional(),
          /** Vault secret with the API key. */
          keySecret: z.string().min(1).optional(),
          sttModel: z.string().default('whisper-1'),
          ttsModel: z.string().default('tts-1'),
          ttsVoice: z.string().default('alloy'),
        })
        .prefault({}),
      /** A word heard with less confidence than this, and not a filler word, is confirmed first. */
      confirmBelow: z.number().min(0).max(1).default(0.5),
    })
    .prefault({}),
  /** What workers produce: code, comments, commits, docs (PLAN 5.20). */
  output: z.strictObject({ language: Language.default('en') }).prefault({}),
  ui: z
    .strictObject({
      /** Interface language (PLAN 5.27): English, Brazilian Portuguese or Spanish. */
      language: z.enum(['en', 'pt-BR', 'es']).default('en'),
    })
    .prefault({}),
  notifications: z
    .strictObject({
      /** What threads send to the chat. Questions and failures are sent at every level. */
      level: z.enum(['all', 'progress', 'results', 'blockers']).default('results'),
      /** Hours in which only blockers are sent; the rest is held and delivered after. */
      quietHours: z
        .string()
        .regex(HOUR_RANGE, 'use HH:MM-HH:MM')
        .refine((range) => range.slice(0, 5) !== range.slice(6), 'start and end must differ')
        .optional(),
    })
    .prefault({}),
  approvals: z
    .strictObject({
      mode: z.enum(['off', 'chat', 'cli']).default('off'),
      /** How long an approved grant lasts. */
      grantTtl: Duration.default('1h'),
    })
    .prefault({}),
  limits: z
    .strictObject({
      /** Simultaneous workers per node. The node policy caps it. */
      maxWorkers: z.number().int().positive().default(2),
      /** Free memory a node needs before a spawn. Unset: what each adapter asks for. */
      minFreeMemMB: z.number().int().nonnegative().optional(),
      /** Simultaneous workers per account. The account's own limit caps it. */
      maxConcurrentPerAccount: z.number().int().positive().default(1),
      /** Tasks an account may run in 24 hours: past the soft cap the operator is told, at the hard cap spawns stop. */
      usageSoftCap: z.number().int().positive().optional(),
      usageHardCap: z.number().int().positive().optional(),
      /** How full a provider usage window may be: placement prefers other accounts past the soft one and skips the account past the hard one (PLAN 5.24). */
      usageSoftPercent: z.number().min(1).max(100).default(80),
      usageHardPercent: z.number().min(1).max(100).default(100),
    })
    .prefault({}),
  artifacts: z
    .strictObject({
      /** Where what workers produce lives: on the node that made it, or on one home node. */
      default: z
        .string()
        .regex(/^(stay|home:[a-z0-9][a-z0-9-]{0,62})$/, 'use stay or home:<node>')
        .default('stay'),
      /** How long it is kept: for good, for a time, or for a time after its job ended. */
      retention: z
        .string()
        .regex(
          new RegExp(`^(keep|ttl:${DURATION_TEXT}|job\\+${DURATION_TEXT})$`),
          'use keep, ttl:<duration> or job+<duration>',
        )
        .default('keep'),
    })
    .prefault({}),
  git: z
    .strictObject({
      /** Who workers commit as: `Name <address>`. Unset: whatever git on the node is set up with. */
      identity: z
        .string()
        .regex(/^[^<>\n]+ <[^<>\s@]+@[^<>\s@]+>$/, 'use Name <address>')
        .optional(),
    })
    .prefault({}),
  attribution: z
    .strictObject({
      /** Nothing published under the operator's name says an AI tool made it (PLAN 5.17). */
      omitAi: z.boolean().default(true),
      /** Services where the operator accepts a route that labels what it writes. */
      allowBranded: z.array(z.string().min(1)).default([]),
      /** Words a project may use although the attribution check would match them. */
      allowTerms: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  web: z
    .strictObject({
      statusPage: z.boolean().default(true),
      /** Local by default; put your own proxy in front to reach it from elsewhere. */
      bind: HostPort.default('127.0.0.1:8788'),
      /** The address sign-in links point to, when a proxy serves the page under another one. */
      publicUrl: z.url({ protocol: /^https?$/ }).optional(),
      /** How long a one-time sign-in link lives (PLAN 5.20). */
      linkTtlMinutes: z.number().int().min(1).max(1440).default(15),
      /** An access proxy in front of the page vouches for the operator (PLAN 5.20). Off by default. */
      trustedProxyAuth: z
        .discriminatedUnion('mode', [
          z.strictObject({
            mode: z.literal('cloudflare-access'),
            /** e.g. `example.cloudflareaccess.com`: its public keys are at /cdn-cgi/access/certs. */
            teamDomain: z.string().regex(/^[a-z0-9.-]+$/i),
            audience: z.string().min(1),
          }),
          z.strictObject({
            mode: z.literal('header'),
            header: z.string().min(1),
            /** Addresses the proxy connects from; the header is ignored from anywhere else. */
            trustedProxies: z.array(z.string().min(1)).min(1),
          }),
        ])
        .optional(),
      /** The identity the proxy must report for the operator. */
      operatorEmail: z.string().min(3).optional(),
    })
    .refine((web) => !web.trustedProxyAuth || web.operatorEmail, {
      message: 'web.trustedProxyAuth needs web.operatorEmail',
    })
    .prefault({}),
  /** Encrypted backups of the conductor (PLAN 5.21). */
  backup: z
    .strictObject({
      target: z
        .discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('path'), path: z.string().min(1) }),
          z.strictObject({
            kind: z.literal('s3'),
            endpoint: z.url({ protocol: /^https?$/ }),
            bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
            region: z.string().min(1).default('auto'),
            prefix: z
              .string()
              .regex(/^([\w.-]+\/)*$/)
              .default('fleetmind/'),
            /** Names of vault secrets, never the values. */
            accessKeyIdSecret: z.string().min(1),
            secretAccessKeySecret: z.string().min(1),
          }),
          z.strictObject({
            kind: z.literal('git'),
            remote: GitRemote,
            branch: GitBranch.default('fleetmind-backups'),
          }),
        ])
        .optional(),
      /** Daily, at this local time. */
      schedule: HourMinute.default('03:00'),
      keep: z
        .strictObject({
          daily: z.number().int().min(1).max(366).default(7),
          weekly: z.number().int().min(0).max(520).default(4),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Moving the master to another machine (PLAN 5.19). */
  transfer: z
    .strictObject({
      /** How long a retired conductor still points nodes that were away to the new one. */
      graceDays: z.number().positive().default(7),
    })
    .prefault({}),
  vault: z
    .strictObject({
      provider: z.enum(['file', 'env', 'command']).default('file'),
      masterKeyEnv: z.string().default('FLEETMIND_VAULT_KEY'),
      /** Alternatives to the env var: a key file (mode 0600) or a command that prints the key. */
      masterKeyFile: z.string().default(''),
      masterKeyCommand: z.string().default(''),
      /** `env` provider: secret NAME is read from <envPrefix>NAME. */
      envPrefix: z.string().default('FLEETMIND_SECRET_'),
      /** `command` provider: run with the secret name appended; stdout is the value. */
      command: z.string().default(''),
      listCommand: z.string().default(''),
    })
    .prefault({}),
  accounts: z
    .strictObject({
      /** vault-token mode stores a subscription token in the conductor. Off unless you opt in. */
      allowVaultToken: z.boolean().default(false),
    })
    .prefault({}),
  placement: z
    .strictObject({
      defaultMinFreeMemMB: z.number().int().nonnegative().default(1024),
      weightMem: z.number().nonnegative().default(0.5),
      weightLoad: z.number().nonnegative().default(0.3),
      weightPreference: z.number().nonnegative().default(0.2),
    })
    .prefault({}),
  master: z
    .strictObject({
      /** Account that powers the master. Empty: only the command layer answers. */
      account: z.string().default(''),
      adapter: z.string().default('claude-code'),
      /** The master's model and effort at first start; the setting of the same name wins after. Empty: the account's default. */
      model: z.string().default(''),
      effort: z.string().default(''),
    })
    .prefault({}),
  workers: z
    .strictObject({
      defaultTtlSeconds: z.number().int().positive().default(3600),
      maxTtlSeconds: z.number().int().positive().default(86_400),
      /** Per-worker limits the node enforces where it can. 0 means no limit. */
      cpuSeconds: z.number().int().nonnegative().default(0),
      memoryMB: z.number().int().nonnegative().default(0),
      /** Default model and effort of new workers, set per node or project only (PLAN 5.18). */
      model: z.string().optional(),
      effort: z.string().optional(),
    })
    .prefault({}),
  continuous: z
    .strictObject({
      /** Whether loops may run at all. Each node also needs `master.loops` in its policy. */
      enabled: z.boolean().default(false),
      /** Workers that loops may hold per node; the node policy caps it. */
      maxLoopWorkers: z.number().int().positive().default(1),
      /** Hour of the daily loop report, HH:MM in the conductor's local time. */
      reportAt: HourMinute.default('21:00'),
      /** Applies to every loop that does not set its own. */
      budget: LoopBudget.optional(),
    })
    .prefault({}),
  context: z
    .strictObject({
      /**
       * A git repository (private, the operator's own) the shared notes are mirrored to as plain
       * Markdown with every backup run (PLAN 5.21). Every note goes there, whatever its class.
       */
      mirror: z
        .strictObject({
          remote: GitRemote,
          branch: GitBranch.default('main'),
        })
        .optional(),
      /** Size of the context pack a worker gets at spawn, in tokens of about four characters. */
      packTokens: z.number().int().positive().default(4000),
      /** Classification of notes by folder or tag, for a store that has none. First match wins. */
      mapping: z
        .array(
          z.strictObject({
            folder: z.string().min(1).optional(),
            tag: z.string().min(1).optional(),
            classification: z.string().min(1),
          }),
        )
        .default([]),
    })
    .prefault({}),
  adapters: z
    .strictObject({
      claudeCode: z
        .strictObject({
          /** The Claude Code CLI the conductor runs for the master. Nodes have their own. */
          command: z.array(z.string().min(1)).min(1).default(['claude']),
        })
        .prefault({}),
    })
    .prefault({}),
  log: z
    .strictObject({
      level: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    })
    .prefault({}),
})
export type Config = z.infer<typeof Config>

/** Loads `file` (default: $FLEETMIND_CONFIG or ./config.yaml) with FLEETMIND_* overrides. */
export function loadConductorConfig(
  file?: string,
  env: Record<string, string | undefined> = process.env,
): Config {
  return loadConfig(Config, { file: file ?? env.FLEETMIND_CONFIG ?? 'config.yaml', env })
}
