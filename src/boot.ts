/**
 * The one value the Host hands the page: where this plugin's snapshot store is.
 *
 * The page cannot read the index to answer "does this rewind have file
 * snapshots" unless it knows the store's root, and it must not guess
 * (`$DSH_HOME`, a workspace manifest, a projection). The official
 * `webserver/index-inject` table is the channel that exists for exactly this: the
 * Host pushes one `global` row per page render, the browser gets it as
 * `globalThis.__DSH_REDO_BOOT__`, and the row's value is ours to shape.
 *
 * Three rules make that row safe:
 *
 * - **Owner only.** The root is a path on the Host's filesystem, so a peer whose
 *   principal is not the owner gets `null`. It is not a secret from the owner —
 *   the owner's page can already read files through the Session-scoped file
 *   Remote — but a non-owner page has no business learning it.
 * - **Minimal.** A schema tag, the root, and the separator. No credentials, no
 *   profile configuration, no index content, no second copy of a fact.
 * - **Not an authorization.** Knowing the root does not grant a read: every file
 *   request still goes through the Session's own ACL, which is why a null root
 *   and a refused read are both ordinary `unknown` answers on the page.
 *
 * The value is read **once per page load**. A plugin reload, a reconnect or a
 * changed store root does not update it, so the page treats its own copy as
 * stale-able evidence and falls back to `unknown` rather than reusing an old root
 * for a new request.
 *
 * @module dsh-redo/boot
 */

/** The `globalThis` property the page reads. */
export const BOOT_GLOBAL = '__DSH_REDO_BOOT__'

/** What the Host tells the page about this plugin's store. */
export interface RedoBootInfo {
  /** Format version, so a future change cannot be read as this one. */
  readonly schema: 1
  /** Absolute store root, or null when this page may not learn it. */
  readonly snapshotRoot: string | null
  /** Path separator the Host built the root with, so the page can join safely. */
  readonly pathSeparator: '/' | '\\'
}

/**
 * One `global` row of the official injection table.
 *
 * Declared structurally here because this plugin does not depend on the webserver
 * package: the shape is the one `packages/host/webserver/src/injections.ts`
 * defines (`{kind:'global', name, value}`), and the row is only ever handed to
 * that table.
 */
export interface RedoBootRow {
  readonly kind: 'global'
  readonly name: typeof BOOT_GLOBAL
  readonly value: RedoBootInfo
}

/**
 * The caller identity the webserver fixes for a Peer.
 *
 * Only `kind` is read, and only to decide whether this page may learn the store
 * root. The map is extensible upstream; anything that is not `owner` is treated as
 * "not the owner", which is the safe direction.
 */
export interface RedoPeerLike {
  readonly principal?: { readonly kind?: string } | undefined
}

/**
 * Build this plugin's startup row for one page.
 *
 * @param storeRoot - the store's real root, or undefined when this Host has no
 *   home to put one in.
 * @param peer - the page's peer, or undefined when there is no peer at all.
 * @param pathSeparator - the separator this Host's filesystem uses. Passed in
 *   rather than derived here so this module stays browser-safe: the page imports
 *   it to parse the row, and a node:path import would break the client bundle.
 * @returns the row to append to the injection table.
 */
export function bootInjection(
  storeRoot: string | undefined,
  peer: RedoPeerLike | undefined,
  pathSeparator: '/' | '\\',
): RedoBootRow {
  const owner = peer?.principal?.kind === 'owner'
  return {
    kind: 'global',
    name: BOOT_GLOBAL,
    value: {
      schema: 1,
      // A non-owner page and a store-less Host both answer null: the page cannot
      // tell the two apart, and it does not need to — both mean "no root".
      snapshotRoot: owner && storeRoot !== undefined ? storeRoot : null,
      pathSeparator,
    },
  }
}

/**
 * Parse the value a page found at {@link BOOT_GLOBAL}.
 *
 * Anything off-format is `null`, never a partially-trusted root: a page that
 * reads a stale or foreign value must fall back to `unknown` instead of building
 * paths from it.
 *
 * @param value - the value read off the global, or undefined.
 * @returns the parsed boot info, or null when it is not this format.
 */
export function parseBootInfo(value: unknown): RedoBootInfo | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record.schema !== 1) return null
  if (record.pathSeparator !== '/' && record.pathSeparator !== '\\') return null
  const root = record.snapshotRoot
  if (root !== null && (typeof root !== 'string' || root === '')) return null
  // An absolute path is the only thing a store root can be; anything else would
  // let a malformed value redirect reads through a relative path.
  if (typeof root === 'string' && !/^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\\[^\\]|\/)/u.test(root)) return null
  return { schema: 1, snapshotRoot: root, pathSeparator: record.pathSeparator }
}
