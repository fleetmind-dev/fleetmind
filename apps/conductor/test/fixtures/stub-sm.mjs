// A stand-in for a secrets-manager CLI in tests: `stub-sm.mjs <data.json> secret get <NAME>`.
// The data file holds { token, secrets: { NAME: value } }; the tool's own credential is read
// from $STUB_SM_TOKEN, as such tools read theirs from the environment.
import { readFileSync } from 'node:fs'

const [dataFile, ...argv] = process.argv.slice(2)
const data = JSON.parse(readFileSync(dataFile, 'utf8'))
if (process.env.STUB_SM_TOKEN !== data.token) {
  console.error('stub-sm: not signed in')
  process.exit(3)
}
if (argv[0] === 'secret' && argv[1] === 'get' && argv[2] in data.secrets) {
  console.log(data.secrets[argv[2]])
} else if (argv[0] === 'secret' && argv[1] === 'list') {
  console.log(Object.keys(data.secrets).join('\n'))
} else {
  console.error(`stub-sm: unknown command or secret: ${argv.join(' ')}`)
  process.exit(2)
}
