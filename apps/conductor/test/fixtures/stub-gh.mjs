// A stand-in for the source-hosting CLI in tests: `stub-gh.mjs <data.json> issue list ...`.
// The data file holds { token?, repos: { "owner/name": [{ number, title, labels, state? }] } }.
// Every call is appended to `<data.json>.calls`, without the token. `failCalls` lists the
// calls (counted from 1) that fail as a network error would.
import { appendFileSync, readFileSync } from 'node:fs'

const [dataFile, ...argv] = process.argv.slice(2)
const data = JSON.parse(readFileSync(dataFile, 'utf8'))
const call = { argv, home: process.env.HOME, token: Boolean(process.env.GH_TOKEN) }
appendFileSync(`${dataFile}.calls`, `${JSON.stringify(call)}\n`)
const count = readFileSync(`${dataFile}.calls`, 'utf8').trim().split('\n').length
if (data.failCalls?.includes(count)) {
  console.error('error connecting to api.github.com')
  process.exit(1)
}

if (data.token && process.env.GH_TOKEN !== data.token) {
  console.error('HTTP 401: Bad credentials')
  process.exit(1)
}
if (argv[0] !== 'issue' || argv[1] !== 'list') {
  console.error(`unknown command ${argv.slice(0, 2).join(' ')}`)
  process.exit(2)
}
const flag = (name) => argv.flatMap((arg, index) => (arg === name ? [argv[index + 1]] : []))
const [repo] = flag('--repo')
const labels = flag('--label')
const issues = (data.repos[repo] ?? []).filter(
  (issue) => issue.state !== 'closed' && labels.every((label) => issue.labels.includes(label)),
)
console.log(
  JSON.stringify(
    issues.map(({ number, title, labels: names }) => ({
      number,
      title,
      labels: names.map((name) => ({ name })),
    })),
  ),
)
