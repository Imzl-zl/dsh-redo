/**
 * Check that the declared compatibility contract and the checked target agree.
 *
 * The rule itself lives in `dsh-targets.mjs`, together with the table it reads, so
 * the CI gate and the test suite cannot drift from each other. This file is the
 * gate's thin shell: read the manifest, ask for the failures, report them.
 *
 * `engines.dsh` is what DSH enforces at install and profile start, and the dev
 * dependencies are only what `tsc` and the tests compile against; those two can
 * drift apart silently, and the drift is invisible until an installation loads the
 * plugin against a host it was never checked on.
 *
 * usage: node scripts/check-contract.mjs
 */

import { readFileSync } from 'node:fs'

import { contractFailures, expectedEngines, ROOT_TARGET, TARGETS } from './dsh-targets.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const failures = contractFailures(manifest)

if (failures.length > 0) {
  console.error('compatibility contract is inconsistent:')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

const root = TARGETS[ROOT_TARGET]
console.log(
  `compatibility contract ok: dsh ${expectedEngines()} (root ${ROOT_TARGET}),`
  + ` cordis ${root.cordis}, React ${root.reactVersion}`,
)
