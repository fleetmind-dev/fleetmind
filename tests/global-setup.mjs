// Tests that start real processes (the node agent, the conductor) run the bundled apps.
import { rmSync } from 'node:fs'
import { bundle } from '../scripts/bundle.mjs'

export default async function setup() {
  await Promise.all([bundle('node'), bundle('conductor')])
  // Teardown: the run's temporary directory, made in vitest.config.ts.
  return () => rmSync(process.env.FLEETMIND_TEST_TMP, { recursive: true, force: true })
}
