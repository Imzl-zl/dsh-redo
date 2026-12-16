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

/** One host target's dependency graph and verification status. */
export interface HostTarget {
  readonly cordis: string
  readonly cordisPlugins: string
  readonly react: '18' | '19'
  readonly reactVersion: string
  readonly status: 'verified' | 'candidate'
  /** Packages this series never published, so its graph cannot contain them. */
  readonly omit?: readonly string[]
}

/** The table of host targets, keyed by exact DSH version. */
export declare const TARGETS: Record<string, HostTarget>

/** The graph this repository's own dependencies were built from. */
export declare const ROOT_TARGET: string

/** The parsed contract: an exact set, or the reason it is not one. */
export type ContractParse =
  | { readonly ok: true, readonly versions: readonly string[] }
  | { readonly ok: false, readonly reason: string }

/**
 * Read one `engines.dsh` value as the exact set it declares.
 * @param value - the manifest's `engines.dsh`.
 * @returns the parse.
 */
export declare function parseContract(value: unknown): ContractParse

/**
 * The contract the current table justifies.
 * @returns one exact version, or an exact union of two or more.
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
