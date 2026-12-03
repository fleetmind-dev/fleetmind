import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { accountProfileDir } from '@fleetmind/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Harness, type TestNode, waitFor } from './harness.js'

/** Acceptance 28 (a): an account signed in on a node from anywhere (PLAN 5.24). */

const CLI = { via: 'cli' as const, actor: 'cli' }
let h: Harness
afterEach(() => h?.close())

const cmd = (line: string) => h.conductor.commands.run(line, CLI)

/** The node's profile for the account starts signed out, with a provider that wants a code. */
function codeFlow(node: TestNode, accountId: string, code: string): string {
  const profile = accountProfileDir(node.dir, accountId, 'fake')
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  writeFileSync(join(profile, 'code-flow'), code)
  return profile
}

const state = (node: TestNode, account: string) =>
  h.conductor.signIns
    .matrix()
    .accounts.find((row) => row.account === account)
    ?.nodes.find((row) => row.node === node.label)

describe('remote account sign-in (acceptance 28a)', () => {
  it('signs an account in on a node with the link and the pasted code, with no step on that machine', async () => {
    h = await Harness.start()
    await h.pair()
    await h.heard(/Paired/)
    const work = await h.addNode('work-pc')
    const home = await h.addNode('home-pc')
    await h.allow(work, 'work-account', { account: { credentialMode: 'node-login' } })
    await h.allow(home, 'personal-account', { account: { credentialMode: 'node-login' } })
    codeFlow(work, 'work-account', 'AUTH-CODE-7k2p')
    codeFlow(home, 'personal-account', 'OTHER-CODE-1x9z')
    expect(state(work, 'work-account')?.state).not.toBe('signed_in')

    // No sign-in waits yet: a code is refused.
    expect(await cmd('account code work-account --node work-pc AUTH-CODE-7k2p')).toMatch(
      /no sign-in of work-account on work-pc is waiting/,
    )
    expect(await cmd('account login work-account --node work-pc')).toMatch(
      /Sign-in of work-account started on work-pc/,
    )
    await waitFor(() => state(work, 'work-account')?.link, 'the authorization link')
    expect(state(work, 'work-account')).toMatchObject({
      state: 'pending',
      link: 'https://example.com/oauth/authorize?client=fake',
    })
    // The operator gets the link in the chat, wherever they started the sign-in from.
    await h.heard(
      /^To sign work-account in on work-pc, open this link and authorize: https:\/\/example\.com\/oauth\/authorize\?client=fake/,
    )
    // The code is for work-pc's sign-in: sent to home-pc, where nothing waits, it is refused.
    expect(await cmd('account code work-account --node home-pc AUTH-CODE-7k2p')).toMatch(
      /no sign-in of work-account on home-pc/,
    )
    // A code the node never got (offline for a moment) may be sent again.
    vi.spyOn(h.conductor.hub, 'instruct').mockResolvedValueOnce({
      ok: false,
      code: 'offline',
      message: 'work-pc is offline',
    })
    expect(await cmd('account code work-account --node work-pc AUTH-CODE-7k2p')).toMatch(/offline/)
    expect(await cmd('account code work-account --node work-pc AUTH-CODE-7k2p')).toMatch(
      /Code sent to work-pc/,
    )
    await waitFor(() => state(work, 'work-account')?.state === 'signed_in', 'signed in')
    await h.heard(/^work-account is signed in on work-pc\.$/)
    // Replayed: the sign-in is over, and a second code for one sign-in is never sent.
    expect(await cmd('account code work-account --node work-pc AUTH-CODE-7k2p')).toMatch(
      /Error|no sign-in|already/,
    )

    // A wrong code ends the sign-in without signing in; a second code for it is refused.
    await cmd('account login personal-account --node home-pc')
    await waitFor(() => state(home, 'personal-account')?.link, 'the second link')
    expect(await cmd('account code personal-account --node home-pc WRONG-0000')).toMatch(
      /Code sent/,
    )
    expect(await cmd('account code personal-account --node home-pc OTHER-CODE-1x9z')).toMatch(
      /already sent|no sign-in/,
    )
    await waitFor(() => state(home, 'personal-account')?.state !== 'pending', 'the failed sign-in')
    expect(state(home, 'personal-account')?.state).not.toBe('signed_in')

    // The codes are not kept anywhere the conductor writes.
    const everything = JSON.stringify([h.conductor.store.auditRows({ limit: 200 }), h.logs])
    expect(everything).not.toContain('AUTH-CODE-7k2p')
    // Two codes went through; the one the offline node never got is audited as not ok.
    const sent = h.conductor.store.auditRows({ action: 'account.sign_in_code', limit: 5 })
    expect(sent.map((row) => JSON.parse(row.detail_json).ok).sort()).toEqual([false, true, true])
  })
})
