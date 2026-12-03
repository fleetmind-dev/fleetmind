import { mkdtempSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const root = fileURLToPath(new URL('.', import.meta.url))

// Every temporary file of a run goes under one directory that the global setup removes at the end.
// On macOS the per-user temporary directory (/var/folders/...) is long enough that a socket in a
// test's data directory passes the 104-byte limit of a Unix socket path, so use /tmp there.
const base = platform() === 'darwin' ? '/tmp' : tmpdir()
process.env.FLEETMIND_TEST_TMP ??= mkdtempSync(join(base, 'fleetmind-vitest-'))
const runTmp = process.env.FLEETMIND_TEST_TMP
process.env.TMPDIR = runTmp

export default defineConfig({
  resolve: {
    // Workspace packages resolve to their sources, so tests need no build step.
    alias: [
      {
        find: /^@fleetmind\/(core|protocol|adapter-sdk|adapter-claude-code)$/,
        replacement: `${root}packages/$1/src/index.ts`,
      },
      { find: /^@fleetmind\/(conductor|node)$/, replacement: `${root}apps/$1/src/index.ts` },
    ],
  },
  test: {
    include: [
      'packages/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.ts',
      'tests/**/*.test.mjs',
      'site/test/**/*.test.ts',
    ],
    // Bundles the apps once, for the tests that start them as real processes.
    globalSetup: ['tests/global-setup.mjs'],
    pool: 'forks',
    // Conductors under test record their data directory here, not in the real home.
    env: {
      TMPDIR: runTmp,
      FLEETMIND_CONDUCTOR_DIRS_FILE: join(runTmp, 'conductor-dirs'),
    },
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
})
