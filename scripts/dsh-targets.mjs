/**
 * The one table of host targets, and the contract rule that reads it.
 *
 * Three things must agree about which DSH releases this plugin supports: the
 * manifest's `engines.dsh` (what DSH enforces at install and profile start), the
 * dev-dependency pins (what `tsc` and the tests compile against), and the CI
 * matrix (what actually gets installed). Keeping those in three places is how a
 * range ends up declaring a host nobody ever ran.
 *
 * - `engines.dsh` is one floor, `>=0.3.0-rc.3`, so a newer DSH alpha or release
 *   is admitted without a manifest edit. DSH evaluates it with
 *   `{ includePrerelease: true }`; for a single `>=` floor that is semver
 *   precedence, which this module compares directly so the pin script can run
 *   before `npm install` (and the tests cross-check it against `semver` itself).
 * - `TARGETS` holds the releases whose own dependency graph (DSH + vendored
 *   cordis + React) has been run with this plugin. The floor is verified there,
 *   every row must sit inside the declared range, and each row is a CI job.
 *   A new release is *admitted* by the range and *verified* by adding its row.
 * - Every `@deepseek-ai/*` dev dependency is pinned to the **root target**, the
 *   graph this repository's own `node_modules` and lockfile were built from.
 *   The root target is the newest verified release.
 *
 * @module dsh-redo/scripts/dsh-targets
 */

/** The declared compatibility floor. Future releases above it are admitted. */
export const ENGINES_DSH = '>=0.3.0-rc.3'

/** The lowest admitted release; it must stay in {@link TARGETS} with evidence. */
export const FLOOR_TARGET = '0.3.0-rc.3'

if (ENGINES_DSH !== `>=${FLOOR_TARGET}`) {
  throw new Error(`ENGINES_DSH ${JSON.stringify(ENGINES_DSH)} must be the floor ${JSON.stringify(`>=${FLOOR_TARGET}`)}`)
}

/**
 * The graph this repository's own `node_modules` and lockfile were built from.
 *
 * The dev dependencies are pinned to it; the other targets are checked in
 * isolated throwaway directories, never by moving these pins back and forth (a
 * lockfile that flips between two graphs proves nothing about either).
 */
export const ROOT_TARGET = '0.4.0-rc.1'

/** Companion cordis plugins whose patch versions move in lockstep with `@deepseek-ai/cordis`. */
export const CORDIS_PLUGINS = [
  '@deepseek-ai/cordis-plugin-group',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-loader',
]

/**
 * One host target and the dependency graph that release fixes.
 *
 * DSH vendors cordis, and the browser client renders into DSH's own React, so
 * neither is an independent choice — a target is a triple, not a version.
 *
 * 0.3.0-rc.3 .. rc.5 vendor cordis 4.2.1 (dot associated service keys).
 * 0.4.0-alpha.1 vendors cordis 4.2.2-alpha.3. alpha.2 and alpha.3 use
 * 4.2.2-alpha.4. 0.4.0-rc.1 uses cordis 4.3.0. Both 4.2.2 and 4.3.0 use
 * colon associated service keys. The client lookup keeps the dot fallback for
 * the 0.3 target rows.
 */
export const TARGETS = {
  '0.4.0-rc.1': {
    cordis: '4.3.0',
    cordisPlugins: '1.3.0',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.4.0-alpha.3': {
    cordis: '4.2.2-alpha.4',
    cordisPlugins: '1.2.2-alpha.4',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.4.0-alpha.2': {
    cordis: '4.2.2-alpha.4',
    cordisPlugins: '1.2.2-alpha.4',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.4.0-alpha.1': {
    cordis: '4.2.2-alpha.3',
    cordisPlugins: '1.2.2-alpha.3',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.3.0-rc.5': {
    cordis: '4.2.1',
    cordisPlugins: '1.2.1',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.3.0-rc.4': {
    cordis: '4.2.1',
    cordisPlugins: '1.2.1',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
  '0.3.0-rc.3': {
    cordis: '4.2.1',
    cordisPlugins: '1.2.1',
    react: '19',
    reactVersion: '19.3.1',
    status: 'verified',
  },
}

/** One semantic version, optionally with prerelease identifiers. */
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u

/**
 * Parse one exact semantic version for precedence comparison.
 * @param value - a candidate version.
 * @returns its numeric parts and prerelease identifiers, or undefined.
 */
function parseVersion(value) {
  if (typeof value !== 'string') return undefined
  const match = SEMVER.exec(value)
  if (match === null) return undefined
  const prerelease = match[4]
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prerelease === undefined ? [] : prerelease.split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part)),
  }
}

/** Semver precedence of two parsed versions: negative, zero, or positive. */
function compareParsed(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] - right[key]
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = typeof a === 'number'
    const bNumeric = typeof b === 'number'
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a < b ? -1 : 1
  }
  return 0
}

/**
 * Compare two exact semantic versions by semver precedence.
 * @param left - one exact version.
 * @param right - another exact version.
 * @returns negative, zero, or positive, or undefined when either is invalid.
 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) return undefined
  return compareParsed(a, b)
}

/**
 * Whether one exact DSH version is admitted by the declared floor, evaluated the
 * way DSH evaluates `engines.dsh` (`includePrerelease` makes alphas of later
 * minors match, which is the point of the floor).
 *
 * @param version - one exact DSH version.
 * @returns true when the version is valid and satisfies the floor.
 */
export function satisfiesContract(version) {
  const comparison = compareVersions(version, FLOOR_TARGET)
  return comparison !== undefined && comparison >= 0
}

/**
 * The contract the manifest must declare: the floor range itself.
 * @returns the declared `engines.dsh`.
 */
export function expectedEngines() {
  return ENGINES_DSH
}

/**
 * The major version a dependency range names.
 *
 * A dev dependency is written as a range (`^19.3.0`), so the first number in it is
 * the major; splitting on dots would read `^19` and never match.
 *
 * @param value - a dependency range.
 * @returns the first number in it, or undefined.
 */
function rangeMajor(value) {
  return typeof value === 'string' ? /(\d+)/u.exec(value)?.[1] : undefined
}

/** The major version of a semver string. */
function majorOf(value) {
  return typeof value === 'string' ? value.split('.')[0] : undefined
}

/**
 * Every way one manifest disagrees with the table.
 *
 * Returned rather than thrown so the same function serves the CI gate and the
 * test: one rule, two callers, no second copy to drift.
 *
 * @param manifest - a parsed `package.json`.
 * @returns {string[]} the failures, empty when the manifest is consistent.
 */
export function contractFailures(manifest) {
  const failures = []
  const declared = manifest?.engines?.dsh
  if (typeof declared !== 'string') {
    failures.push(`engines.dsh must be a string, got ${JSON.stringify(declared)}`)
  } else if (declared !== expectedEngines()) {
    failures.push(
      `engines.dsh is ${JSON.stringify(declared)} but the contract is ${JSON.stringify(expectedEngines())};`
      + ' the range is the support floor, and each verified release is a row in TARGETS',
    )
  }

  for (const [version, target] of Object.entries(TARGETS)) {
    if (parseVersion(version) === undefined) {
      failures.push(`TARGETS key ${JSON.stringify(version)} is not an exact semantic version`)
    } else if (!satisfiesContract(version)) {
      failures.push(`TARGETS names ${version}, which is outside engines.dsh ${expectedEngines()}`)
    }
    if (target.status !== 'verified' && target.status !== 'candidate') {
      failures.push(`TARGETS[${JSON.stringify(version)}].status is ${JSON.stringify(target.status)}`)
    }
  }

  const floor = TARGETS[FLOOR_TARGET]
  if (floor === undefined) {
    failures.push(`FLOOR_TARGET ${FLOOR_TARGET} has no entry in TARGETS`)
  } else if (floor.status !== 'verified') {
    failures.push(`FLOOR_TARGET ${FLOOR_TARGET} must be verified; the lowest admitted release needs evidence`)
  }

  const root = TARGETS[ROOT_TARGET]
  if (root === undefined || root.status !== 'verified') {
    failures.push(`ROOT_TARGET ${ROOT_TARGET} is not a verified target in TARGETS`)
    return failures
  }
  const newest = Object.keys(TARGETS).sort((left, right) => compareVersions(right, left) ?? 0)[0]
  if (newest !== ROOT_TARGET) {
    failures.push(`ROOT_TARGET ${ROOT_TARGET} is not the newest target (${String(newest)}); pin the root graph to the newest`)
  }

  const devDependencies = manifest?.devDependencies ?? {}
  for (const [name, version] of Object.entries(devDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh') && version !== ROOT_TARGET) {
      failures.push(`${name} is ${String(version)} but the root target is ${ROOT_TARGET}`)
    }
  }
  if (devDependencies['@deepseek-ai/cordis'] !== root.cordis) {
    failures.push(
      `@deepseek-ai/cordis is ${String(devDependencies['@deepseek-ai/cordis'])}`
      + ` but ${ROOT_TARGET} vendors ${root.cordis}`,
    )
  }
  for (const name of CORDIS_PLUGINS) {
    if (devDependencies[name] !== root.cordisPlugins) {
      failures.push(`${name} is ${String(devDependencies[name])} but ${ROOT_TARGET} pairs cordis ${root.cordis} with ${root.cordisPlugins}`)
    }
  }
  for (const name of ['react', 'react-dom']) {
    if (majorOf(devDependencies[name]) !== root.react) {
      failures.push(`${name} is ${String(devDependencies[name])} but ${ROOT_TARGET} ships React ${root.react}`)
    }
    if (devDependencies[name] !== root.reactVersion) {
      failures.push(`${name} is ${String(devDependencies[name])} but the root graph pins ${root.reactVersion}`)
    }
    const types = `@types/${name}`
    if (rangeMajor(devDependencies[types]) !== root.react) {
      failures.push(`${types} is ${String(devDependencies[types])} but ${ROOT_TARGET} ships React ${root.react}`)
    }
  }
  return failures
}

/**
 * The dev-dependency graph one target needs, computed from the table.
 *
 * Pure so the pin script and the test share one implementation: a script that
 * computed its own graph could pin a combination this table does not name, which
 * is the whole failure mode the table exists to prevent.
 *
 * `engines.dsh` is deliberately **not** touched: that is the claim the package
 * ships with, and a local experiment must not rewrite it.
 *
 * @param manifest - a parsed `package.json`.
 * @param version - a key of {@link TARGETS}.
 * @returns the pinned manifest and a human-readable list of changes.
 */
export function pinManifest(manifest, version) {
  const target = TARGETS[version]
  if (target === undefined) {
    throw new Error(`${version} has no row in scripts/dsh-targets.mjs; add the release and the graph it fixes first`)
  }
  const devDependencies = { ...manifest.devDependencies }
  const changes = []
  const set = (name, next) => {
    const current = devDependencies[name]
    if (current === next) return
    devDependencies[name] = next
    changes.push(`${name} ${String(current)} -> ${next}`)
  }

  set('@deepseek-ai/cordis', target.cordis)
  for (const name of CORDIS_PLUGINS) set(name, target.cordisPlugins)
  for (const name of ['react', 'react-dom']) set(name, target.reactVersion)
  for (const name of ['@types/react', '@types/react-dom']) {
    const current = devDependencies[name]
    // The types follow the runtime's major; their patch is not fixed by the
    // release, so a matching major is left exactly as it is.
    if (rangeMajor(current) === target.react) continue
    set(name, `^${target.react}.0.0`)
  }
  for (const name of Object.keys(devDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh')) set(name, version)
  }

  return { manifest: { ...manifest, devDependencies }, changes }
}
