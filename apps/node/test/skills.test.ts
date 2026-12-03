import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { scanSkills, skillsDir } from '../src/skills.js'

let dir = ''
afterEach(() => {
  chmodSync(join(skillsDir(dir), 'locked', 'SKILL.md'), 0o600)
  rmSync(dir, { recursive: true, force: true })
})

it('skips a skill it cannot read instead of failing the metrics report', () => {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-skills-'))
  const skill = (name: string, text: string) => {
    mkdirSync(join(skillsDir(dir), name), { recursive: true })
    writeFileSync(join(skillsDir(dir), name, 'SKILL.md'), text)
  }
  skill('locked', '---\ndescription: unreadable\n---\n')
  chmodSync(join(skillsDir(dir), 'locked', 'SKILL.md'), 0)
  // A large file: only its head, where the frontmatter is, is read.
  skill('review', `---\nversion: 1.2\ndescription: Reviews a change\n---\n${'x'.repeat(1 << 20)}`)

  expect(scanSkills(dir)).toEqual([
    { name: 'review', version: '1.2', description: 'Reviews a change' },
  ])
})
