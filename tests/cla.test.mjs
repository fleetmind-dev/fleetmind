import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { claStatus } from '../scripts/check-cla.mjs'

const template = readFileSync(
  new URL('../.github/pull_request_template.md', import.meta.url),
  'utf8',
)
const script = new URL('../scripts/check-cla.mjs', import.meta.url).pathname

describe('CLA check', () => {
  it('fails an outside pull request with the box unticked, as the template leaves it', () => {
    expect(claStatus({ body: template, association: 'CONTRIBUTOR', login: 'someone' })).toEqual({
      ok: false,
      reason: 'missing',
    })
    expect(claStatus({ body: '', association: 'NONE' }).ok).toBe(false)
  })

  it('passes once the box in the template is ticked', () => {
    const body = template.replace(
      '- [ ] I have read and agree to the',
      '- [x] I have read and agree to the',
    )
    expect(body).not.toBe(template)
    expect(claStatus({ body, association: 'FIRST_TIME_CONTRIBUTOR' })).toEqual({
      ok: true,
      reason: 'accepted',
    })
  })

  it('does not accept the sentence without a ticked box, or a ticked box quoted in code', () => {
    expect(claStatus({ body: 'I have read and agree to the CLA', association: 'NONE' }).ok).toBe(
      false,
    )
    expect(
      claStatus({ body: '`- [x] I have read and agree to the CLA`', association: 'NONE' }).ok,
    ).toBe(false)
  })

  it('exempts the copyright holder organisation and the dependency bot, not collaborators', () => {
    expect(claStatus({ association: 'OWNER' }).ok).toBe(true)
    expect(claStatus({ association: 'MEMBER' }).ok).toBe(true)
    expect(claStatus({ login: 'dependabot[bot]', association: 'NONE' }).ok).toBe(true)
    expect(claStatus({ association: 'COLLABORATOR' }).ok).toBe(false)
  })

  it('exits non-zero from the command line when the CLA is missing', () => {
    const run = (env) =>
      execFileSync(process.execPath, [script], {
        env: { ...env, PATH: process.env.PATH },
        stdio: 'pipe',
      })
    expect(() => run({ PR_BODY: '', PR_AUTHOR_ASSOCIATION: 'NONE' })).toThrow()
    expect(
      run({
        PR_BODY: '- [x] I have read and agree to the CLA',
        PR_AUTHOR_ASSOCIATION: 'NONE',
      }).toString(),
    ).toMatch(/passed/)
  })
})
