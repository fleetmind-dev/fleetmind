import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Commands } from '../src/commands.js'
import { REPLIES } from '../src/replies.js'
import { SETTINGS } from '../src/settings.js'

// Acceptance 21, "docs match behavior": the settings table of PLAN 5.16 and the settings registry.
const plan = readFileSync(fileURLToPath(new URL('../../../docs/PLAN.md', import.meta.url)), 'utf8')
const section = plan.slice(plan.indexOf('### 5.16 Settings'), plan.indexOf('### 5.17 '))
const rows = section.split('\n').filter((line) => line.startsWith('| `'))
const documented = new Set(
  rows.flatMap((row) =>
    [...(row.split('|')[1] ?? '').matchAll(/`([\w.]+)`/g)].map((m) => m[1] ?? ''),
  ),
)

// Rows that are not registry settings, each for a stated reason.
const NOT_SETTINGS: Record<string, string> = {
  'web.linkTtlMinutes': 'config file only',
  'web.trustedProxyAuth': 'config file only',
  'web.operatorEmail': 'config file only',
  'context.mirror': 'config file only',
  'ui.theme': 'kept per operator, not per scope',
  'surfaces.telegram.allowedChats': 'the paired chats (decision 146)',
}

describe('the settings table of PLAN 5.16 (acceptance 21)', () => {
  it('documents every setting the conductor accepts', () => {
    expect(rows.length).toBeGreaterThan(20)
    expect(Object.keys(SETTINGS).filter((key) => !documented.has(key))).toEqual([])
  })

  it('names no setting the conductor rejects, except the listed exceptions', () => {
    const stray = [...documented].filter((key) => !(key in SETTINGS) && !(key in NOT_SETTINGS))
    expect(stray).toEqual([])
  })
})

describe('the command list and the repository checks (acceptance 21)', () => {
  it('the help text names every command the conductor runs', () => {
    const handlers = Object.keys(
      (new Commands({} as never) as unknown as { handlers: Record<string, unknown> }).handlers,
    )
    expect(handlers.length).toBeGreaterThan(40)
    const lines = REPLIES['command.help'].split('\n')
    // "node pause" is named when both words stand on one line in that order ("project pin|unpin").
    const named = (command: string) => {
      const words = command.split(' ').map((word) => `\\b${word}\\b`)
      return lines.some((line) => new RegExp(words.join('.*')).test(line))
    }
    expect(handlers.filter((command) => !named(command))).toEqual([])
  })

  it('scans for secrets in CI and before each commit, and never runs a fork on our machines', () => {
    const root = new URL('../../../', import.meta.url)
    const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
    expect(read('.github/workflows/secrets.yml')).toMatch(/gitleaks" detect --source \. --config/)
    expect(read('.pre-commit-config.yaml')).toMatch(/gitleaks[\s\S]*id: gitleaks/)
    const ci = read('.github/workflows/ci.yml')
    for (const step of ['pnpm lint', 'pnpm typecheck', 'pnpm test', 'pnpm build'])
      expect(ci, step).toContain(step)
    const workflows = readdirSync(new URL('.github/workflows/', root))
    expect(workflows.length).toBeGreaterThan(2)
    for (const file of workflows) {
      const text = read(`.github/workflows/${file}`)
      const jobs = text.match(/^ {4}runs-on: .*$/gm) ?? []
      expect(jobs.length, file).toBeGreaterThan(0)
      // The maintainers' own machines, or GitHub's (the public mirror runs there); nothing else.
      const runners = jobs.map((line) => line.trim())
      const allowed = ['runs-on: [self-hosted, mac]', 'runs-on: ubuntu-latest']
      expect(
        runners.filter((line) => !allowed.includes(line)),
        file,
      ).toEqual([])
      const selfHosted = runners.includes('runs-on: [self-hosted, mac]')
      // Code from a fork's pull request never runs on the maintainers' machines; a
      // pull_request_target job checks out the base commit only.
      if (selfHosted && /^ {2}pull_request:/m.test(text)) {
        expect(text, file).toContain(
          'github.event.pull_request.head.repo.full_name == github.repository',
        )
      }
      if (/^ {2}pull_request_target:/m.test(text)) {
        expect(text, file).toMatch(/ref: \$\{\{ github\.event\.pull_request\.base\.sha }}/)
        expect(text, file).not.toMatch(/head\.(sha|ref)/)
      }
    }
  })
})
