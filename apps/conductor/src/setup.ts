import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { Config, loadConductorConfig } from './config.js'
import { FileVault, resolveMasterKey } from './vault.js'

const USAGE = `fleetmind setup: first-run configuration of the conductor

Asks each question below unless its flag is given. With --yes (or without a terminal) it asks
nothing and uses the defaults for what is not given.

  --config <file>           where to write (default: $FLEETMIND_CONFIG or ./config.yaml)
  --public-url <url>        HTTPS address nodes reach this conductor at
  --listen <host:port>      address the conductor listens on
  --data-dir <dir>          data directory (database, vault, admin socket)
  --telegram, --no-telegram use Telegram; the bot token is read from the environment variable
                            named by chat.telegram.botTokenEnv, or asked for, and goes to the vault
  --approvals off|chat|cli  where secret and access requests are approved
  --web, --no-web           serve the web status page
  --omit-ai, --no-omit-ai   omit AI attribution in what workers publish (default: on)
  --force                   replace an existing configuration file
  --yes                     ask nothing`

type Tree = { [key: string]: string | number | boolean | Tree }

/** Plain YAML for nested mappings of scalars. JSON strings are valid YAML scalars. */
function toYaml(tree: Tree, indent = ''): string {
  return Object.entries(tree)
    .map(([key, value]) =>
      typeof value === 'object'
        ? `${indent}${key}:\n${toYaml(value, `${indent}  `)}`
        : `${indent}${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}\n`,
    )
    .join('')
}

interface Prompt {
  ask(question: string, fallback: string): Promise<string>
  secret(question: string): Promise<string>
  close(): void
}

function terminalPrompt(): Prompt {
  let muted = false
  // A secret is typed without echo: the output stream drops what readline writes meanwhile.
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  return {
    async ask(question, fallback) {
      const answer = (await rl.question(`${question} [${fallback}]: `)).trim()
      return answer || fallback
    },
    async secret(question) {
      process.stdout.write(`${question}: `)
      muted = true
      const answer = await rl.question('').finally(() => {
        muted = false
      })
      process.stdout.write('\n')
      return answer.trim()
    },
    close: () => rl.close(),
  }
}

const yesNo = (answer: string): boolean => {
  if (/^(y|yes|on|true)$/i.test(answer)) return true
  if (/^(n|no|off|false)$/i.test(answer)) return false
  throw new Error(`expected yes or no, got "${answer}"`)
}

/** `fleetmind setup` (PLAN 7). Writes `config.yaml` with no secrets; the bot token goes to the vault. */
export async function runSetup(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  print: (line: string) => void = console.log,
): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      config: { type: 'string' },
      'public-url': { type: 'string' },
      listen: { type: 'string' },
      'data-dir': { type: 'string' },
      telegram: { type: 'boolean' },
      approvals: { type: 'string' },
      web: { type: 'boolean' },
      'omit-ai': { type: 'boolean' },
      force: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return print(USAGE)
  const file = values.config ?? env.FLEETMIND_CONFIG ?? 'config.yaml'
  if (existsSync(file) && !values.force) {
    throw new Error(`${file} already exists; pass --force to replace it`)
  }
  const defaults = Config.parse({})
  const prompt = values.yes || !process.stdin.isTTY ? undefined : terminalPrompt()
  try {
    const ask = async (flag: string | undefined, question: string, fallback: string) =>
      flag ?? (prompt ? prompt.ask(question, fallback) : fallback)
    const askBool = async (flag: boolean | undefined, question: string, fallback: boolean) =>
      flag ?? (prompt ? yesNo(await prompt.ask(question, fallback ? 'yes' : 'no')) : fallback)

    const publicUrl = await ask(
      values['public-url'],
      'Public HTTPS URL nodes will reach this conductor at',
      defaults.conductor.publicUrl,
    )
    const listen = await ask(values.listen, 'Listen address', defaults.conductor.listen)
    const telegram = await askBool(values.telegram, 'Use a Telegram bot as the chat', true)
    const approvals = await ask(
      values.approvals,
      'Approve secret and access requests in chat, on the conductor host (cli), or refuse them (off)',
      defaults.approvals.mode,
    )
    const web = await askBool(values.web, 'Serve the web status page', defaults.web.statusPage)
    const omitAi = await askBool(
      values['omit-ai'],
      'Omit AI attribution in what workers publish',
      defaults.attribution.omitAi,
    )

    const tree: Tree = {
      conductor: {
        publicUrl,
        listen,
        ...(values['data-dir'] ? { dataDir: values['data-dir'] } : {}),
      },
      chat: { telegram: { enabled: telegram } },
      approvals: { mode: approvals },
      web: { statusPage: web },
      attribution: { omitAi },
    }
    // Validates every answer before anything is written.
    const parsed = Config.safeParse(tree)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Error(`invalid answer for ${issue?.path.join('.')}: ${issue?.message}`)
    }

    // Written beside the target and moved into place only once the token is stored.
    const temp = `${file}.tmp`
    writeFileSync(
      temp,
      `# Written by \`fleetmind setup\`. No secrets here: the bot token is in the vault.\n${toYaml(tree)}`,
    )
    try {
      // The effective configuration (environment overrides included) names the token variable
      // and the vault.
      const config = loadConductorConfig(temp, env)
      if (telegram) {
        const { dataDir } = config.conductor
        mkdirSync(dataDir, { recursive: true, mode: 0o700 })
        const keyFile = join(dataDir, 'vault.key')
        const newKey =
          !config.vault.masterKeyFile && !env[config.vault.masterKeyEnv] && !existsSync(keyFile)
        const vault = new FileVault(join(dataDir, 'vault.json'), resolveMasterKey(config, env))
        const name = config.chat.telegram.botTokenEnv
        const token =
          env[name] ||
          (prompt ? await prompt.secret('Telegram bot token (from @BotFather)') : '') ||
          vault.get('_internal/telegram-token')
        if (!token)
          throw new Error(`no Telegram bot token: set ${name}, or run setup in a terminal`)
        vault.set('_internal/telegram-token', token)
        print(`Stored the Telegram bot token in the vault (${join(dataDir, 'vault.json')}).`)
        if (newKey)
          print(`Created the vault key ${keyFile}; back it up apart from the data directory.`)
      }
      renameSync(temp, file)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
    print(`Wrote ${file} (no secrets in it).`)
    print('')
    print('Next steps:')
    print(`  1. Start the conductor:   fleetmind serve --config ${file}`)
    let step = 2
    if (telegram)
      print(`  ${step++}. Pair your chat:        fleetmind pair, then send /pair <code> to the bot`)
    if (web) {
      print(`  ${step++}. Sign in on the web:     fleetmind web, then open the link it prints`)
      print(`     The page listens on ${defaults.web.bind} only; to open it from another device,`)
      print('     set web.publicUrl and put your proxy in front of it (docs/INSTALL.md).')
    }
    print(`  ${step}. Add a node:            fleetmind node add <label>`)
    print('     and run the install command it prints on that machine.')
  } finally {
    prompt?.close()
  }
}
