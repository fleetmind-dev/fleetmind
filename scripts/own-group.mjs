// Runs a command in its own session and process group, so a test that signals its own group
// (kill(0), a negative pid) cannot take the CI runner down with it. macOS has no setsid command.
//   node scripts/own-group.mjs pnpm test
import { spawn } from 'node:child_process'

const [command, ...args] = process.argv.slice(2)
const child = spawn(command, args, { stdio: 'inherit', detached: true })
// A cancelled job signals this process: pass it on to the whole group.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    try {
      process.kill(-child.pid, signal)
    } catch {
      // already gone
    }
  })
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
child.on('error', (error) => {
  console.error(error.message)
  process.exit(127)
})
