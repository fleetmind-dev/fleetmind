import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_TIMEOUT_MS, setLongTimeout } from '../src/timer.js'

afterEach(() => vi.useRealTimers())

describe('setLongTimeout', () => {
  it('waits a delay longer than setTimeout can hold, and can be cleared', () => {
    vi.useFakeTimers()
    const fired = vi.fn()
    const thirtyDays = 30 * 86_400_000
    setLongTimeout(fired, thirtyDays)
    vi.advanceTimersByTime(1000)
    // A plain setTimeout of 30 days fires here, after 1 ms.
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(MAX_TIMEOUT_MS)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(thirtyDays - MAX_TIMEOUT_MS - 1000)
    expect(fired).toHaveBeenCalledOnce()

    const never = vi.fn()
    setLongTimeout(never, thirtyDays).clear()
    vi.advanceTimersByTime(thirtyDays)
    expect(never).not.toHaveBeenCalled()
  })
})
