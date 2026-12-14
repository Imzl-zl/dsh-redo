/**
 * Pin the whole type-check target to one DSH release, from the target table.
 *
 * `engines.dsh` is the compatibility contract, not the dev dependencies: DSH
 * decides at install and profile start whether it will load this plugin. The dev
 * dependencies are only what `tsc` and the tests compile against, so checking a
 * release means moving them *together with* the browser runtime that release
 * ships — the client half renders into DSH's own React, and pinning the host types
 * while leaving an older React would check a combination nobody runs.
 *
 * The graph itself is computed by `pinManifest` in `dsh-targets.mjs`, the same
 * table the contract gate and CI read, so this script cannot pin a combination the
 * table does not name. An unknown version is refused: add the row first.
 *
 * It mutates `package.json` on purpose — that is the point of a pin, and the CI
 * job that uses it runs on a throwaway checkout. Locally, restore afterwards with
 * `git checkout package.json package-lock.json`.
 *
 * usage: node scripts/pin-dsh-deps.mjs --target <dsh-version>
 */

import { readFileSync, writeFileSync } from 'node:fs'

import { pinManifest, TARGETS } from './dsh-targets.mjs'

const [flag, version, ...rest] = process.argv.slice(2)
if (flag !== '--target' || version === undefined || rest.length > 0) {
  throw new Error('usage: node scripts/pin-dsh-deps.mjs --target <dsh-version>')
}

const path = new URL('../package.json', import.meta.url)
const manifest = JSON.parse(readFileSync(path, 'utf8'))
const { manifest: pinned, changes } = pinManifest(manifest, version)
const target = TARGETS[version]

writeFileSync(path, `${JSON.stringify(pinned, null, 2)}\n`)
process.stdout.write(
  `pinned to ${version} (cordis ${target.cordis}, React ${target.reactVersion})\n`
  + (changes.length === 0 ? '  nothing changed\n' : `${changes.map(line => `  ${line}`).join('\n')}\n`),
)
process.stdout.write('now install: npm install\n')
