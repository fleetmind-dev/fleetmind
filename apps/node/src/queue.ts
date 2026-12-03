import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { run, terminate } from '@fleetmind/adapter-sdk'
import { sha256Hex } from '@fleetmind/core'
import { type InstructionOf, pathWithin } from '@fleetmind/protocol'
import { Refusal } from './agent.js'

/** One task a loop could take from its queue (PLAN 5.14). */
export interface QueueItem {
  /** Stable name of the item inside its queue: an issue number, or a hash of a checklist line. */
  ref: string
  title: string
}

type Source = InstructionOf<'queue.poll'>['source']

const MAX_ITEMS = 100
const TITLE_LENGTH = 300
const MAX_FILE_BYTES = 1024 * 1024
const MAX_OUTPUT = 4 * 1024 * 1024

/**
 * The unchecked items of a Markdown checklist, in file order. An item's ref is a hash of its
 * text; items with the same text are told apart by their position among all of them, checked or
 * not, so checking one off does not rename the others.
 */
export function checklistItems(text: string): QueueItem[] {
  const seen = new Map<string, number>()
  const items: QueueItem[] = []
  for (const line of text.split('\n')) {
    const match = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const title = (match[2] as string).slice(0, TITLE_LENGTH)
    const hash = sha256Hex(title).slice(0, 12)
    const nth = seen.get(hash) ?? 0
    seen.set(hash, nth + 1)
    if (match[1] === ' ') items.push({ ref: nth === 0 ? hash : `${hash}.${nth}`, title })
  }
  return items.slice(0, MAX_ITEMS)
}

/** Reads a checklist file that must lie inside one of the scope's roots (already resolved). */
export function readChecklist(path: string, roots: string[]): QueueItem[] {
  const expanded = path.replace(/^~(?=\/|$)/, homedir())
  const [first] = roots
  if (!isAbsolute(expanded) && !first) {
    throw new Refusal('path_outside_scope', 'the scope has no path the checklist could be in')
  }
  let file: string
  try {
    file = realpathSync(isAbsolute(expanded) ? expanded : join(first as string, expanded))
  } catch {
    throw new Refusal('queue_unreadable', `checklist ${path} does not exist on this node`)
  }
  if (!roots.some((root) => pathWithin(file, root))) {
    throw new Refusal('path_outside_scope', `checklist ${path} is outside the scope of the loop`)
  }
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
    throw new Refusal('queue_unreadable', `checklist ${path} is not a file of a sensible size`)
  }
  return checklistItems(readFileSync(file, 'utf8'))
}

interface Issue {
  number: number
  title: string
  labels?: { name: string }[]
}

/** Priority label first (in the order given), then the lowest number. */
export function orderIssues(issues: Issue[], priority: string[]): QueueItem[] {
  const rank = (issue: Issue) => {
    const ranks = (issue.labels ?? [])
      .map((label) => priority.indexOf(label.name))
      .filter((index) => index >= 0)
    return ranks.length > 0 ? Math.min(...ranks) : priority.length
  }
  return [...issues]
    .sort((a, b) => rank(a) - rank(b) || a.number - b.number)
    .slice(0, MAX_ITEMS)
    .map((issue) => ({ ref: String(issue.number), title: issue.title.slice(0, TITLE_LENGTH) }))
}

/** Lists the open issues of one repository with the source-hosting CLI, in a given environment. */
export async function listIssues(
  command: string[],
  source: Extract<Source, { kind: 'issues' }>,
  options: { cwd: string; env: Record<string, string>; timeoutMs?: number },
): Promise<QueueItem[]> {
  const argv = [
    ...command,
    'issue',
    'list',
    '--repo',
    source.repo,
    '--state',
    'open',
    '--limit',
    '200',
    '--json',
    'number,title,labels',
    ...source.labels.flatMap((label) => ['--label', label]),
  ]
  const running = run(argv, { cwd: options.cwd, env: options.env })
  const timer = setTimeout(() => void terminate(running, 'kill'), options.timeoutMs ?? 15_000)
  let out = ''
  for await (const line of running.lines) {
    if (out.length < MAX_OUTPUT) out += line
  }
  const exit = await running.exit
  clearTimeout(timer)
  if (exit.code !== 0) {
    const detail = running.stderr().trim().slice(0, 300) || `exit ${exit.code ?? exit.signal}`
    throw new Refusal(
      'queue_unreadable',
      `the issues of ${source.repo} could not be read: ${detail}`,
    )
  }
  let issues: unknown
  try {
    issues = JSON.parse(out)
  } catch {
    throw new Refusal('queue_unreadable', `the issue list of ${source.repo} was not valid JSON`)
  }
  if (!Array.isArray(issues)) {
    throw new Refusal('queue_unreadable', `the issue list of ${source.repo} was not a list`)
  }
  const valid = issues.filter(
    (issue): issue is Issue =>
      Number.isInteger((issue as Issue)?.number) && typeof (issue as Issue)?.title === 'string',
  )
  return orderIssues(valid, source.priority)
}
