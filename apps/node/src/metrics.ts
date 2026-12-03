import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { availableParallelism, freemem, loadavg, platform, totalmem } from 'node:os'

const MB = 1024 * 1024

/** Memory a new process could use: free plus what the OS can reclaim. */
export function freeMemMB(): number {
  try {
    if (platform() === 'linux') {
      const match = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))
      if (match) return Math.floor(Number(match[1]) / 1024)
    }
    if (platform() === 'darwin') {
      // os.freemem() counts only untouched pages on macOS, which is far too pessimistic.
      const out = execFileSync('vm_stat', { encoding: 'utf8', timeout: 2000 })
      const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 4096)
      const pages = ['free', 'inactive', 'speculative']
        .map((kind) => Number(new RegExp(`Pages ${kind}:\\s+(\\d+)`).exec(out)?.[1] ?? 0))
        .reduce((sum, count) => sum + count, 0)
      if (pages > 0) return Math.floor((pages * pageSize) / MB)
    }
  } catch {
    // fall through to the portable answer
  }
  return Math.floor(freemem() / MB)
}

export interface HostMetrics {
  freeMemMB: number
  totalMemMB: number
  load1: number
  cores: number
}

export function hostMetrics(): HostMetrics {
  return {
    freeMemMB: freeMemMB(),
    totalMemMB: Math.floor(totalmem() / MB),
    load1: loadavg()[0] ?? 0,
    cores: availableParallelism(),
  }
}
