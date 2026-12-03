import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { SkillInfo, SkillName } from '@fleetmind/protocol'

/** Where the operator puts skills on a node: one folder each, named after the skill. */
export const skillsDir = (stateDir: string): string => join(stateDir, 'skills')

/** Plain `key: value` lines between the `---` fences at the top of a SKILL.md. */
function frontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const out: Record<string, string> = {}
  for (const line of match?.[1]?.split(/\r?\n/) ?? []) {
    const [, key, value] = /^([a-z]+):\s*(.*)$/.exec(line.trim()) ?? []
    if (key && value !== undefined) out[key] = value.replace(/^["']|["']$/g, '').trim()
  }
  return out
}

/**
 * The skills installed on this node: every folder under the skills directory that holds a
 * SKILL.md and whose name is a valid skill name. A link is never followed.
 */
export function scanSkills(stateDir: string): SkillInfo[] {
  const root = skillsDir(stateDir)
  if (!existsSync(root)) return []
  const out: SkillInfo[] = []
  let names: string[]
  try {
    names = readdirSync(root).sort()
  } catch {
    return []
  }
  for (const name of names) {
    // Runs with every metrics report: a folder that is unreadable or removed meanwhile is
    // skipped, never thrown out of the report's timer, where it would end the node agent.
    try {
      const info = readSkill(join(root, name), name)
      if (info) out.push(info)
    } catch {
      // not a skill this node can offer
    }
    if (out.length >= 200) break
  }
  return out
}

function readSkill(dir: string, name: string): SkillInfo | undefined {
  const file = join(dir, 'SKILL.md')
  if (!SkillName.safeParse(name).success || !lstatSync(dir).isDirectory()) return undefined
  if (!existsSync(file) || !lstatSync(file).isFile()) return undefined
  // Only the head is read: the frontmatter is at the top, and the file may be large.
  const head = Buffer.alloc(8192)
  const fd = openSync(file, 'r')
  let length: number
  try {
    length = readSync(fd, head, 0, head.length, 0)
  } finally {
    closeSync(fd)
  }
  const meta = frontmatter(head.subarray(0, length).toString('utf8'))
  const info = SkillInfo.safeParse({
    name,
    ...(meta.version ? { version: meta.version.slice(0, 40) } : {}),
    ...(meta.description ? { description: meta.description.slice(0, 300) } : {}),
    ...(meta.source ? { source: meta.source.slice(0, 200) } : {}),
  })
  return info.success ? info.data : undefined
}
