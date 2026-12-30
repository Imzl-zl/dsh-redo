/**
 * The compatibility contract, as a test.
 *
 * The table is the single source for the manifest, the pins and CI, so its own
 * invariants have to be checked rather than assumed: a target added without a
 * graph, a row outside the declared floor, a root graph that is not the newest
 * verified release, or a dev-dependency pin that drifted from that root would
 * each be invisible until a host loaded the plugin.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import semver from 'semver'

import {
  contractFailures, ENGINES_DSH, expectedEngines, FLOOR_TARGET, pinManifest, ROOT_TARGET, satisfiesContract, TARGETS,
} from '../scripts/dsh-targets.mjs'

/** The repository manifest, the thing the contract speaks about. */
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('the manifest declares the one floor range and matches the verified table', () => {
  assert.deepEqual(contractFailures(manifest), [])
  assert.equal(manifest.engines.dsh, ENGINES_DSH)
  assert.equal(manifest.engines.dsh, '>=0.3.0-rc.5')
  assert.equal(expectedEngines(), '>=0.3.0-rc.5', 'the floor is the contract; no second declaration may drift')
  assert.equal(ROOT_TARGET, '0.4.0-rc.2', 'the root graph is the newest verified release')
  assert.equal(FLOOR_TARGET, '0.3.0-rc.5')
})

test('the floor admits future alphas and releases, and agrees with DSH\'s semver oracle', () => {
  // DSH evaluates engines.dsh with semver + includePrerelease. The gate script
  // compares a single `>=` floor itself so it can run before npm install, so
  // every interesting boundary is checked against the real evaluator here.
  for (const admitted of [
    '0.3.0-rc.5', '0.3.0',
    '0.4.0-0', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-beta.1', '0.4.0', '0.4.1-alpha.1', '0.5.0-alpha.1', '0.10.0', '1.0.0',
  ]) {
    assert.equal(satisfiesContract(admitted), semver.satisfies(admitted, ENGINES_DSH, { includePrerelease: true }), admitted)
    assert.equal(satisfiesContract(admitted), true, `${admitted} must be admitted by ${ENGINES_DSH}`)
  }
  for (const refused of ['0.3.0-alpha.1', '0.3.0-rc.4', '0.3.0-rc.2', '0.2.2-rc.5', '0.2.2', '0.4', 'not-a-version', '']) {
    assert.equal(
      satisfiesContract(refused),
      semver.valid(refused) === null ? false : semver.satisfies(refused, ENGINES_DSH, { includePrerelease: true }),
      refused,
    )
    assert.equal(satisfiesContract(refused), false, `${refused} must not be admitted by ${ENGINES_DSH}`)
  }
})

test('every target sits inside the declared floor, and the floor is verified', () => {
  const versions = Object.keys(TARGETS)
  assert.deepEqual(
    versions.sort(semver.rcompare),
    ['0.4.0-rc.2', '0.4.0-rc.1', '0.3.0-rc.5'],
    'the verification matrix is intentionally limited to the three maintained targets',
  )
  for (const requested of [
    '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2',
  ]) {
    assert.equal(TARGETS[requested]?.status, 'verified', `${requested} must have a verified dependency graph`)
  }
  assert.ok(versions.includes(FLOOR_TARGET), 'the lowest admitted release needs its own row')
  assert.equal(TARGETS[FLOOR_TARGET]?.status, 'verified')
  for (const [version, target] of Object.entries(TARGETS)) {
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
    assert.equal(satisfiesContract(version), true, `${version} must satisfy ${ENGINES_DSH}`)
    assert.equal(typeof target.cordis, 'string', `${version} must name a cordis`)
    assert.equal(typeof target.cordisPlugins, 'string', `${version} must name paired cordis companion plugins`)
    assert.ok(target.react === '18' || target.react === '19', `${version} must name a React major`)
    assert.match(target.reactVersion, new RegExp(`^${String(target.react)}\\.`, 'u'))
    assert.ok(target.status === 'verified' || target.status === 'candidate', `${version} has an unknown status`)
  }
  assert.equal(TARGETS[ROOT_TARGET]?.status, 'verified', 'the root graph must be a proven target')
  assert.equal(Object.keys(TARGETS).sort(semver.rcompare)[0], ROOT_TARGET, 'the root graph must be the newest release')
})

test('a manifest that narrows or widens the contract is refused', () => {
  for (const forgedRange of [
    '0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4',
    '>=0.3.0-rc.1',
    '^0.3.0-rc.3',
    '',
    1,
    undefined,
  ]) {
    const forged = { ...manifest, engines: { dsh: forgedRange } }
    assert.ok(
      contractFailures(forged).some(failure => failure.includes('engines.dsh')),
      `${JSON.stringify(forgedRange)} must not become declarable by editing the manifest alone`,
    )
  }
})

test('a dev-dependency pin that drifts from the root target is reported', () => {
  const drifted = { ...manifest, devDependencies: { ...manifest.devDependencies, '@deepseek-ai/dsh-fs': '0.4.0-rc.1' } }
  assert.ok(contractFailures(drifted).some(failure => failure.includes('@deepseek-ai/dsh-fs')))

  const wrongCordis = { ...manifest, devDependencies: { ...manifest.devDependencies, '@deepseek-ai/cordis': '4.2.1' } }
  assert.ok(contractFailures(wrongCordis).some(failure => failure.includes('cordis')))

  const wrongCordisPlugin = {
    ...manifest,
    devDependencies: { ...manifest.devDependencies, '@deepseek-ai/cordis-plugin-include': '1.2.1' },
  }
  assert.ok(contractFailures(wrongCordisPlugin).some(failure => failure.includes('cordis-plugin-include')))

  const wrongReact = { ...manifest, devDependencies: { ...manifest.devDependencies, react: '19.2.0' } }
  assert.ok(contractFailures(wrongReact).some(failure => failure.includes('react')))

  const wrongReactMajor = { ...manifest, devDependencies: { ...manifest.devDependencies, react: '18.3.1' } }
  assert.ok(contractFailures(wrongReactMajor).some(failure => failure.includes('React')))
  for (const name of ['@types/react', '@types/react-dom']) {
    const drifted = { ...manifest, devDependencies: { ...manifest.devDependencies, [name]: '^18.0.0' } }
    assert.ok(contractFailures(drifted).some(failure => failure.includes(name)))
  }
})

test('the root pin is a no-op, and it never touches the shipped contract', () => {
  const { manifest: pinned, changes } = pinManifest(manifest, ROOT_TARGET)
  assert.deepEqual(changes, [], 'the repository is already on the root graph')
  assert.deepEqual(pinned.devDependencies, manifest.devDependencies)
  assert.deepEqual(pinned.engines, manifest.engines, 'a local pin must not rewrite what the package claims')
})

test('pinning the floor restores the 0.3 cordis/React graph the table names', () => {
  const { manifest: pinned, changes } = pinManifest(manifest, FLOOR_TARGET)
  const devDependencies = pinned.devDependencies
  assert.equal(devDependencies['@deepseek-ai/cordis'], '4.2.1')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-group'], '1.2.1')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-include'], '1.2.1')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-loader'], '1.2.1')
  assert.equal(devDependencies.react, '19.3.1')
  assert.equal(devDependencies['react-dom'], '19.3.1')
  for (const [name, version] of Object.entries(devDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue
    assert.equal(version, FLOOR_TARGET, `${name} must move with the target`)
  }
  assert.ok(changes.length > 0, 'moving off the root graph must report its changes')
  assert.deepEqual(pinned.engines, manifest.engines, 'a local pin must not rewrite what the package claims')
  assert.throws(() => pinManifest(manifest, '9.9.9'), /no row in scripts\/dsh-targets\.mjs/u)
})

test('the 0.4 release targets pin the host-specific Cordis graph and shared React runtime', () => {
  for (const [version, cordis, cordisPlugins] of [
    ['0.4.0-rc.1', '4.3.0', '1.3.0'],
    ['0.4.0-rc.2', '4.3.0', '1.3.0'],
  ] as const) {
    assert.deepEqual(
      {
        cordis: TARGETS[version]?.cordis,
        cordisPlugins: TARGETS[version]?.cordisPlugins,
        react: TARGETS[version]?.reactVersion,
      },
      { cordis, cordisPlugins, react: '19.3.1' },
      version,
    )
  }
})
