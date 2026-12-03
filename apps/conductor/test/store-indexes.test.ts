import { expect, it } from 'vitest'
import { Store } from '../src/store.js'

// Each runs per message or per sweep; on a store that grew for months a scan stalls the
// conductor's event loop (better-sqlite3 is synchronous).
const HOT = [
  'DELETE FROM events WHERE ts < 1',
  "SELECT * FROM chat_messages WHERE chat_ref = 'c' ORDER BY received_at DESC, rowid DESC LIMIT 20",
  "SELECT * FROM chat_messages WHERE surface = 's' AND chat_ref = 'c' AND surface_msg_id = 'm'",
  "SELECT * FROM chat_messages WHERE surface = 's' AND chat_ref = 'c' ORDER BY received_at DESC, rowid DESC LIMIT 500",
  "SELECT count(*) AS n FROM tasks t JOIN workers w ON w.id = t.worker_id WHERE w.account_id = 'a' AND t.created_at >= 1",
]

it('the per-message and per-sweep queries use an index, not a full scan', () => {
  const store = new Store(':memory:')
  for (const sql of HOT) {
    const plan = store.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => (row as { detail: string }).detail)
    expect(
      plan.filter((step) => /^SCAN (events|chat_messages|workers|tasks)\b/.test(step)),
      sql,
    ).toEqual([])
  }
})
