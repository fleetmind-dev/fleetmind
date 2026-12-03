import { afterEach, describe, expect, it } from 'vitest'
import type { SurfaceHandlers } from '../src/chat.js'
import { Harness, sleep } from './harness.js'

let h: Harness
afterEach(() => h?.close())

describe('paired chats only (PLAN 5.16 Chat surfaces, DECISIONS 146)', () => {
  it('ignores the operator writing from a chat that was never paired, such as a group', async () => {
    h = await Harness.start()
    await h.pair()
    await h.heard(/Paired/)
    h.surface.sent.length = 0
    // The same chat-service user, but in another chat the bot is in (a group with other people).
    const handlers = (h.surface as unknown as { handlers: SurfaceHandlers }).handlers
    await handlers.onMessage({
      chatRef: 'group-42',
      userId: 'operator',
      messageId: 'g-1',
      text: 'do something',
    })
    await sleep(500)
    const stored = h.conductor.store.db
      .prepare("SELECT chat_ref FROM chat_messages WHERE direction = 'in' AND chat_ref = ?")
      .all('group-42')
    expect(stored).toEqual([])
    expect(h.surface.sent.filter((message) => message.chatRef === 'group-42')).toEqual([])
  })

  it('pairs nobody in a group, and the code still works in a private chat (DECISIONS 354)', async () => {
    h = await Harness.start()
    const handlers = (h.surface as unknown as { handlers: SurfaceHandlers }).handlers
    const code = h.conductor.chat.createPairingCode()
    await handlers.onMessage({
      chatRef: 'group-42',
      userId: 'operator',
      messageId: 'g-1',
      text: `/pair ${code}`,
      shared: true,
    })
    await sleep(200)
    expect(h.conductor.store.operators()).toEqual([])
    expect(h.surface.sent).toEqual([])
    await h.surface.say(`/pair ${code}`)
    await h.heard(/Paired/)
    expect(h.conductor.store.operator('memory', 'operator')?.chat_ref).toBe('chat-operator')
  })

  it('pairing again from another chat moves the operator there (DECISIONS 354)', async () => {
    h = await Harness.start()
    const handlers = (h.surface as unknown as { handlers: SurfaceHandlers }).handlers
    await handlers.onMessage({
      chatRef: 'old-chat',
      userId: 'operator',
      messageId: 'o-1',
      text: `/pair ${h.conductor.chat.createPairingCode()}`,
    })
    const first = h.conductor.store.operator('memory', 'operator')
    expect(first?.chat_ref).toBe('old-chat')
    // From the new chat the operator is a stranger until paired again; then it is the same one.
    await h.surface.say(`/pair ${h.conductor.chat.createPairingCode()}`)
    await h.heard(/Paired/)
    expect(h.conductor.store.operators()).toHaveLength(1)
    expect(h.conductor.store.operators()[0]).toMatchObject({
      id: first?.id,
      chat_ref: 'chat-operator',
    })
  })
})
