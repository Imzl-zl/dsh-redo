/**
 * The one table of host targets, and the contract rule that reads it.
 *
 * Three things must agree about which DSH releases this plugin supports: the
 * manifest's `engines.dsh` (what DSH enforces at install and profile start), the
 * dev-dependency pins (what `tsc` and the tests compile against), and the CI
 * matrix (what actually gets installed). Keeping those in three places is how a
 * range ends up declaring a host nobody ever ran.
 *
 * So they live here once:
 *
 * - a target is **verified** only when the *same tarball* has been loaded and
 *   exercised in that host's own dependency graph; `candidate` is a release this
 *   plugin intends to support but has not proved yet;
 * - `engines.dsh` must name exactly the verified set — one exact version, or an
 *   exact union (`a || b`) once there are two. A candidate may never be declared;
 * - every `@deepseek-ai/*` dev dependency is pinned to the **root target**, the
 *   graph this repository's own `node_modules` and lockfile were built from.
 *
 * Nothing here evaluates semver: DSH's own evaluator is the authority, and a
 * second implementation would disagree on prereleases. The rule is about the
 * shape the evaluator cannot see.
 *
 * @module dsh-redo/scripts/dsh-targets
 */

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
 */
export const TARGETS = {
  '0.3.0-rc.4': {
    /** The cordis that release vendors. */
    cordis: '4.2.1',
    /** Companion cordis-plugin-* version paired with `cordis`. */
    cordisPlugins: '1.2.1',
    /** React major the client renders into. */
    react: '19',
    /** Exact React / React DOM the graph installs. */
    reactVersion: '19.3.1',
    /** Proven in that release's own dependency graph with this tarball. */
    status: 'verified',
  },
  '0.3.0-rc.3': {
    /** The cordis that release vendors. */
    cordis: '4.2.1',
    /** Companion cordis-plugin-* version paired with `cordis`. */
    cordisPlugins: '1.2.1',
    /** React major the client renders into. */
    react: '19',
    /** Exact React / React DOM the graph installs. */
    reactVersion: '19.3.1',
    /** Proven in that release's own dependency graph with this tarball. */
    status: 'verified',
  },
  '0.3.0-rc.2': {
    /** The cordis that release vendors. */
    cordis: '4.2.0',
    /** Companion cordis-plugin-* version paired with `cordis` (prevents newer patches raising the cordis peer floor). */
    cordisPlugins: '1.2.0',
    /** React major the client renders into. */
    react: '19',
    /** Exact React / React DOM the graph installs. */
    reactVersion: '19.3.1',
    /** Proven in that release's own dependency graph with this tarball. */
    status: 'verified',
  },
  '0.3.0-rc.1': {
    /** The cordis that release vendors. */
    cordis: '4.2.0',
    /** Companion cordis-plugin-* version paired with `cordis`. */
    cordisPlugins: '1.2.0',
    /** React major the client renders into. */
    react: '19',
    /** Exact React / React DOM the graph installs. */
    reactVersion: '19.3.1',
    /** Proven in that release's own dependency graph with this tarball. */
    status: 'verified',
  },
  '0.2.2-rc.5': {
    cordis: '4.1.0',
    cordisPlugins: '1.1.0',
    react: '18',
    reactVersion: '18.3.1',
    /**
     * Proved with this same tarball on 2026-12-14: the isolated rc.5 host loaded
     * the plugin, captured a Turn, rendered the common `turnTail` actions,
     * retracted and restored a file, and regenerated through one Host command.
     */
    status: 'verified',
    /**
     * Packages this series never published, so its graph cannot contain them.
     *
     * `@deepseek-ai/dsh-session-store` has no `0.2.2-rc.*` release at all (its
     * published versions jump from `0.0.0-stage` to `0.2.3-alpha.4`); the package
     * arrived after this series. A graph that pinned it to this version would not
     * install, and pinning another version would be a mixed graph pretending to be
     * one release. This plugin imports nothing from it, so the honest thing is to
     * leave it out and say which package and why. Checked against registry
     * metadata, not by installing.
     */
    omit: ['@deepseek-ai/dsh-session-store'],
  },
}

/**
 * The graph this repository's own `node_modules` and lockfile were built from.
 *
 * The dev dependencies are pinned to it; the other targets are checked in
 * isolated throwaway directories, never by moving these pins back and forth (a
 * lockfile that flips between two graphs proves nothing about either).
 */
export const ROOT_TARGET = '0.3.0-rc.4'

/** A plain semantic version, optionally a prerelease: never a range. */
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

/**
 * Read one `engines.dsh` value as the exact set it declares.
 *
 * Only the two shapes this plugin writes are accepted: one exact version, or an
 * exact union joined by `||`. A range (`>=`, `<`, `^`, `~`, `*`, `x`) is refused,
 * because DSH evaluates a range with `includePrerelease` and would admit releases
 * that were never run.
 *
 * @param {unknown} value - the manifest's `engines.dsh`.
 * @returns {{ ok: true, versions: string[] } | { ok: false, reason: string }} the parse.
 */
export function parseContract(value) {
  if (typeof value !== 'string') {
    return { ok: false, reason: `engines.dsh must be a string, got ${JSON.stringify(value)}` }
  }
  const parts = value.split('||').map(part => part.trim())
  if (parts.some(part => part === '')) {
    return { ok: false, reason: `engines.dsh ${JSON.stringify(value)} has an empty member` }
  }
  for (const part of parts) {
    if (!EXACT.test(part)) {
      return {
        ok: false,
        reason: `engines.dsh ${JSON.stringify(value)} names ${part}, which is a range; a range would admit`
          + ' releases nobody has checked',
      }
    }
  }
  if (new Set(parts).size !== parts.length) {
    return { ok: false, reason: `engines.dsh ${JSON.stringify(value)} repeats a version` }
  }
  return { ok: true, versions: [...parts].sort() }
}

/**
 * The contract the current table justifies: exactly the verified targets.
 * @returns {string} one exact version, or an exact union of two or more.
 */
export function expectedEngines() {
  const verified = Object.entries(TARGETS)
    .filter(([, target]) => target.status === 'verified')
    .map(([version]) => version)
    .sort()
  return verified.join(' || ')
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
 * @param {object} manifest - a parsed `package.json`.
 * @returns {string[]} the failures, empty when the manifest is consistent.
 */
export function contractFailures(manifest) {
  const failures = []
  const declared = manifest?.engines?.dsh
  const parsed = parseContract(declared)
  if (!parsed.ok) {
    failures.push(parsed.reason)
  } else {
    const expected = expectedEngines()
    if (parsed.versions.join(' || ') !== expected) {
      failures.push(
        `engines.dsh declares ${parsed.versions.join(' || ')} but the verified targets are ${expected || '(none)'};`
        + ' a target becomes declarable only after the same tarball has run in its own graph',
      )
    }
    for (const version of parsed.versions) {
      if (TARGETS[version] === undefined) {
        failures.push(`engines.dsh names ${version}, which has no entry in TARGETS`)
      }
    }
  }

  const root = TARGETS[ROOT_TARGET]
  if (root === undefined || root.status !== 'verified') {
    failures.push(`ROOT_TARGET ${ROOT_TARGET} is not a verified target in TARGETS`)
    return failures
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
  }
  for (const name of ['react', 'react-dom']) {
    if (devDependencies[name] !== root.reactVersion) {
      failures.push(`${name} is ${String(devDependencies[name])} but the root graph pins ${root.reactVersion}`)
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
 * ships with, and a local experiment must not rewrite it. Packages the series
 * never published are removed rather than pinned to a foreign version — a mixed
 * graph would be neither release.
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

  for (const name of target.omit ?? []) {
    if (devDependencies[name] === undefined) continue
    delete devDependencies[name]
    changes.push(`${name} removed (${version} never published it)`)
  }
  set('@deepseek-ai/cordis', target.cordis)
  for (const name of CORDIS_PLUGINS) set(name, target.cordisPlugins)
  for (const name of ['react', 'react-dom']) set(name, target.reactVersion)
  for (const name of ['@types/react', '@types/react-dom']) {
    const current = devDependencies[name]
    // The types follow the runtime's major; their patch is not fixed by the
    // release, so a matching major is left exactly as it is.
    if (current === undefined || rangeMajor(current) === target.react) continue
    set(name, `^${target.react}.0.0`)
  }
  for (const name of Object.keys(devDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh')) set(name, version)
  }

  return { manifest: { ...manifest, devDependencies }, changes }
}
