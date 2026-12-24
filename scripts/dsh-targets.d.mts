/**
 * Types for the target table.
 *
 * The table itself is plain JavaScript on purpose: it runs in CI, in a throwaway
 * install and in `node` before anything is built, so it must not need a compile
 * step. This declaration gives the same facts a type home for the test that
 * checks them.
 */

/** Companion cordis plugins whose patch versions move in lockstep with `@deepseek-ai/cordis`. */
export declare const CORDIS_PLUGINS: readonly string[]

/** The declared compatibility floor (`engines.dsh`). */
export declare const ENGINES_DSH: string

/** The lowest admitted release; it must stay a verified row in {@link TARGETS}. */
export declare const FLOOR_TARGET: string

/** One host target's dependency graph and verification status. */
export interface HostTarget {
  readonly cordis: string
  readonly cordisPlugins: string
  readonly react: '18' | '19'
  readonly reactVersion: string
  readonly status: 'verified' | 'candidate'
}

/** The table of host targets, keyed by exact DSH version. */
export declare const TARGETS: Record<string, HostTarget>

/** The graph this repository's own dependencies were built from. */
export declare const ROOT_TARGET: string

/**
 * Compare two exact semantic versions by semver precedence.
 * @param left - one exact version.
 * @param right - another exact version.
 * @returns negative, zero, or positive, or undefined when either is invalid.
 */
export declare function compareVersions(left: string, right: string): number | undefined

/**
 * Whether one exact DSH version is admitted by the declared floor, evaluated the
 * way DSH evaluates `engines.dsh` (`includePrerelease`).
 * @param version - one exact DSH version.
 * @returns true when the version is valid and satisfies the floor.
 */
export declare function satisfiesContract(version: string): boolean

/**
 * The contract the manifest must declare.
 * @returns the declared `engines.dsh`.
 */
export declare function expectedEngines(): string

/**
 * Every way one manifest disagrees with the table.
 * @param manifest - a parsed `package.json`.
 * @returns the failures, empty when the manifest is consistent.
 */
export declare function contractFailures(manifest: {
  readonly engines?: { readonly dsh?: unknown }
  readonly devDependencies?: Readonly<Record<string, string>>
}): string[]

/**
 * The dev-dependency graph one target needs, computed from the table.
 * @param manifest - a parsed `package.json`.
 * @param version - a key of {@link TARGETS}.
 * @returns the pinned manifest and a human-readable list of changes.
 */
export declare function pinManifest(
  manifest: { readonly devDependencies: Readonly<Record<string, string>> },
  version: string,
): {
  readonly manifest: { readonly devDependencies: Readonly<Record<string, string>>, readonly [key: string]: unknown }
  readonly changes: readonly string[]
}
