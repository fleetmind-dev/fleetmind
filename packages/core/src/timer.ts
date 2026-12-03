/** The longest delay `setTimeout` keeps; a longer one is cut to 1 ms by Node. */
export const MAX_TIMEOUT_MS = 2_147_483_647

/**
 * `setTimeout` for any delay: one longer than about 24.8 days is waited for in steps instead of
 * firing at once. Unreferenced, so it never keeps the process alive.
 */
export function setLongTimeout(fn: () => void, ms: number): { clear(): void } {
  const deadline = Date.now() + Math.max(0, ms)
  let timer: NodeJS.Timeout
  const arm = () => {
    const left = deadline - Date.now()
    timer = setTimeout(
      left > MAX_TIMEOUT_MS ? arm : fn,
      Math.min(Math.max(0, left), MAX_TIMEOUT_MS),
    )
    timer.unref()
  }
  arm()
  return { clear: () => clearTimeout(timer) }
}
