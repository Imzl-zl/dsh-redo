/**
 * The dual-target contract, as a test.
 *
 * The table is the single source for the manifest, the pins and CI, so its own
 * invariants have to be checked rather than assumed: a target added without a
 * graph, a candidate quietly promoted, or a contract that drifts from the table
 * would each be invisible until a host loaded a package nobody ran.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  contractFailures, expectedEngines, parseContract, pinManifest, ROOT_TARGET, TARGETS,
} from '../scripts/dsh-targets.mjs'

/** The repository manifest, the thing the contract speaks about. */
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('the manifest declares exactly the verified targets', () => {
  assert.deepEqual(contractFailures(manifest), [])
  assert.equal(manifest.engines.dsh, expectedEngines())
  assert.equal(
    manifest.engines.dsh,
    '0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4',
    'one tarball has been proved on all declared targets, so they are declarable',
  )
})

test('every target names its own cordis and React graph', () => {
  for (const [version, target] of Object.entries(TARGETS)) {
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
    assert.equal(typeof target.cordis, 'string', `${version} must name a cordis`)
    assert.equal(typeof target.cordisPlugins, 'string', `${version} must name paired cordis companion plugins`)
    assert.ok(target.react === '18' || target.react === '19', `${version} must name a React major`)
    assert.match(target.reactVersion, new RegExp(`^${String(target.react)}\\.`, 'u'))
    assert.ok(target.status === 'verified' || target.status === 'candidate', `${version} has an unknown status`)
  }
  assert.equal(TARGETS[ROOT_TARGET]?.status, 'verified', 'the root graph must be a proven target')
})

test('an undeclared exact version and a range are both refused', () => {
  for (const version of ['0.2.2-rc.4', '0.3.0-rc.99', '0.2.3-alpha.1']) {
    const forged = { ...manifest, engines: { dsh: version } }
    assert.ok(
      contractFailures(forged).some(failure => failure.includes('verified targets')),
      `${version} must not become declarable by editing the manifest alone`,
    )
  }

  for (const range of ['>=0.2.2-rc.1 <0.3.0', '^0.3.0-rc.1', '0.3.0-rc.1 || *', '0.3.0-rc.1 || ']) {
    assert.equal(parseContract(range).ok, false, `${range} must not be accepted as a contract`)
  }
})

test('an exact union is the only way to declare multiple targets', () => {
  const union = parseContract('0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4')
  assert.equal(union.ok, true)
  assert.deepEqual(union.ok && union.versions, ['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4'])
  // All members are verified, so this exact union is the legitimate contract.
  const declared = { ...manifest, engines: { dsh: '0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4' } }
  assert.deepEqual(contractFailures(declared), [])
})

test('a dev-dependency pin that drifts from the root target is reported', () => {
  const drifted = { ...manifest, devDependencies: { ...manifest.devDependencies, '@deepseek-ai/dsh-fs': '0.2.2-rc.5' } }
  assert.ok(contractFailures(drifted).some(failure => failure.includes('@deepseek-ai/dsh-fs')))

  const wrongCordis = { ...manifest, devDependencies: { ...manifest.devDependencies, '@deepseek-ai/cordis': '4.1.0' } }
  assert.ok(contractFailures(wrongCordis).some(failure => failure.includes('cordis')))

  const wrongCordisPlugin = {
    ...manifest,
    devDependencies: { ...manifest.devDependencies, '@deepseek-ai/cordis-plugin-include': '1.1.0' },
  }
  assert.ok(contractFailures(wrongCordisPlugin).some(failure => failure.includes('cordis-plugin-include')))

  const wrongReact = { ...manifest, devDependencies: { ...manifest.devDependencies, react: '19.2.0' } }
  assert.ok(contractFailures(wrongReact).some(failure => failure.includes('react')))
})

test('the root pin is a no-op, and it never touches the shipped contract', () => {
  const { manifest: pinned, changes } = pinManifest(manifest, ROOT_TARGET)
  assert.deepEqual(changes, [], 'the repository is already on the root graph')
  assert.deepEqual(pinned.devDependencies, manifest.devDependencies)
  assert.deepEqual(pinned['engines'], manifest.engines, 'a local pin must not rewrite what the package claims')
})

test('the candidate pin drops the package that series never published', () => {
  const { manifest: pinned, changes } = pinManifest(manifest, '0.2.2-rc.5')
  const devDependencies = pinned.devDependencies
  assert.equal(devDependencies['@deepseek-ai/dsh-session-store'], undefined, 'rc.5 has no such release')
  assert.ok(changes.some(line => line.includes('dsh-session-store') && line.includes('never published')))
  assert.equal(devDependencies['@deepseek-ai/cordis'], '4.1.0')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-group'], '1.1.0')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-include'], '1.1.0')
  assert.equal(devDependencies['@deepseek-ai/cordis-plugin-loader'], '1.1.0')
  assert.equal(devDependencies.react, '18.3.1')
  assert.equal(devDependencies['react-dom'], '18.3.1')
  assert.equal(devDependencies['@types/react'], '^18.0.0')
  for (const [name, version] of Object.entries(devDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue
    assert.equal(version, '0.2.2-rc.5', `${name} must move with the target`)
  }
  // Everything the series did publish is still there: the omission is one named
  // package, not a quietly thinner graph.
  assert.equal(Object.keys(devDependencies).filter(name => name.startsWith('@deepseek-ai/dsh')).length, 20)
  assert.throws(() => pinManifest(manifest, '9.9.9'), /no row in scripts\/dsh-targets\.mjs/u)
})

test('every omitted package exists in the root graph, so no row names a phantom', () => {
  for (const [version, target] of Object.entries(TARGETS)) {
    for (const name of target.omit ?? []) {
      assert.ok(
        manifest.devDependencies[name] !== undefined,
        `${version} omits ${name}, which the root graph does not even have`,
      )
    }
  }
})
