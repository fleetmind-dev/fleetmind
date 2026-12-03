import { afterEach, expect, it } from 'vitest'
import { clock } from '../src/ui/html.js'

const zone = process.env.TZ
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

it('gives a time on another day with the local date, not the UTC one', () => {
  process.env.TZ = 'America/Sao_Paulo'
  // 01:00 UTC on 1 January 2020 is 22:00 on 31 December 2019 in Sao Paulo.
  expect(clock(Date.UTC(2020, 0, 1, 1, 0))).toBe('2019-12-31 22:00')
  process.env.TZ = 'UTC'
  expect(clock(Date.UTC(2020, 0, 1, 1, 0))).toBe('2020-01-01 01:00')
})
