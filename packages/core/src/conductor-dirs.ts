import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * Where a conductor records its data directory, so a node agent run by the same OS user hides
 * it (vault, vault key, admin socket, store) from sandboxed workers. Per user, like the home.
 */
export function conductorDirsFile(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.FLEETMIND_CONDUCTOR_DIRS_FILE || join(homedir(), '.config', 'fleetmind', 'conductor-dirs')
  )
}

/** The data directories of conductors this user has run. */
export function conductorDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    return readFileSync(conductorDirsFile(env), 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Records a conductor's data directory once. Throws if the file cannot be written. */
export function recordConductorDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = resolve(dataDir)
  if (conductorDirs(env).includes(dir)) return
  const file = conductorDirsFile(env)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  appendFileSync(file, `${dir}\n`, { mode: 0o600 })
}
